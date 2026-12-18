import { skillDigest, skillHash } from './skill-executor.mjs'
import { validateNativeOutputSnapshot } from './native-output-format.mjs'

export const fixedOutputId = (command, callId) => `output_${skillDigest({ threadId: command.commandId, turnId: command.messageId, callId })}`

// One immutable file, no synthetic model turn, selection or transcript.
export async function persistFixedOutput({ command, store, inputs, checkActive }, bytes, callId, stored = null) {
  checkActive()
  const mime = command.outputs.mimeTypes[0]
  const extension = { 'application/pdf': 'pdf', 'image/png': 'png', 'text/plain': 'txt', 'text/markdown': 'md', 'application/json': 'json',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document':'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation':'pptx' }[mime] || 'bin'
  const name = `result.${extension}`
  const outputId = fixedOutputId(command, callId)
  if (stored && (stored.outputId !== outputId || bytes != null)) throw new Error('Invalid stored output')
  const { sha256, byteLength } = stored || {sha256:skillHash(bytes),byteLength:String(bytes.length)}
  const artifact = { outputId, displayName: name, contentMimeType: mime, sha256, byteLength }
  if (!stored) store.writeBlob(outputId, bytes)
  const blob = store.verifyBlob(outputId, artifact)
  if (await validateNativeOutputSnapshot(blob.path, mime) !== mime) throw new Error('Invalid fixed output')
  checkActive()
  return store.persistNativeResult({ data: null, artifacts: [artifact], effectDependencies: [],
    inputReceipts: inputs.map(({ inputRef, sha256 }) => ({ inputRef, sha256, carrier: 'local-file', delivery: 'DELIVERED' })) })
}
