// Read-only JOIN probe. Use the real mixed poll and empty sandbox handshake;
// never claim work or provide a template that the lane did not advertise.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { teamCanary } from './team-node-canary.mjs'

async function discover ({ session, receipt }, origin, rootDir) {
  mkdirSync(rootDir, { mode: 0o700 })
  session.sessionGeneration = String(session.sessionGeneration)
  receipt.sessionGeneration = String(receipt.sessionGeneration)
  const observed = new Map()
  let advertised = false
  const send = async (url, options) => {
    assert.equal(url.href, `${origin}/internal/agent/executions/commands`)
    assert.equal(options.method, 'GET')
    assert.equal(options.body, undefined)
    const headers = new Headers(options.headers)
    const protocol = headers.get('Team-Protocol')
    assert.ok(protocol === null || protocol === 'team-node-1')
    const inbox = protocol ? 'team' : 'ordinary'
    assert.ok(!observed.has(inbox))
    const templates = headers.get('Team-Templates')
    if (templates !== null) {
      assert.equal(inbox, 'team')
      assert.equal(templates, 'notice:1')
      advertised = true
    }
    observed.set(inbox, 0)
    const response = await fetch(url, options)
    assert.equal(response.status, 200)
    const { data, code } = await response.clone().json()
    assert.equal(code, 'E0')
    assert.ok(Array.isArray(data.items) && data.items.length === 0)
    observed.set(inbox, response.status)
    return response
  }
  const lane = teamCanary({ apiOrigin: origin, rootDir, registrationAck: { runtimeAuth: receipt }, session, send, probeEmptyOrdinary: true })
  try {
    const result = await lane.poll()
    assert.equal(result.status, advertised ? 'IDLE' : 'PARTIAL')
    assert.equal(result.processed, 0)
    assert.equal(result.deferred, 0)
    assert.deepEqual(result.executionErrors, [])
    assert.equal(observed.get('ordinary'), 200)
    assert.equal(observed.get('team'), 200)
    const probe = lane.probeStatus()
    assert.equal(probe === 'READY', advertised)
    return { ordinary: observed.get('ordinary'), team: observed.get('team'), advertised, status: result.status, probe }
  } finally { lane.stop() }
}

try {
  assert.notEqual(process.getuid(), 0)
  const { origin, root, sessions, template } = JSON.parse(readFileSync(0, 'utf8'))
  assert.equal(template, 'notice:1')
  assert.equal(sessions.length, 2)
  assert.equal(new Set(sessions.map(s => s.session.canonicalAgentId)).size, 2)
  const rows = await Promise.all(sessions.map((s, i) => discover(s, origin, join(root, `runtime${i}`))))
  process.stdout.write(JSON.stringify(rows))
} catch {
  // Do not emit raw HTTP, headers or session diagnostics to the test runner.
  process.exitCode = 1
}
