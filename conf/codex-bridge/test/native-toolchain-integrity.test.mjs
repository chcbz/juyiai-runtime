import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, linkSync, unlinkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { measureMinimalNativeExecutionToolchain, validateNativeExecutionToolchain, validateNativeExecutionToolchainAsync } from '../native-execution-profile.mjs'

const fixture = t => {
  const root = mkdtempSync(resolve(tmpdir(), 'native-tool-integrity-')); chmodSync(root, 0o700)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const directory = resolve(root, 'tools'); mkdirSync(directory, { mode: 0o755 })
  const path = resolve(directory, 'sample'); writeFileSync(path, 'good', { mode: 0o600 })
  const base = measureMinimalNativeExecutionToolchain()
  return { path, directory, toolchain: { shell: base.shell, files: [...base.files, { sourcePath: path, sandboxPath: '/usr/lib/cyf-sample', sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }] } }
}

test('worker-verified immutable manifest reuses hashes only with exact metadata', async t => {
  const f = fixture(t)
  let ticks = 0
  const timer = setInterval(() => { ticks++ }, 1)
  let verified
  try { verified = await validateNativeExecutionToolchainAsync(f.toolchain) } finally { clearInterval(timer) }
  assert.ok(ticks > 0, 'initial SHA verification must yield to the main event loop')
  assert.ok(Object.isFrozen(verified) && Object.isFrozen(verified.files) && verified.files.every(Object.isFrozen))
  assert.equal(validateNativeExecutionToolchain(verified), verified)
  const serialized = JSON.parse(JSON.stringify(verified))
  assert.notEqual(validateNativeExecutionToolchain(serialized), serialized, 'caller data cannot mint cached integrity evidence')
  const before = statSync(f.path)
  writeFileSync(f.path, 'evil'); utimesSync(f.path, before.atime, before.mtime)
  assert.throws(() => validateNativeExecutionToolchain(verified), /TOOLCHAIN_DRIFT/)
  await assert.rejects(validateNativeExecutionToolchainAsync(verified), /TOOLCHAIN_DRIFT/)
})

test('ancestor permission changes invalidate reused integrity; same-byte replacement is rehashed', async t => {
  const f = fixture(t), verified = await validateNativeExecutionToolchainAsync(f.toolchain)
  chmodSync(f.directory, 0o775)
  assert.throws(() => validateNativeExecutionToolchain(verified), /TOOLCHAIN_UNSAFE/)
  chmodSync(f.directory, 0o755)
  writeFileSync(f.path, 'good')
  assert.notEqual(validateNativeExecutionToolchain(verified), verified)
})

// state rows: path,dev,ino,size,mtimeNs,ctimeNs,mode,uid,gid.
test('full verification renews the original frozen handle after external hard-link retirement only', async t => {
  const f = fixture(t), outside = mkdtempSync(resolve(tmpdir(), 'native-link-owner-'))
  t.after(() => rmSync(outside, {recursive:true,force:true}))
  const alias = resolve(outside, 'alias'); linkSync(f.path, alias)
  const original = await validateNativeExecutionToolchainAsync(f.toolchain)
  unlinkSync(alias)
  assert.notEqual(validateNativeExecutionToolchain(original), original, 'the changed ctime is not a cache hit')
  assert.equal(validateNativeExecutionToolchain(original), original, 'only a completed byte and safety recheck refreshes the original')
  chmodSync(f.path, 0o640)
  assert.notEqual(validateNativeExecutionToolchain(original), original)
  assert.notEqual(validateNativeExecutionToolchain(original), original, 'mode drift cannot refresh the old handle')
  writeFileSync(f.path, 'evil');assert.throws(()=>validateNativeExecutionToolchain(original),/TOOLCHAIN_DRIFT/)
})

test('programs share a worker on link drift; heartbeat renews only checked bytes', async t => {
  const { prepareProgramToolchain, probeNativeToolchain } = await import('../native-execution-profile.mjs')
  const f = fixture(t)
  // Use a link outside the verification boundary to change only file ctime.
  const bound = await validateNativeExecutionToolchainAsync(f.toolchain)
  const outside = mkdtempSync(resolve(tmpdir(), 'native-extra-'))
  t.after(() => rmSync(outside, {recursive:true,force:true}))
  const extra = resolve(outside, 'extra')
  linkSync(f.path, extra)
  const active = prepareProgramToolchain(bound)
  assert.ok(active instanceof Promise)
  assert.equal(prepareProgramToolchain(bound), active)
  await active
  assert.equal(prepareProgramToolchain(bound), bound)
  unlinkSync(extra)
  await probeNativeToolchain(bound)
  assert.equal(prepareProgramToolchain(bound), bound)
  writeFileSync(f.path, 'evil')
  await assert.rejects(probeNativeToolchain(bound), /TOOLCHAIN_DRIFT/)
  await assert.rejects(prepareProgramToolchain(bound), /TOOLCHAIN_DRIFT/)
})
