// A subject-local grant selects the endpoint. Neither the tool nor its package may supply a path.
import { request as http } from 'node:http'
import { local, socketIdentity } from './native-message.mjs'
import { skillDigest, skillSha } from './skill-executor.mjs'
import { fixedOutputId } from './fixed-output.mjs'

const requireJob = ok => { if (!ok) throw new Error('Unconfirmed host job') }
function outputStream(socketPath, body, signal, length) {
  return new Promise((resolve, reject) => {
    const bytes = Buffer.from(JSON.stringify(body))
    const req = http({socketPath, method:'POST', path:'/v1/jobs/output', signal, agent:false,
      headers:{'Content-Type':'application/json','Content-Length':bytes.length,Connection:'close'}}, res => {
      if (res.statusCode === 200 && res.headers['content-length'] === length &&
          res.headers['content-type'] === 'application/octet-stream') return resolve(res)
      res.destroy(); reject(new Error('Invalid job output'))
    })
    req.on('error',reject); req.end(bytes)
  })
}

// Transport only. Selectors and request IDs come from trusted adapters, never the model.
export async function exchangeJob(socket, job, submit, signal=AbortSignal.timeout(8000)) {
  const result=await local(socket,submit?'jobs/submit':'jobs/lookup',job,signal)
  requireJob(result?.providerRequestId===job.providerRequestId && ['PENDING','FAILED','SUCCEEDED'].includes(result.status))
  return result
}

export const hostJobAdapter = {
  async asyncDirect(request, context) {
    const { command, entries, store, signal, checkActive } = request
    const descriptor = entries[0].descriptor, { operation, text } = command.parameters
    const grant = context.jobGrant
    requireJob(grant && grant.operation === operation && !command.inputRefs.length &&
      grant.installationId === descriptor.skillInstallationId && grant.installationId === command.skills[0].executionBinding.skillInstallationId &&
      grant.packageSha256 === descriptor.packageSha256 && grant.packageSha256 === command.skills[0].skill.packageSha256 &&
      (!descriptor.nativeCapability || descriptor.nativeCapability === operation) &&
      grant.mime === command.outputs.mimeTypes[0] && skillSha(grant.destinationSha256) &&
      Number.isSafeInteger(grant.maxBytes) && grant.maxBytes > 0 && Number.isSafeInteger(grant.until) && grant.until > Date.now())
    const socket = grant.socket
    requireJob(typeof socket === 'string' && socket.startsWith('/') && socket.length <= 104)
    const inode = socketIdentity(socket)
    const bindingSha256 = skillDigest({scope:store.scopeDigest, grant})
    const providerRequestId = skillDigest({bindingSha256, command:store.commandDigest})
    const job = {providerRequestId, operation, destinationSha256:grant.destinationSha256}
    const guard = () => {
      checkActive()
      requireJob(Date.now() < grant.until && socketIdentity(socket) === inode)
    }
    const call = async submit => {
      guard()
      const result = await exchangeJob(socket, submit ? {...job,text} : job, submit,
        AbortSignal.any([signal,AbortSignal.timeout(8000)]))
      guard()
      if (result.status === 'FAILED') return {status:'FAILED',providerRequestId}
      if (result.status === 'PENDING') return {status:'PENDING',providerRequestId,resumeAfterSeconds:result.resumeAfterSeconds}
      requireJob(result.status === 'SUCCEEDED' && skillSha(result.sha256) && result.mime === grant.mime &&
        typeof result.byteLength === 'string' && /^[1-9][0-9]{0,15}$/.test(result.byteLength))
      if (Number(result.byteLength) > grant.maxBytes) return {status:'FAILED',providerRequestId}
      const artifact = { outputId:fixedOutputId(command,'capability-output'), sha256:result.sha256, byteLength:result.byteLength }
      await store.materializeOutput(artifact, () => outputStream(socket, job, AbortSignal.any([signal,AbortSignal.timeout(120000)]), artifact.byteLength),guard)
      guard()
      return {status:'SUCCEEDED',providerRequestId,artifact}
    }
    const lookup = id => { requireJob(id === providerRequestId); return call(false) }
    return {bindingSha256, lookup, submit:async () => {
      // Lost local ACK: we already know the key. Only a read can settle it.
      try { return await call(true) } catch { return lookup(providerRequestId) }
    }}
  }
}
