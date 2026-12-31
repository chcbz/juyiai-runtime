// TeamDeliveryCanaryTest owns the server and private temp directory. Sessions arrive only on stdin.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { teamCanary } from './team-node-canary.mjs'

const { origin, sessions, root, template, announceOnly = false, dropConsumeAck = false } = JSON.parse(fs.readFileSync(0, 'utf8'))
const notice = template === 'notice:1'
if (announceOnly) assert.equal(dropConsumeAck, false)
assert.equal(sessions.length, template === 'campaign-trio:1' ? 4 : 2)
assert.equal(new Set(sessions.map(s => s.session.canonicalAgentId)).size, sessions.length)
await Promise.all(sessions.map(async ({ session, receipt }, i) => {
  session.sessionGeneration = String(session.sessionGeneration)
  receipt.sessionGeneration = String(receipt.sessionGeneration)
  const rootDir = path.join(root, `runtime${i}`)
  fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 })
  const injectFailure = template === 'campaign-trio:1' && i === 0
  let failed = false, rejected = false, violation = false
  let dropped = false, queried = false
  let announcements = 0
  const lostResponse = new Error('synthetic consume response loss')
  async function send (url, opts) {
    const phase = url.pathname.includes('result-commits') ? 'stage' : url.pathname.split('/').at(-1)
    try {
      if (announceOnly) {
        assert.equal(++announcements, 1)
        assert.equal(opts.method, 'GET')
        assert.equal(url.href, `${origin}/internal/agent/executions/commands`)
        assert.equal(opts.body, undefined)
        assert.equal(opts.headers['Team-Protocol'], 'team-node-1')
        assert.deepEqual(Object.keys(opts.headers).filter(k => k.toLowerCase() === 'team-templates'), ['Team-Templates'])
        assert.equal(opts.headers['Team-Templates'], notice ? 'notice:1' : 'notice:1 campaign:1 campaign-trio:1')
      }
      if (injectFailure) assert.ok(['commands', 'lease', 'context'].includes(phase))
      if (dropped) assert.equal(phase, 'receipt')
      const res = await fetch(url, opts)
      if (announceOnly) {
        assert.equal(res.status, 200)
        assert.deepEqual((await res.clone().json()).data.items, [])
      }
      if (dropConsumeAck && phase === 'consume') {
        assert.equal(res.status, 200)
        assert.equal((await res.json()).data.disposition, 'STARTED')
        dropped = true
        throw lostResponse
      }
      if (dropped && phase === 'receipt') {
        assert.equal(res.status, 200)
        assert.equal((await res.clone().json()).data.disposition, 'STARTED')
        queried = true
      }
      console.log('TEAM_RUNTIME', Date.now(), i, phase, res.status)
      if (injectFailure && phase === 'lease') {
        assert.equal(res.status, 200)
        const { version, token } = (await res.clone().json()).data
        const requestId = randomUUID(), headers = new Headers(opts.headers)
        headers.set('X-Request-Id', requestId)
        headers.set('Idempotency-Key', randomUUID())
        const data = { fence: { version, token }, code: 'AGENT_DELIVERY_FAILED' }
        const failure = await fetch(new URL('failure', url), { ...opts, headers,
          body: JSON.stringify({ protocolVersion: 1, requestId, data }) })
        assert.equal(failure.status, 200)
        failed = true
      } else if (failed && phase === 'context') {
        assert.equal(res.status, 409)
        rejected = true
      } else if (phase === 'context') {
        const { data: ctx } = await res.clone().json()
        assert.equal(ctx.template, template)
        if (notice) {
          const kinds = ctx.inputManifest.map(r => r.kind).sort()
          if (ctx.nodeId === 'merge') {
            assert.equal(i, 1)
            assert.deepEqual(kinds, ['DECISION', 'UPSTREAM', 'UPSTREAM'])
            assert.deepEqual(ctx.outputPorts, ['basis', 'notice'])
          } else {
            assert.equal(ctx.nodeId, i === 0 ? 'change' : 'base')
            assert.deepEqual(kinds, ['SOURCE'])
            assert.equal(ctx.inputManifest[0].refId, ctx.nodeId)
          }
        }
      }
      return res
    } catch (error) {
      if (error === lostResponse) throw error
      violation = true
      throw new Error('unexpected isolated transport response')
    }
  }
  const lane = teamCanary({ probeEmptyOrdinary: !announceOnly && !dropConsumeAck && !injectFailure,
    apiOrigin: origin, rootDir, registrationAck: { runtimeAuth: receipt }, session, send, promotion: !notice })
  try {
    const result = await lane.poll()
    if (announceOnly) assert.equal(result.status, 'IDLE')
    else if (rejected || queried) assert.equal(result.status, 'PARTIAL')
    else assert.ok(['IDLE', 'PROGRESSED'].includes(result.status), 'unexpected team poll failure')
  } finally { lane.stop() }
  if (announceOnly) assert.equal(announcements, 1)
  if (dropConsumeAck) assert.ok(dropped && queried)
  assert.ok(!violation && failed === rejected, 'isolated transport or fence check failed')
}))
