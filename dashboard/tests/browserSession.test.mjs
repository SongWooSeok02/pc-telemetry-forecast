import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BrowserSession, checkBrowserSession, logoutBrowserSession, reconcileSessionCheck, watchSessionExpiry } from '../src/browserSession.ts'
import { QueryScheduler } from '../src/queryScheduler.ts'
import { responseError } from '../src/queryErrors.ts'

const scope = 'a'.repeat(64)

test('expiry response during PC change stops the entire session', async (t) => {
  const responses = []
  const fetch = t.mock.method(globalThis, 'fetch', (_path, options) => new Promise((resolve) => {
    responses.push({ resolve, signal: options.signal })
  }))
  const ended = []
  const session = new BrowserSession(scope, (reason) => ended.push(reason))
  const selection = new AbortController()
  const old = session.request('/old-PC', selection.signal)
  const next = session.request('/new-PC')
  responses[0].resolve(Response.json({ error: { code: 'USER_SESSION_EXPIRED' } }, { status: 401 }))
  selection.abort()
  await assert.rejects(old, { name: 'AbortError' })
  assert.equal(responses[1].signal.aborted, true)
  responses[1].resolve(Response.json({ private: 'never returned' }))
  await assert.rejects(next, { name: 'AbortError' })
  await assert.rejects(session.request('/history'), { name: 'AbortError' })
  assert.equal(fetch.mock.callCount(), 2)
  assert.deepEqual(ended, ['expired'])
})

test('logout discards old responses without ending a different session', async (t) => {
  let release
  t.mock.method(globalThis, 'fetch', (path, options) => {
    assert.equal(options.credentials, 'same-origin')
    assert.equal(options.cache, 'no-store')
    assert.equal(options.redirect, 'error')
    if (path === '/v1/user/session/logout') {
      assert.equal(options.headers['X-Pct-Session'], scope)
      assert.equal(options.method, 'POST')
      return new Response(null, { status: 204 })
    }
    return new Promise((resolve) => { release = resolve })
  })
  const old = new BrowserSession(scope, () => assert.fail('retired session fired'))
  const pending = old.request('/old-session')
  old.stop()
  await logoutBrowserSession(scope)
  release(new Response(null, { status: 401 }))
  await assert.rejects(pending, { name: 'AbortError' })
})

test('401 requests stop; PC denial stays scoped and is not retried by the boundary', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', (path, options) => {
    if (path === '/v1/user/session') return Response.json({ scope, expires_in_ms: 1000 })
    assert.equal(options.headers['X-Pct-Session'], scope)
    return new Response(null, { status: path === '/forbidden' ? 404 : 401 })
  })
  const checked = await checkBrowserSession(new AbortController().signal)
  assert.equal(checked.scope, scope)
  const reasons = []
  const session = new BrowserSession(scope, (reason) => reasons.push(reason))
  assert.equal((await session.request('/forbidden')).status, 404)
  assert.deepEqual(reasons, [])
  await assert.rejects(session.request('/revoked'), { name: 'AbortError' })
  assert.deepEqual(reasons, ['signed-out'])
  assert.equal(fetch.mock.callCount(), 3)
})

for (const { name, ttl, deadline, totalQueries } of [
  { name: 'shorter', ttl: 4_000, deadline: 10_000, totalQueries: 2 },
  { name: 'longer', ttl: 32_000, deadline: 38_000, totalQueries: 8 },
]) test(`same-scope revalidation with a ${name} TTL replaces expiry and stops polling at the new deadline`, async (t) => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const timers = new Map()
  let nextTimerId = 1
  const setTimer = (fn, ms) => {
    const id = nextTimerId++
    timers.set(id, { at: now + Math.max(0, ms), fn })
    return id
  }
  const clearTimer = (id) => { timers.delete(id) }
  const advanceTo = async (target) => {
    while (true) {
      let earliestId = null
      let earliestAt = Infinity
      for (const [id, entry] of timers.entries()) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at
          earliestId = id
        }
      }
      if (earliestId === null) break
      now = earliestAt
      const entry = timers.get(earliestId)
      timers.delete(earliestId)
      entry.fn()
      await new Promise((r) => setImmediate(r))
    }
    now = target
  }

  let serverExpiresIn = 30_000
  t.mock.method(globalThis, 'fetch', (path) => {
    if (path === '/v1/user/session') {
      return Promise.resolve(Response.json({ scope, expires_in_ms: serverExpiresIn }))
    }
    return Promise.resolve(new Response(null, { status: 200 }))
  })

  // Initial check: deadline = 1000 + 30_000 = 31_000
  const initial = await checkBrowserSession(new AbortController().signal)
  assert.equal(initial.scope, scope)
  assert.equal(initial.deadline, 31_000)

  const ended = []
  let queryRuns = 0
  const scheduler = new QueryScheduler({
    now: () => now,
    setTimeout: setTimer,
    clearTimeout: clearTimer,
  })
  scheduler.setVisible(true)
  const session = new BrowserSession(scope, (reason) => {
    ended.push(reason)
    scheduler.dispose()
  })
  scheduler.register('current:pc-1', async () => { queryRuns += 1 })
  await new Promise((r) => setImmediate(r))
  assert.equal(queryRuns, 1)

  const expiry = watchSessionExpiry(initial.deadline, () => session.end('expired'), {
    now: () => now, setTimeout: setTimer, clearTimeout: clearTimer,
  })

  // Advance to 6_000 -> second query runs
  await advanceTo(6_000)
  assert.equal(queryRuns, 2)
  assert.deepEqual(ended, [])

  serverExpiresIn = ttl
  const rechecked = await checkBrowserSession(new AbortController().signal)
  const decision = reconcileSessionCheck(session.scope, initial.deadline, rechecked, now)
  assert.equal(decision.action, 'keep')
  assert.equal(decision.changed, true)
  assert.equal(decision.deadline, deadline)
  expiry.update(decision.deadline)

  await advanceTo(deadline - 1)
  assert.deepEqual(ended, [])
  assert.equal(queryRuns, totalQueries)
  await advanceTo(deadline)
  assert.deepEqual(ended, ['expired'])

  await advanceTo(deadline + 10_000)
  assert.equal(queryRuns, totalQueries)
  assert.equal(timers.size, 0)
})

test('same-scope revalidation adopts a later or an earlier server deadline', () => {
  const later = reconcileSessionCheck(scope, 31_000, { scope, deadline: 61_000 }, 6_000)
  assert.deepEqual(later, { action: 'keep', deadline: 61_000, changed: true })
  const earlier = reconcileSessionCheck(scope, 31_000, { scope, deadline: 10_000 }, 6_000)
  assert.deepEqual(earlier, { action: 'keep', deadline: 10_000, changed: true })
  const same = reconcileSessionCheck(scope, 31_000, { scope, deadline: 31_000 }, 6_000)
  assert.deepEqual(same, { action: 'keep', deadline: 31_000, changed: false })
})

test('revalidation ends the session on past deadline, scope change or server reason', () => {
  assert.deepEqual(reconcileSessionCheck(scope, 31_000, { scope, deadline: 6_000 }, 6_000),
    { action: 'end', reason: 'expired' })
  assert.deepEqual(reconcileSessionCheck(scope, 31_000, { scope: 'b'.repeat(64), deadline: 61_000 }, 6_000),
    { action: 'end', reason: 'signed-out' })
  assert.deepEqual(reconcileSessionCheck(scope, 31_000, { reason: 'expired' }, 6_000),
    { action: 'end', reason: 'expired' })
})

test('earlier same-scope expiry during a pending retry aborts the in-flight query and the retry never runs in the next session', async (t) => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const timers = new Map()
  let nextTimerId = 1
  const clock = {
    now: () => now,
    setTimeout: (fn, ms) => { const id = nextTimerId++; timers.set(id, { at: now + Math.max(0, ms), fn }); return id },
    clearTimeout: (id) => { timers.delete(id) },
  }
  const settle = () => new Promise((r) => setImmediate(r))
  const advanceTo = async (target) => {
    while (true) {
      let earliest = null
      for (const [id, entry] of timers) if (entry.at <= target && (!earliest || entry.at < earliest[1].at)) earliest = [id, entry]
      if (!earliest) break
      now = earliest[1].at
      timers.delete(earliest[0])
      earliest[1].fn()
      await settle(); await settle()
    }
    now = target
  }

  const newScope = 'b'.repeat(64)
  let serverExpiresIn = 30_000
  const fetches = []
  t.mock.method(globalThis, 'fetch', (path, options = {}) => {
    if (path === '/v1/user/session') return Promise.resolve(Response.json({ scope, expires_in_ms: serverExpiresIn }))
    const call = { path, at: now, scope: options.headers?.['X-Pct-Session'], signal: options.signal }
    fetches.push(call)
    if (path === '/current' && call.scope === newScope) {
      return Promise.resolve(Response.json({ items: [] }))
    }
    if (path === '/current') return Promise.resolve(new Response(null, { status: 503 }))
    // /history stays in flight until its signal aborts.
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
  })

  const initial = await checkBrowserSession(new AbortController().signal)
  assert.equal(initial.deadline, 31_000)
  const ended = []
  const oldScheduler = new QueryScheduler(clock)
  oldScheduler.setVisible(true)
  const oldSession = new BrowserSession(scope, (reason) => { ended.push(reason); oldScheduler.dispose() })
  let oldCurrentRuns = 0
  oldScheduler.register('current', async (signal) => {
    oldCurrentRuns++
    const response = await oldSession.request('/current', signal)
    if (!response.ok) throw await responseError(response)
  })
  oldScheduler.register('history', async (signal) => { await oldSession.request('/history', signal) })
  await settle(); await settle(); await settle()

  // current failed -> 5 s backoff is pending; history is in flight.
  assert.equal(oldCurrentRuns, 1)
  assert.equal(oldScheduler.status().find((item) => item.key === 'current')?.retryInMs, 5000)
  const inFlight = fetches.find((call) => call.path === '/history')
  assert.ok(inFlight)
  assert.equal(inFlight.signal.aborted, false)

  const expiry = watchSessionExpiry(initial.deadline, () => oldSession.end('expired'), clock)
  await advanceTo(2_000)
  // Same-scope revalidation moves expiry EARLIER than the pending retry (6 000).
  serverExpiresIn = 2_000
  const decision = reconcileSessionCheck(oldSession.scope, initial.deadline, await checkBrowserSession(new AbortController().signal), now)
  assert.deepEqual(decision, { action: 'keep', deadline: 4_000, changed: true })
  expiry.update(decision.deadline)

  await advanceTo(3_999)
  assert.deepEqual(ended, [])
  assert.equal(inFlight.signal.aborted, false)
  await advanceTo(4_000)
  assert.deepEqual(ended, ['expired'])
  assert.equal(inFlight.signal.aborted, true)
  assert.equal(timers.size, 0)

  // Next session gets its own scheduler; the old pending retry must not run there.
  const newSession = new BrowserSession(newScope, () => {})
  const newScheduler = new QueryScheduler(clock)
  newScheduler.setVisible(true)
  newScheduler.register('current', async (signal) => {
    const response = await newSession.request('/current', signal)
    if (!response.ok) throw await responseError(response)
  })
  await settle(); await settle()
  await advanceTo(initial.deadline + 5_000)
  assert.equal(oldCurrentRuns, 1)
  assert.equal(fetches.filter((call) => call.path === '/current' && call.scope === scope).length, 1)
  assert.equal(fetches.filter((call) => call.at > 4_000 && call.scope === scope).length, 0)
  const newCurrentCalls = fetches.filter((call) => call.path === '/current' && call.scope === newScope)
  assert.deepEqual(newCurrentCalls.slice(0, 2).map((call) => call.at), [4_000, 9_000])
  assert.ok(newCurrentCalls.some((call) => call.at > initial.deadline))
  newScheduler.dispose()
})
