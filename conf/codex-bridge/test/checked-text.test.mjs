import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, symlink, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { checkedText, writeCheckedText } from '../../skills/document-workbench/scripts/checked-text.mjs'

const helper = fileURLToPath(new URL('../../skills/document-workbench/scripts/checked-text.mjs', import.meta.url))
test('counts actual body Han, not title, punctuation or Latin; preserves authored text', () => {
  const input = { title: '中文标题', body: '一、整理书架。\n二、记录ABC 123！' }
  const result = checkedText(input, 8, 8)
  assert.equal(result.bodyHan, 8)
  assert.equal(result.text, `${input.title}\n\n${input.body}\n`)
  assert.equal(checkedText({ title: '题', body: '𠀀' }, 1, 1).bodyHan, 1)
})
test('out-of-range fails with measured count; does not pad, truncate or write', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'checked-text-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'guide.txt')
  await assert.rejects(writeCheckedText(path, { title: '题', body: '短文' }, 3, 5), /Body has 2/)
  await assert.rejects(access(path))
  assert.throws(() => checkedText({ title: '题', body: '超过上限' }, 1, 3), /Body has 4/)
})
test('rejects invalid range, missing content, multiline title and NUL', () => {
  for (const [min, max] of [[-1, 2], [3, 2], [0.5, 4], [0, Infinity], [0, 2**54]]) assert.throws(() => checkedText({ title: '题', body: '正文' }, min, max))
  for (const doc of [{ title: '题\n文', body: '正文' }, { title: '', body: '正文' }, { title: '题', body: '' }, { title: '题', body: '文\0' }, { title: '题', body: 1 }]) assert.throws(() => checkedText(doc, 0, 10))
})
test('writes UTF-8 once; refuses files and symlinks without changing their contents', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'checked-text-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'guide.txt'), input = { title: '标题', body: '正文' }
  const result = await writeCheckedText(path, input, 2, 2)
  assert.equal(result.bodyHan, 2); assert.equal(result.utf8Bytes, Buffer.byteLength('标题\n\n正文\n'))
  await assert.rejects(writeCheckedText(path, input, 2, 2), { code: 'EEXIST' })
  const link = join(dir, 'link.txt'); await symlink(path, link)
  await assert.rejects(writeCheckedText(link, { title: '新', body: '内容' }, 2, 2), { code: 'EEXIST' })
  assert.equal(await readFile(path, 'utf8'), '标题\n\n正文\n')
})
test('CLI consumes an authored JSON document and reports actual body count', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'checked-text-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'guide.txt'), document = { title: '测试', body: '实用正文' }
  const result = JSON.parse(execFileSync(process.execPath, [helper, path, '4', '4'], { input: JSON.stringify(document), encoding: 'utf8' }))
  assert.equal(result.bodyHan, 4); assert.equal(result.path, path)
  assert.equal(await readFile(path, 'utf8'), '测试\n\n实用正文\n')
})
