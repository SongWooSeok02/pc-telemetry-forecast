export type SessionEnd = 'expired' | 'signed-out'

export function sessionEnd(response: Response): Promise<SessionEnd | null> {
  if (response.status !== 401) return Promise.resolve(null)
  return response.json().then(
    (body) => body?.error?.code === 'USER_SESSION_EXPIRED' ? 'expired' : 'signed-out',
    () => 'signed-out',
  )
}

export class BrowserSession {
  private readonly controller = new AbortController()

  readonly scope: string
  private readonly onEnd: (reason: SessionEnd) => void

  constructor(scope: string, onEnd: (reason: SessionEnd) => void) {
    this.scope = scope
    this.onEnd = onEnd
  }

  stop() {
    this.controller.abort()
  }

  end(reason: SessionEnd) {
    if (this.controller.signal.aborted) return
    this.stop()
    this.onEnd(reason)
  }

  // This is the protected fetch boundary for scheduled current and history queries.
  async request(path: string, signal?: AbortSignal) {
    const combined = signal ? AbortSignal.any([signal, this.controller.signal]) : this.controller.signal
    combined.throwIfAborted()
    const response = await fetch(path, {
      signal: combined, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
      headers: { 'X-Pct-Session': this.scope },
    })
    // A 401 already received for this session remains valid even if the PC changed.
    const reason = await sessionEnd(response)
    if (reason) this.end(reason)
    combined.throwIfAborted()
    return response
  }
}

export type SessionCheckResult = { reason: SessionEnd } | { scope: string; deadline: number; reason?: undefined }

export function watchSessionExpiry(
  deadline: number,
  onExpire: () => void,
  clock: { now(): number; setTimeout(callback: () => void, delay: number): number; clearTimeout(timer: number): void },
) {
  let timer: number | undefined
  const stop = () => {
    if (timer !== undefined) clock.clearTimeout(timer)
    timer = undefined
  }
  const schedule = () => {
    const remaining = deadline - clock.now()
    if (remaining <= 0) onExpire()
    else timer = clock.setTimeout(schedule, Math.min(remaining, 2_147_483_647))
  }
  schedule()
  return {
    update(nextDeadline: number) {
      stop()
      deadline = nextDeadline
      schedule()
    },
    stop,
  }
}

export function reconcileSessionCheck(
  activeScope: string,
  currentDeadline: number,
  result: SessionCheckResult,
  now = performance.now(),
): { action: 'end'; reason: SessionEnd } | { action: 'keep'; deadline: number; changed: boolean } {
  if (result.reason) return { action: 'end', reason: result.reason }
  if (result.scope !== activeScope) return { action: 'end', reason: 'signed-out' }
  if (result.deadline <= now) return { action: 'end', reason: 'expired' }
  return { action: 'keep', deadline: result.deadline, changed: result.deadline !== currentDeadline }
}

export async function checkBrowserSession(signal: AbortSignal): Promise<SessionCheckResult> {
  const started = performance.now()
  const response = await fetch('/v1/user/session', {
    signal, cache: 'no-store', credentials: 'same-origin', redirect: 'error',
  })
  const reason = await sessionEnd(response)
  if (reason) return { reason }
  if (!response.ok) throw new Error('Session check failed')
  const { scope, expires_in_ms } = await response.json()
  if (typeof scope !== 'string' || !/^[a-f0-9]{64}$/.test(scope) || !Number.isSafeInteger(expires_in_ms)) throw new Error('Invalid session scope')
  const deadline = started + expires_in_ms
  return deadline > performance.now() ? { scope, deadline } : { reason: 'expired' as const }
}

export async function logoutBrowserSession(scope: string) {
  const response = await fetch('/v1/user/session/logout', {
    method: 'POST', cache: 'no-store', credentials: 'same-origin', redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: { 'X-Pct-Session': scope },
  })
  if (response.status !== 204 && response.status !== 401) throw new Error('Logout failed')
}
