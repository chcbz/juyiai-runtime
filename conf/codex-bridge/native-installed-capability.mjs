import { NATIVE_CAPABILITY_POLICY, parseSkillCommand, skillDigest } from './skill-executor.mjs'
import { persistFixedOutput } from './fixed-output.mjs'
// Composition boundary for installed host capabilities. Selection is based on the
// immutable installed package and operator grant, never on its marketplace name.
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
// persisted result can resume; adapters reserve their effect before network I/O.
export async function runDirectCapability(request, context) {
  const { command, entries, store, inputs, checkActive, signal, mayStartTurn } = request
  checkActive()
  try {
    if (!mayStartTurn || command.toolPolicyRef !== NATIVE_CAPABILITY_POLICY || entries.length !== 1
        || inputs.length !== command.inputRefs.length || inputs.some((item, i) => item.inputRef !== command.inputRefs[i])
        || skillDigest(parseSkillCommand(command)) !== store.commandDigest
        || store.read('result') || store.read('native-thread') || store.read('program-start')) throw new Error('Invalid direct order')
    const adapter = installedCapability(entries[0].descriptor, context.settings)
    if (!adapter?.direct) throw new Error('Missing direct adapter')
    const bytes = await adapter.direct(request, context)
    return await persistFixedOutput(request, bytes, 'capability-output')
  } catch (error) {
    checkActive()
    const code = signal?.aborted ? 'SKILL_LEASE_UNCERTAIN' : 'NATIVE_EXECUTION_TURN_FAILED'
    throw Object.assign(new Error(code, { cause: error }), { code })
  }
}
