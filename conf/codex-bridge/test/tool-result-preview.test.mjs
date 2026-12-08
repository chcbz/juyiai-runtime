import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {attachStagedPreview, toolResultContent} from '../tool-result-preview.mjs'
const png=readFileSync(new URL('./fixtures/native-edit-input.png',import.meta.url))
test('preview admission rejects unsupported MIME and oversized dimensions, never reads a path from a result',async()=>{
  const bad=Buffer.from(png); bad.writeUInt32BE(0xffffffff,16)
  for (const [mime,bytes] of [['image/png',bad],['image/jpeg',png],['image/png',Buffer.from('not PNG')]]) {
    const r={contentMimeType:mime,path:'/etc/passwd',imageUrl:'https://untrusted.invalid',contentItems:[{type:'inputImage'}]}
    assert.equal(await attachStagedPreview(r,bytes),r);assert.deepEqual(toolResultContent(r),[{type:'inputText',text:JSON.stringify(r)}])
  }
})
