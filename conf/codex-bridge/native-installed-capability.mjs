import { NATIVE_CAPABILITY_POLICY, parseSkillCommand, skillDigest } from './skill-executor.mjs'
import { EffectSuspended } from './skill-execution-store.mjs'
import { persistFixedOutput } from './fixed-output.mjs'
// Composition boundary for installed host capabilities. Selection is based on the
// immutable installed package and operator grant, never on its marketplace name.
import { hostJobAdapter } from './native-host-job.mjs'
import { persistTimedImage } from './native-image-invocation.mjs'
import { imageAdapter } from './native-image-adapter.mjs'
const adapters = [imageAdapter]
export const installedCapability = (descriptor, settings) => adapters.find(a => a.matches(descriptor, settings))
export function bindInstalledCapability(request, context) {
  const matches = adapters.filter(a => request.entries.some(({descriptor}) => a.matches(descriptor,context.settings)) || a.hasBinding(request.store))
  if (matches.length > 1 || request.entries.some(({descriptor}) => descriptor.nativeCapability && !installedCapability(descriptor,context.settings))) {
    throw Object.assign(new Error('NATIVE_CAPABILITY_NOT_AUTHORIZED'), {code:'NATIVE_CAPABILITY_NOT_AUTHORIZED'})
  }
  return matches[0]?.bind(request, context) ?? null
}

// Direct calls share the bounded non-program lane, never the CPU pool. Only a
// trusted installed adapter may opt into recoverable operations; never select callbacks from tool input.
export async function runDirectCapability(request, context) {
  const { command, entries, store, inputs, checkActive, signal, mayStartTurn } = request
  checkActive()
  let asynchronous = false
  try {
    if (command.toolPolicyRef !== NATIVE_CAPABILITY_POLICY || entries.length !== 1
        || inputs.length !== command.inputRefs.length || inputs.some((item, i) => item.inputRef !== command.inputRefs[i])
        || skillDigest(parseSkillCommand(command)) !== store.commandDigest
        || store.read('result') || store.read('native-thread') || store.read('program-start')) throw new Error('Invalid direct order')
    const pinned = installedCapability(entries[0].descriptor, context.settings)
    if (pinned && context.jobGrant) throw new Error('Ambiguous direct grant')
    const adapter = context.jobGrant ? hostJobAdapter : pinned
    if (adapter?.asyncDirect) {
      asynchronous = true
      // prepare() is local authorization only. Provider writes are reachable exclusively
      // through submit after effect START. An unsettled resume can only query the same job.
      const { submit, lookup, bindingSha256 } = await adapter.asyncDirect(request, context)
      if (typeof submit !== 'function' || typeof lookup !== 'function' || typeof bindingSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(bindingSha256)) throw new Error('Missing binding')
      const outcome = await request.effects.invokeAsync('direct', { commandSha256: store.commandDigest, bindingSha256 }, {
        submit: async () => {
          if (!mayStartTurn) throw new Error('Not authorized to start')
          return submit()
        }, lookup
      })
      if (outcome.status !== 'SUCCEEDED' || (!Buffer.isBuffer(outcome.bytes) && !outcome.artifact)) throw new Error('No authorized result')
      return await persistFixedOutput(request, outcome.bytes, 'capability-output', outcome.artifact)
    }
    if (!mayStartTurn || !adapter?.direct) throw new Error('Missing direct adapter')
    const bytes = await adapter.direct(request, context)
    const persist = () => persistFixedOutput(request, bytes, 'capability-output')
    return adapter === imageAdapter ? await persistTimedImage(store, persist) : await persist()
  } catch (error) {
    checkActive()
    if (asynchronous && (error instanceof EffectSuspended || /^SKILL_(?:RESULT_UNKNOWN|TRANSPORT_UNKNOWN|SESSION_CHANGED|LEASE_UNCERTAIN|API_RESPONSE_UNCONFIRMED|EFFECT_|STORE_)/.test(error?.code))) throw error
    const code = signal?.aborted ? 'SKILL_LEASE_UNCERTAIN' : 'NATIVE_EXECUTION_TURN_FAILED'
    throw Object.assign(new Error(code, { cause: error }), { code })
  }
}
