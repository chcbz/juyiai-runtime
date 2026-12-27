import test from 'node:test'
import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { RuntimeV1Client } from '../lib/runtime-client.mjs'
import { EXECUTION_PAYLOAD_FILES } from '../lib/execution-adapter.mjs'

test('team transport restricts negotiated run calls and wraps exactly once', async () => {
  const origin = 'http://127.0.0.1:19876'
  const base = `${origin}/internal/agent/executions/e-1/runs/r-1/team/`
  const calls = []
  const api = new RuntimeV1Client({ manifest: {}, apiBaseUrl: origin, stateDir: '/unused', hostId: 'h', runtimeInstanceId: 'r',
    fetchFn: async (url, config) => {
      const { requestId, protocolVersion, data } = JSON.parse(config.body)
      assert.equal(requestId, config.headers.get('X-Request-Id'))
      assert.equal(protocolVersion, 1)
      assert.deepEqual(data, { version: '1' })
      assert.equal(config.headers.get('Team-Protocol'), 'team-node-1')
      assert.match(config.headers.get('Authorization'), /^AgentRuntime /)
      calls.push(url.href)
      return new Response(null, { status: 204 })
    } })
  api.currentSession = { installationId: 'i', canonicalAgentId: 'a', hostId: 'h', runtimeInstanceId: 'r', sessionGeneration: '1', sessionToken: `rts1_${'a'.repeat(64)}` }
  const post = { method: 'POST', headers: { 'Team-Protocol': 'team-node-1', 'Content-Type': 'application/json' }, body: '{"version":"1"}' }
  for (const action of ['context', 'admission', 'consume', 'receipt']) {
    await api.nativeFetch(base + action, post)
    for (const override of [{ method: 'GET' }, { headers: {} }, { headers: { 'Team-Protocol': 'team-2' } }]) {
      await assert.rejects(api.nativeFetch(base + action, { ...post, ...override }), { code: 'RUNTIME_NATIVE_SCOPE_INVALID' })
    }
  }
  for (const invalid of ['admin', 'context/other', 'receipt?', '%63onsume', 'consume#fragment']) {
    await assert.rejects(api.nativeFetch(base + invalid, post), { code: 'RUNTIME_NATIVE_SCOPE_INVALID' })
  }
  assert.equal(calls.length, 4)
})
test('installed team gateway has its exact runtime dependencies', async () => {
  for (const file of ['team-node.mjs', 'team-node-wire.mjs', 'team-node-synthetic.py']) {
    assert.equal(EXECUTION_PAYLOAD_FILES.filter(x => x === file).length, 1)
    assert.ok((await stat(new URL(`../../codex-bridge/${file}`, import.meta.url))).isFile())
  }
})
