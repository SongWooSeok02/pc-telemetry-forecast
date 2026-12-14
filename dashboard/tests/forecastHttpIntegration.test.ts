import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { emptyForecast, matchActuals, readForecastUpdate, type ForecastScope } from '../src/forecastData.ts'

const dashboardRoot = fileURLToPath(new URL('..', import.meta.url))
const tmpParent = join(dashboardRoot, 'node_modules', '.tmp')
mkdirSync(tmpParent, { recursive: true })
const output = mkdtempSync(join(tmpParent, 'forecast-http-integration-'))
for (const [file, extension] of [['queryErrors', 'ts'], ['forecastData', 'ts'], ['ForecastChart', 'tsx']]) {
  const source = readFileSync(join(dashboardRoot, 'src', `${file}.${extension}`), 'utf8')
  const result = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } })
  writeFileSync(join(output, `${file}.mjs`), result.outputText.replace(/(['"])\.\/(forecastData|queryErrors)(?:\.ts)?\1/g, "'./$2.mjs'"))
}
const Chart = (await import(pathToFileURL(join(output, 'ForecastChart.mjs')).href)).default

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
) {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  try {
    await run(`http://127.0.0.1:${address.port}`)
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  }
}

test('ForecastChart parses and renders contract-fixture HTTP prediction and raw history responses', async () => {
  const now = Date.parse('2026-11-19T12:00:00Z')
  const scope: ForecastScope = { machineId: '11111111-1111-1111-1111-111111111111', sensorId: 'cpu/package/temp', unit: 'Cel', hours: 1 }
  const seenPaths: string[] = []

  await withServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    seenPaths.push(url.pathname)
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    if (url.pathname === `/v1/machines/${scope.machineId}/predictions`) {
      assert.equal(url.searchParams.get('sensor_id'), scope.sensorId)
      res.end(JSON.stringify({
        items: [
          {
            target_at: '2026-11-19T11:59:40+00:00',
            generated_at: '2026-11-19T11:58:40+00:00',
            value: 50.5,
            unit: 'Cel',
            model_version: 'temperature-v2',
            status: 'ok',
            reason: null,
          },
          {
            target_at: '2026-11-19T12:00:20+00:00',
            generated_at: '2026-11-19T11:59:20+00:00',
            value: 51.0,
            unit: 'Cel',
            model_version: 'builtin:persistence:v1',
            status: 'fallback',
            reason: 'no_active_model',
          },
          {
            target_at: '2026-11-19T12:00:40+00:00',
            generated_at: '2026-11-19T11:59:40+00:00',
            value: null,
            unit: 'Cel',
            model_version: 'builtin:none',
            status: 'unavailable',
            reason: 'stale_or_missing_input',
          },
        ],
        truncated: false,
      }))
      return
    }
    if (url.pathname === `/v1/dashboard/machines/${scope.machineId}/sensors/${encodeURIComponent(scope.sensorId)}/history`) {
      assert.equal(url.searchParams.get('resolution'), 'raw')
      res.end(JSON.stringify({
        machineId: scope.machineId,
        sensorId: scope.sensorId,
        unit: scope.unit,
        resolution: 'raw',
        nextCursor: 'cursor-http-1',
        aggregationUpdatedAt: '2026-11-19T12:00:00+00:00',
        aggregationPending: false,
        points: [
          { lastObservedAt: '2026-11-19T11:59:40+00:00', receivedAt: '2026-11-19T11:59:41+00:00', value: 49.5, quality: 'ok' },
        ],
      }))
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }))
  }, async (baseUrl) => {
    const data = await readForecastUpdate(fetch, baseUrl, scope, emptyForecast(scope), new AbortController().signal, now)
    assert.equal(seenPaths.length, 2)
    assert.equal(data.predictions.length, 3)
    assert.equal(data.predictions[0].unit, 'Cel')
    assert.equal(data.actuals.length, 1)

    const html = renderToStaticMarkup(React.createElement(Chart, {
      data,
      busy: false,
      error: null,
      unsupported: false,
      label: 'CPU 온도',
      unit: scope.unit,
      hours: scope.hours,
      onHoursChange: () => {},
      now,
    }))
    for (const expected of [
      '<svg',
      'forecast-actual',
      'forecast-model',
      'forecast-baseline',
      'temperature-v2',
      'builtin:persistence:v1',
      'no_active_model',
      'stale_or_missing_input',
      '50.5 Cel',
      '49.5 Cel',
    ]) {
      assert.ok(html.includes(expected), `expected rendered chart to include ${expected}`)
    }
  })
})

test('mixed contract-fixture HTTP page omits legacy null-unit rows while rendering valid rows', async () => {
  const now = Date.parse('2026-11-19T12:00:00Z')
  const scope: ForecastScope = { machineId: '11111111-1111-1111-1111-111111111111', sensorId: 'cpu/package/temp', unit: 'Cel', hours: 1 }

  await withServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    res.setHeader('Content-Type', 'application/json')
    if (url.pathname === `/v1/machines/${scope.machineId}/predictions`) {
      res.end(JSON.stringify({
        items: [
          {
            target_at: '2026-11-19T11:59:30+00:00',
            generated_at: '2026-11-19T11:58:30+00:00',
            value: 49.0,
            unit: null,
            model_version: 'legacy-v0',
            status: 'ok',
            reason: null,
          },
          {
            target_at: '2026-11-19T11:59:40+00:00',
            generated_at: '2026-11-19T11:58:40+00:00',
            value: 50.5,
            unit: 'Cel',
            model_version: 'temperature-v2',
            status: 'ok',
            reason: null,
          },
        ],
        truncated: false,
      }))
      return
    }
    res.end(JSON.stringify({
      machineId: scope.machineId,
      sensorId: scope.sensorId,
      unit: scope.unit,
      resolution: 'raw',
      nextCursor: 'cursor-http-mixed',
      aggregationUpdatedAt: '2026-11-19T12:00:00+00:00',
      aggregationPending: false,
      points: [
        { lastObservedAt: '2026-11-19T11:59:40+00:00', receivedAt: '2026-11-19T11:59:41+00:00', value: 49.5, quality: 'ok' },
      ],
    }))
  }, async (baseUrl) => {
    const data = await readForecastUpdate(fetch, baseUrl, scope, emptyForecast(scope), new AbortController().signal, now)
    assert.equal(data.predictions.length, 1)
    assert.equal(data.predictions[0].model_version, 'temperature-v2')
    const html = renderToStaticMarkup(React.createElement(Chart, {
      data,
      busy: false,
      error: null,
      unsupported: false,
      label: 'CPU 온도',
      unit: scope.unit,
      hours: scope.hours,
      onHoursChange: () => {},
      now,
    }))
    assert.ok(html.includes('temperature-v2'))
    assert.ok(html.includes('50.5 Cel'))
    assert.ok(!html.includes('legacy-v0'))
  })
})

test('only-legacy contract-fixture HTTP page renders empty state without guessing unit', async () => {
  const now = Date.parse('2026-11-19T12:00:00Z')
  const scope: ForecastScope = { machineId: '11111111-1111-1111-1111-111111111111', sensorId: 'cpu/package/temp', unit: 'Cel', hours: 1 }

  await withServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    res.setHeader('Content-Type', 'application/json')
    if (url.pathname === `/v1/machines/${scope.machineId}/predictions`) {
      res.end(JSON.stringify({
        items: [
          {
            target_at: '2026-11-19T11:59:40+00:00',
            generated_at: '2026-11-19T11:58:40+00:00',
            value: 49.0,
            unit: null,
            model_version: 'legacy-v0',
            status: 'ok',
            reason: null,
          },
        ],
        truncated: false,
      }))
      return
    }
    res.end(JSON.stringify({
      machineId: scope.machineId,
      sensorId: scope.sensorId,
      unit: scope.unit,
      resolution: 'raw',
      nextCursor: 'cursor-http-legacy',
      aggregationUpdatedAt: null,
      aggregationPending: false,
      points: [],
    }))
  }, async (baseUrl) => {
    const data = await readForecastUpdate(fetch, baseUrl, scope, emptyForecast(scope), new AbortController().signal, now)
    assert.deepEqual(data.predictions, [])
    const html = renderToStaticMarkup(React.createElement(Chart, {
      data,
      busy: false,
      error: null,
      unsupported: false,
      label: 'CPU 온도',
      unit: scope.unit,
      hours: scope.hours,
      onHoursChange: () => {},
      now,
    }))
    assert.match(html, /비교할 예측 데이터가 없습니다/)
    assert.doesNotMatch(html, /<svg/)
    assert.ok(!html.includes('legacy-v0'))
  })
})

test('PR #51 and #34 response format matches same-timestamp observations and predictions across UTC formats', async () => {
  const now = Date.parse('2026-11-19T12:00:00Z')
  const scope: ForecastScope = { machineId: '11111111-1111-1111-1111-111111111111', sensorId: 'cpu/package/temp', unit: 'Cel', hours: 1 }

  await withServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    if (url.pathname === `/v1/machines/${scope.machineId}/predictions`) {
      // PR #34 (10s UTC slots, target_at = generated_at + 60s) + PR #51 (creation-time unit)
      res.end(JSON.stringify({
        items: [
          {
            target_at: '2026-11-19T11:59:40+00:00',
            generated_at: '2026-11-19T11:58:40+00:00',
            value: 52.25,
            unit: 'Cel',
            model_version: 'temperature-v2',
            status: 'ok',
            reason: null,
          },
          {
            target_at: '2026-11-19T11:59:50+00:00',
            generated_at: '2026-11-19T11:58:50+00:00',
            value: 53.0,
            unit: 'Cel',
            model_version: 'builtin:persistence:v1',
            status: 'fallback',
            reason: 'no_active_model',
          },
          {
            target_at: '2026-11-19T12:00:00+00:00',
            generated_at: '2026-11-19T11:59:00+00:00',
            value: 54.0,
            unit: 'Cel',
            model_version: 'temperature-v2',
            status: 'ok',
            reason: null,
          },
          {
            target_at: '2026-11-19T12:00:10+00:00',
            generated_at: '2026-11-19T11:59:10+00:00',
            value: 54.5,
            unit: 'Cel',
            model_version: 'temperature-v2',
            status: 'ok',
            reason: null,
          },
        ],
        truncated: false,
      }))
      return
    }
    if (url.pathname === `/v1/dashboard/machines/${scope.machineId}/sensors/${encodeURIComponent(scope.sensorId)}/history`) {
      res.end(JSON.stringify({
        machineId: scope.machineId,
        sensorId: scope.sensorId,
        unit: scope.unit,
        resolution: 'raw',
        nextCursor: 'cursor-pr51-34-match',
        aggregationUpdatedAt: '2026-11-19T12:00:00Z',
        aggregationPending: false,
        points: [
          // Earlier observation before target_at must not be substituted
          { lastObservedAt: '2026-11-19T11:59:39.999Z', receivedAt: '2026-11-19T11:59:40Z', value: 40.0, quality: 'ok' },
          // Exact same UTC instant expressed with Z (matches +00:00 target_at)
          { lastObservedAt: '2026-11-19T11:59:40Z', receivedAt: '2026-11-19T11:59:40.500Z', value: 51.75, quality: 'ok' },
          // Observation at +0.25s within [target_at, target_at + 1s) window
          { lastObservedAt: '2026-11-19T11:59:50.250000+00:00', receivedAt: '2026-11-19T11:59:51+00:00', value: 52.5, quality: 'ok' },
          // No observation at 12:00:00 -> should remain missing
        ],
      }))
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }))
  }, async (baseUrl) => {
    const data = await readForecastUpdate(fetch, baseUrl, scope, emptyForecast(scope), new AbortController().signal, now)
    const comparisons = matchActuals(data.predictions, data.actuals, now)
    assert.equal(comparisons.length, 4)

    // 11:59:40: exact UTC instant match (Z vs +00:00), earlier 11:59:39.999Z ignored
    assert.equal(comparisons[0].state, 'ok')
    assert.equal(comparisons[0].prediction.value, 52.25)
    assert.equal(comparisons[0].actual?.value, 51.75)
    assert.equal(comparisons[0].actual?.observedAt, '2026-11-19T11:59:40Z')

    // 11:59:50: matched within 1s window with microsecond precision
    assert.equal(comparisons[1].state, 'ok')
    assert.equal(comparisons[1].prediction.status, 'fallback')
    assert.equal(comparisons[1].actual?.value, 52.5)

    // 12:00:00: no observation at target_at -> missing
    assert.equal(comparisons[2].state, 'missing')
    assert.equal(comparisons[2].actual, null)

    // 12:00:10: future target_at -> future
    assert.equal(comparisons[3].state, 'future')
    assert.equal(comparisons[3].actual, null)

    const html = renderToStaticMarkup(React.createElement(Chart, {
      data,
      busy: false,
      error: null,
      unsupported: false,
      label: 'CPU 온도',
      unit: scope.unit,
      hours: scope.hours,
      onHoursChange: () => {},
      now,
    }))
    assert.ok(html.includes('52.25 Cel'))
    assert.ok(html.includes('51.75 Cel'))
  })
})

test('delayed generation: chart links only the observation at target_at (input + 60s), not generation + 60s', async () => {
  // Contract asked of #34: target_at = last consumed input + 60s, even when the job runs late.
  // Here input 12:00:26, generation 12:00:37 -> target 12:01:26; generation + 60s would be 12:01:37.
  const now = Date.parse('2026-11-19T12:01:45Z')
  const scope: ForecastScope = { machineId: '11111111-1111-1111-1111-111111111111', sensorId: 'cpu/package/temp', unit: 'Cel', hours: 1 }

  await withServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    res.setHeader('Content-Type', 'application/json')
    if (url.pathname === `/v1/machines/${scope.machineId}/predictions`) {
      res.end(JSON.stringify({
        items: [{
          target_at: '2026-11-19T12:01:26+00:00',
          generated_at: '2026-11-19T12:00:37+00:00',
          value: 61.0,
          unit: 'Cel',
          model_version: 'temperature-v2',
          status: 'ok',
          reason: null,
        }],
        truncated: false,
      }))
      return
    }
    if (url.pathname === `/v1/dashboard/machines/${scope.machineId}/sensors/${encodeURIComponent(scope.sensorId)}/history`) {
      res.end(JSON.stringify({
        machineId: scope.machineId,
        sensorId: scope.sensorId,
        unit: scope.unit,
        resolution: 'raw',
        nextCursor: 'cursor-delayed-generation',
        aggregationUpdatedAt: '2026-11-19T12:01:45Z',
        aggregationPending: false,
        points: [
          { lastObservedAt: '2026-11-19T12:01:26Z', receivedAt: '2026-11-19T12:01:27Z', value: 60.25, quality: 'ok' },
          { lastObservedAt: '2026-11-19T12:01:37Z', receivedAt: '2026-11-19T12:01:38Z', value: 99.75, quality: 'ok' },
        ],
      }))
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND' } }))
  }, async (baseUrl) => {
    const data = await readForecastUpdate(fetch, baseUrl, scope, emptyForecast(scope), new AbortController().signal, now)
    assert.equal(data.predictions.length, 1)
    const [comparison] = matchActuals(data.predictions, data.actuals, now)
    assert.equal(comparison.state, 'ok')
    assert.equal(comparison.actual?.observedAt, '2026-11-19T12:01:26Z')
    assert.equal(comparison.actual?.value, 60.25)

    const html = renderToStaticMarkup(React.createElement(Chart, {
      data, busy: false, error: null, unsupported: false, label: 'CPU 온도', unit: scope.unit, hours: scope.hours, onHoursChange: () => {}, now,
    }))
    assert.ok(html.includes('61 Cel') || html.includes('61.0 Cel'), 'prediction value rendered')
    assert.ok(html.includes('60.25 Cel'), 'target-time observation rendered')
  })
})

test('replayed #34 prediction renders against the reported target, even when the input-based target differs', async () => {
  // Transcribed from the documented API item for #34 e83bd6d in docs/s3-06-target-time-verification.md.
  const prediction = {
    target_at: '2026-12-08T15:43:37+00:00',
    generated_at: '2026-12-08T15:42:37+00:00',
    value: 42,
    unit: 'C',
    model_version: 'builtin:persistence:v1',
    status: 'fallback',
    reason: 'no_active_model',
  }
  const now = Date.parse('2026-12-08T15:43:45Z')
  const scope: ForecastScope = { machineId: '11111111-1111-1111-1111-111111111111', sensorId: 'cpu/package/temp', unit: prediction.unit, hours: 1 }
  const targetObservation = '2026-12-08T15:43:37Z'

  await withServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    res.setHeader('Content-Type', 'application/json')
    if (url.pathname === `/v1/machines/${scope.machineId}/predictions`) {
      res.end(JSON.stringify({ items: [prediction], truncated: false }))
      return
    }
    if (url.pathname !== `/v1/dashboard/machines/${scope.machineId}/sensors/${encodeURIComponent(scope.sensorId)}/history`) {
      res.statusCode = 404
      res.end()
      return
    }
    res.end(JSON.stringify({
      machineId: scope.machineId,
      sensorId: scope.sensorId,
      unit: scope.unit,
      resolution: 'raw',
      nextCursor: 'cursor-captured-target',
      aggregationUpdatedAt: null,
      aggregationPending: false,
      points: [
        { lastObservedAt: '2026-12-08T15:43:26Z', receivedAt: '2026-12-08T15:43:27Z', value: 99.75, quality: 'ok' },
        { lastObservedAt: targetObservation, receivedAt: '2026-12-08T15:43:38Z', value: 41.25, quality: 'ok' },
      ],
    }))
  }, async (baseUrl) => {
    const data = await readForecastUpdate(fetch, baseUrl, scope, emptyForecast(scope), new AbortController().signal, now)
    const comparisons = matchActuals(data.predictions, data.actuals, now)
    assert.equal(comparisons.length, 1)
    assert.equal(comparisons[0].actual?.observedAt, targetObservation)

    const html = renderToStaticMarkup(React.createElement(Chart, {
      data, busy: false, error: null, unsupported: false, label: 'CPU', unit: scope.unit, hours: scope.hours, onHoursChange: () => {}, now,
    }))
    const rows = html.match(/<tbody>(.*?)<\/tbody>/)?.[1]
    assert.ok(rows?.includes('<td>42 C</td><td>41.25 C</td>'))
    assert.equal(rows.includes('99.75'), false)
  })
})
