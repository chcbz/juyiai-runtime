// Content is authored by the agent; this helper only checks and writes UTF-8 text.
import { writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

export function checkedText({ title, body }, minBodyHan, maxBodyHan) {
  if (typeof title !== 'string' || !title.trim() || /[\r\n\0]/u.test(title)) throw new Error('A nonempty single-line title is required')
  if (typeof body !== 'string' || !body.trim() || body.includes('\0')) throw new Error('A nonempty body is required')
  if (!Number.isSafeInteger(minBodyHan) || !Number.isSafeInteger(maxBodyHan) || minBodyHan < 0 || maxBodyHan < minBodyHan) throw new Error('Invalid body Han-count range')
  const bodyHan = (body.match(/\p{Script=Han}/gu) || []).length
  if (bodyHan < minBodyHan || bodyHan > maxBodyHan) throw new Error(`Body has ${bodyHan} Han characters; required ${minBodyHan}..${maxBodyHan}. Revise the content; do not pad or truncate it.`)
  return { text: `${title}\n\n${body}\n`, bodyHan }
}

export async function writeCheckedText(destination, document, minBodyHan, maxBodyHan) {
  const result = checkedText(document, minBodyHan, maxBodyHan)
  // Exclusive creation also refuses an existing symlink; no previous result is overwritten.
  await writeFile(destination, result.text, { encoding: 'utf8', flag: 'wx' })
  return { path: destination, bodyHan: result.bodyHan, utf8Bytes: Buffer.byteLength(result.text) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [destination, minimum, maximum, ...extra] = process.argv.slice(2)
  if (!destination || !/^\d+$/u.test(minimum || '') || !/^\d+$/u.test(maximum || '') || extra.length) throw new Error('Usage: checked-text.mjs output.txt minBodyHan maxBodyHan < authored-document.json')
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  console.log(JSON.stringify(await writeCheckedText(destination, JSON.parse(input), Number(minimum), Number(maximum))))
}
