// Out-of-band host presentation. JSON, skill arguments and sandbox paths cannot opt into a read.
import { Worker, parentPort, workerData } from 'node:worker_threads'

// One optional conversion per bridge at a time. No queue of original images and no
// expensive decode/resize on the event loop that also serves other Agents.
let busy = false
const limit = 192*1024
async function makePreview(bytes) {
  if (busy) return null
  busy = true
  let worker, timer
  try {
    worker = new Worker(new URL(import.meta.url), {execArgv: [], workerData: {preview: bytes}})
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => resolve(null), 3000)
      worker.once('message', data => resolve(data && Buffer.from(data)))
      worker.once('exit', () => resolve(null)); worker.once('error', reject)
    })
  } finally {
    clearTimeout(timer)
    try { await worker?.terminate() } finally { busy = false }
  }
}
if (parentPort && workerData?.preview instanceof Uint8Array) {
  const { stagedImagePreview } = await import('./image-input.mjs')
  const preview = stagedImagePreview(Buffer.from(workerData.preview.buffer,workerData.preview.byteOffset,workerData.preview.byteLength))
  parentPort.postMessage(preview?.length <= limit ? preview : null)
}
const previews = new WeakMap()
export async function attachStagedPreview(receipt, bytes) {
  if (receipt.contentMimeType !== 'image/png' || !Buffer.isBuffer(bytes) || bytes.length < 33 || bytes.length > 16*1024*1024 ||
      bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a' || bytes.toString('ascii',12,16) !== 'IHDR') return receipt
  const w=bytes.readUInt32BE(16), h=bytes.readUInt32BE(20)
  if (!w || !h || w*h > 8*1024*1024) return receipt
  try {
    const preview = await makePreview(bytes)
    if (preview && preview.length <= limit) previews.set(receipt, 'data:image/webp;base64,' + preview.toString('base64'))
  } catch { /* Optional derivative only: the verified original stays available. */ }
  return receipt
}
export function toolResultContent(result) {
  const content = [{type:'inputText', text:JSON.stringify(result)}]
  const imageUrl = previews.get(result)
  if (imageUrl) content.push({type:'inputImage',imageUrl})
  return content
}
