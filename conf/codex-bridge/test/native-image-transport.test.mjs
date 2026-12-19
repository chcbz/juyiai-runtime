import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import https from 'node:https'
import { gzipSync } from 'node:zlib'
import { PassThrough } from 'node:stream'
import { prepareNativeImageCall, postNativeImage } from '../native-image-transport.mjs'

const png = readFileSync(new URL('./fixtures/native-edit-input.png', import.meta.url))
function fixture(t, overrides = {}) {
  const home = mkdtempSync('/var/tmp/cyf-image-transport-')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(resolve(home, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'fixture-subject-key' }), { mode: 0o600 })
  const provider = { id: 'chat', baseUrl: 'https://gateway.example/v1', wireApi: 'responses' }
  const config = { cli_auth_credentials_store: 'file', model_provider: provider.id,
    model_providers: { chat: { base_url: provider.baseUrl, wire_api: provider.wireApi, requires_openai_auth: true } } }
  const events = []
  const args = { subjectHome: home, chatProvider: provider, configReadback: { config }, operation: 'generate', model: 'image-model',
    reserveOnce: async () => { events.push('reserve'); return true }, observeResponse: async entry => events.push(entry),
    fetchFn: async (url, req) => {
      events.push({ url, ...req, body: JSON.parse(req.body) })
      return imageResponse(url)
    }, ...overrides }
  return { events, args }
}
function imageResponse(url, image = png.toString('base64'), metadata = {}) {
  const res = new Response(JSON.stringify({ model: 'image-model', usage: { total_tokens: 42 }, data: [{ b64_json: image, ...metadata }] }),
    { headers: { 'Content-Type': 'application/json', 'X-Request-ID': 'provider-fixture' } })
  Object.defineProperty(res, 'url', { value: url })
  return res
}

test('native generation reuses the bound chat gateway and subject Key, after durable reservation', async t => {
  const { events, args } = fixture(t)
  const call = prepareNativeImageCall(args)
  assert.deepEqual(await call({ prompt: 'draw' }), png)
  assert.equal(events[0], 'reserve')
  const request = events[1]
  assert.equal(request.url, 'https://gateway.example/v1/images/generations')
  assert.equal(request.headers.Authorization, 'Bearer fixture-subject-key')
  assert.equal(request.redirect, 'error')
  assert.deepEqual(request.body, { model: 'image-model', prompt: 'draw', n: 1, output_format: 'png' })
  assert.deepEqual(events[2], { providerRequestId: 'provider-fixture', responseModel: 'image-model', usage: { total_tokens: 42 } })
  await assert.rejects(call({ prompt: 'draw' }), { code: 'NATIVE_IMAGE_ALREADY_STARTED' })
})

test('native edit sends only bounded material bytes, not paths or URLs', async t => {
  const { events, args } = fixture(t, { operation: 'edit', inputs: [{ contentMimeType: 'image/png', bytes: png }] })
  await prepareNativeImageCall(args)({ prompt: 'edit' })
  assert.equal(events[1].url, 'https://gateway.example/v1/images/edits')
  assert.deepEqual(events[1].body.images, [{ image_url: `data:image/png;base64,${png.toString('base64')}` }])
  assert.throws(() => prepareNativeImageCall({ ...args, inputs: [{ contentMimeType: 'image/png', url: 'https://elsewhere.example' }] }), { code: 'NATIVE_IMAGE_INPUT_INVALID' })
  assert.throws(() => prepareNativeImageCall({ ...args, inputs: [] }), { code: 'NATIVE_IMAGE_INPUT_INVALID' })
})

test('mismatched gateway, malformed auth, prior invocation and network failure cannot bypass the boundary', async t => {
  const { events, args } = fixture(t)
  assert.throws(() => prepareNativeImageCall({ ...args, chatProvider: { ...args.chatProvider, baseUrl: 'https://elsewhere.example/v1' } }), { code: 'MODEL_AUTH_CONFIG_INVALID' })
  await assert.rejects(prepareNativeImageCall({ ...args, reserveOnce: async () => false })({ prompt: 'draw' }), { code: 'NATIVE_IMAGE_ALREADY_STARTED' })
  assert.deepEqual(events, [])
  const call = prepareNativeImageCall({ ...args, fetchFn: async () => { throw Error('unsanitized upstream detail') } })
  await assert.rejects(call({ prompt: 'draw' }), { code: 'NATIVE_IMAGE_OUTCOME_UNKNOWN', message: 'NATIVE_IMAGE_OUTCOME_UNKNOWN' })
  await assert.rejects(call({ prompt: 'draw again' }), { code: 'NATIVE_IMAGE_ALREADY_STARTED' })
  writeFileSync(resolve(args.subjectHome, 'auth.json'), '{}')
  await assert.rejects(prepareNativeImageCall(args)({ prompt: 'draw' }), { code: 'MODEL_AUTH_INVALID' })
  assert.deepEqual(events, ['reserve'])
})

test('returned usage is observed even when the provider returns an invalid image', async t => {
  const { events, args } = fixture(t, { fetchFn: async url => imageResponse(url, 'bm90LWEtcG5n') })
  await assert.rejects(prepareNativeImageCall(args)({ prompt: 'draw' }), { code: 'CONTROLLED_IMAGE_RESPONSE_INVALID' })
  assert.deepEqual(events, ['reserve', { providerRequestId: 'provider-fixture', responseModel: 'image-model', usage: { total_tokens: 42 } }])
})

test('a redirected or wrong-origin response is not accepted or recorded as a valid reply', async t => {
  const { events, args } = fixture(t, { fetchFn: async () => imageResponse('https://elsewhere.example/v1/images/generations') })
  await assert.rejects(prepareNativeImageCall(args)({ prompt: 'draw' }), { code: 'CONTROLLED_IMAGE_PROVIDER_REJECTED' })
  assert.deepEqual(events, ['reserve'])
})

test('cancellation before dispatch does not contact the provider', async t => {
  const { events, args } = fixture(t)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(prepareNativeImageCall(args)({ prompt: 'draw', signal: controller.signal }), { code: 'NATIVE_IMAGE_CANCELLED' })
  assert.deepEqual(events, [])
})

test('external wait brackets only a reserved provider call; display transport never blocks the result', async t => {
  const waits = []
  const { args } = fixture(t, { observeBlockingCall(waiting) {
    waits.push(waiting)
    if (waiting) return new Promise(() => {})
    throw new Error('viewer disconnected')
  } })
  await prepareNativeImageCall(args)({ prompt: 'draw' })
  assert.deepEqual(waits, [true, false])
  waits.length = 0
  await assert.rejects(prepareNativeImageCall({ ...args, reserveOnce: async () => false })({prompt:'draw'}))
  assert.deepEqual(waits, [])
  await assert.rejects(prepareNativeImageCall({ ...args, fetchFn: async () => { throw Error('unavailable') } })({prompt:'draw'}))
  assert.deepEqual(waits, [true, false])
})

test('opaque edit state is discarded and cannot change the single PNG or usage receipt', async t => {
  for (const extra of [{}, { generation_id: 'fixture-id' }]) {
    const { args, events } = fixture(t, { fetchFn: async url => imageResponse(url, undefined,
      { ...extra, encrypted_edit_state: 'opaque-fixture' }) })
    const call = prepareNativeImageCall(args)
    assert.deepEqual(await call({ prompt: 'draw' }), png)
    assert.deepEqual(events, ['reserve', { providerRequestId: 'provider-fixture', responseModel: 'image-model', usage: { total_tokens: 42 } }])
    await assert.rejects(call({ prompt: 'draw' }), { code: 'NATIVE_IMAGE_ALREADY_STARTED' })
  }
})

test('edit state does not authorize other fields, invalid metadata or malformed PNGs', async t => {
  for (const extra of [{ encrypted_edit_state: '' }, { encrypted_edit_state: null }, { encrypted_edit_state: {} },
    { generation_id: 1 }, { url: 'https://elsewhere.invalid/' }, { output_id: 'fake' }, { b64_json: 'bm90LXBuZw==' }]) {
    const { args } = fixture(t, { fetchFn: async url => imageResponse(url, undefined,
      { encrypted_edit_state: 'opaque-fixture', ...extra }) })
    await assert.rejects(prepareNativeImageCall(args)({ prompt: 'draw' }), { code: 'CONTROLLED_IMAGE_RESPONSE_INVALID' })
  }
})

test('slow image POST has one 15 minute budget including the body, with no redirect replay', async t => {
  let count = 0
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', ms => { assert.equal(ms, 900_000); return deadline.signal })
  t.mock.method(https, 'request', (url, options, accept) => {
    assert.equal(options.method, 'POST')
    assert.equal(options.agent, false)
    const req = new PassThrough()
    req.end = body => {
      assert.equal(options.headers['Content-Length'], Buffer.byteLength(body))
      const res = Object.assign(new PassThrough(), { statusCode: ++count === 1 ? 200 : 307,
        headers: { 'content-type': 'application/json', location: 'https://other.invalid/' } })
      accept(res)
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }))
    }
    return req
  })
  const { args } = fixture(t, { fetchFn: postNativeImage })
  assert.deepEqual(await prepareNativeImageCall(args)({ prompt: '图' }), png)
  await assert.rejects(prepareNativeImageCall(args)({ prompt: '图' }), { code: 'CONTROLLED_IMAGE_PROVIDER_REJECTED' })
  assert.equal(count, 2)
})

test('lease cancellation or deadline interrupts an unfinished body without resubmission', async t => {
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  for (const expired of [false, true]) {
    const caller = new AbortController()
    const waits = []
    const { args, events } = fixture(t, { observeBlockingCall: v => waits.push(v), fetchFn: async (url, { signal }) => {
      const body = new ReadableStream({ start(c) {
        signal.addEventListener('abort', () => c.error(signal.reason), { once: true })
        setImmediate(() => (expired ? deadline : caller).abort())
      } })
      return { status: 200, body, url }
    } })
    const call = prepareNativeImageCall(args)
    await assert.rejects(call({ prompt: 'draw', signal: caller.signal }), { code: 'CONTROLLED_IMAGE_OUTCOME_UNKNOWN' })
    await assert.rejects(call({ prompt: 'again' }), { code: 'NATIVE_IMAGE_ALREADY_STARTED' })
    assert.deepEqual(waits, [true, false])
    assert.deepEqual(events, ['reserve'])
  }
})

function mockWire(t, encoding, bytes) {
  let posts = 0
  t.mock.method(https, 'request', (url, options, accept) => {
    assert.equal(options.headers['Accept-Encoding'], 'gzip, identity')
    const req = new PassThrough()
    req.end = () => {
      posts++
      const res = Object.assign(new PassThrough(), { statusCode: 200,
        headers: { 'content-type': 'application/json', 'content-encoding': encoding } })
      accept(res)
      res.write(bytes.subarray(0, 5))
      res.end(bytes.subarray(5))
    }
    return req
  })
  return () => posts
}

test('gzip image response preserves PNG and measures wire and decoded bytes separately', async t => {
  const json = Buffer.from(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }))
  const compressed = gzipSync(json)
  const posts = mockWire(t, 'GZip', compressed)
  let timing
  const { args, events } = fixture(t, { fetchFn: postNativeImage, observeTiming: v => { timing = v } })
  assert.deepEqual(await prepareNativeImageCall(args)({ prompt: 'draw' }), png)
  assert.equal(posts(), 1)
  assert.equal(events.length, 2)
  assert.equal(timing.encoding, 'gzip')
  assert.equal(timing.receivedBytes, compressed.length)
  assert.equal(timing.decodedBytes, json.length)
})

for (const [name, encoding, body] of [
  ['unknown encoding', 'br', () => Buffer.from('{}')],
  ['truncated gzip', 'gzip', () => gzipSync('{}').subarray(0, -2)],
  ['oversized decoded JSON', 'gzip', () => gzipSync(Buffer.alloc(24 * 1024 * 1024 + 1, 32))]
]) test(`${name} never retries a reserved image POST`, async t => {
  const posts = mockWire(t, encoding, body())
  const { args, events } = fixture(t, { fetchFn: postNativeImage })
  const call = prepareNativeImageCall(args)
  await assert.rejects(call({ prompt: 'draw' }), { code: 'CONTROLLED_IMAGE_OUTCOME_UNKNOWN' })
  await assert.rejects(call({ prompt: 'draw' }), { code: 'NATIVE_IMAGE_ALREADY_STARTED' })
  assert.equal(posts(), 1)
  assert.deepEqual(events, ['reserve'])
})
