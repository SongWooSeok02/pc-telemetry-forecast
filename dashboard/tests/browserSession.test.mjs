import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BrowserSession, checkBrowserSession, logoutBrowserSession, reconcileSessionCheck } from '../src/browserSession.ts'
import { QueryScheduler } from '../src/queryScheduler.ts'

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

test('same-scope session revalidation updates expiry deadline and aligns query scheduler timer', async (t) => {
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

  let activeDeadline = initial.deadline
  let expiryTimer = null
  const scheduleExpiry = () => {
    if (expiryTimer !== null) clearTimer(expiryTimer)
    const remaining = activeDeadline - now
    if (remaining <= 0) session.end('expired')
    else expiryTimer = setTimer(() => scheduleExpiry(), remaining)
  }
  scheduleExpiry()

  // Advance to 6_000 -> second query runs
  await advanceTo(6_000)
  assert.equal(queryRuns, 2)
  assert.deepEqual(ended, [])

  // Revalidate at 6_000: server shortens remaining TTL to 4_000ms (actual expiry at 10_000)
  serverExpiresIn = 4_000
  const rechecked = await checkBrowserSession(new AbortController().signal)
  const decision = reconcileSessionCheck(session.scope, activeDeadline, rechecked, now)
  assert.equal(decision.action, 'keep')
  assert.equal(decision.changed, true)
  assert.equal(decision.deadline, 10_000)
  activeDeadline = decision.deadline
  scheduleExpiry()

  // Advance to 10_000 -> expiry fires BEFORE the 11_000 scheduled query, disposing scheduler
  await advanceTo(10_000)
  assert.deepEqual(ended, ['expired'])

  // Advance past 11_000 and 20_000 -> no further queries fire after updated expiry
  await advanceTo(20_000)
  assert.equal(queryRuns, 2)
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
