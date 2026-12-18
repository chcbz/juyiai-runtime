/** Opt-in substitution of one verified ordinary platform image package. A package
 * name, a prompt, or a locally installed script alone never opens host egress. */
import { skillDigest, skillSha, NATIVE_CAPABILITY_POLICY, NATIVE_SKILL_SCRIPT_POLICY } from './skill-executor.mjs'
import { assertFileAuthConfig } from './model-auth.mjs'
import { nativeImagesEndpoint } from './native-image-transport.mjs'
import { prepareNativeImageInvocation, persistTimedImage } from './native-image-invocation.mjs'

const fail = (code, recoverableToolError = false) => { throw Object.assign(new Error(code), { code, recoverableToolError }) }
const label = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value)
const operations = [['generate', 'generatePackageSha256'], ['edit', 'editPackageSha256']]
const fields = ['model', 'generatePackageSha256', 'editPackageSha256', 'channel', 'tier', 'priceVersion', 'mountPinnedSkill']
export function validateNativeImageSettings(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))
      || (value.mountPinnedSkill !== undefined && typeof value.mountPinnedSkill !== 'boolean')
      || (value.generatePackageSha256 !== undefined && value.generatePackageSha256 === value.editPackageSha256)
      || !label(value.model) || ![value.generatePackageSha256, value.editPackageSha256].some(skillSha)
      || [value.generatePackageSha256, value.editPackageSha256].some(pin => pin !== undefined && !skillSha(pin))
      || [value.channel, value.tier, value.priceVersion].some(item => item !== undefined && !label(item))) fail('NATIVE_IMAGE_CONFIG_INVALID')
  return Object.freeze({ ...value })
}

// The verified archive includes SKILL.md (install checks its name against the command).
// Its approved digest, never a name or a self-declaration, authorizes host egress.
export const pinnedImageOperation = (descriptor, settings) => {
  if (!settings || !skillSha(descriptor?.packageSha256)) return null
  const matches = operations.filter(([, pin]) => settings[pin] === descriptor.packageSha256)
  if (matches.length !== 1) return null
  const [operation] = matches[0]
  return !descriptor.nativeCapability || descriptor.nativeCapability === `images.${operation}` ? operation : null
}

// The isolated parent does not inherit the subject home. Only promote an explicit
// setting read back from this same model/provider if launch will pass it to turn/start.
// Absence is not an engine default and never proves a dispatch group.
export function imageParentEffortFallback(profile, provider, readback) {
  const model = profile?.chatModel || profile?.codexModel, config = readback?.config
  if (profile?.chatReasoningEffort || !model || !provider || config?.model !== model
      || !['none','minimal','low','medium','high','xhigh'].includes(config.model_reasoning_effort)) return null
  try { assertFileAuthConfig(readback, provider) } catch { return null }
  return config.model_reasoning_effort
}
export function selectNativeImageTool({ command, entries, store, settings, chatProvider, parentProfile, configReadback }) {
  const previous = store.read('native-image-binding')
  const matches = entries.filter(({descriptor}) => pinnedImageOperation(descriptor,settings))
  if (!matches.length) {
    if (previous) fail('SKILL_RESULT_UNKNOWN') // never recover with the replaced script
    return null
  }
  // A rollout cannot reinterpret a turn already started using the script catalog.
  if (!previous && store.read('native-thread')) return null
  if (matches.length !== 1 || entries.length !== 1 || command.skills.length !== 1
      || ![NATIVE_SKILL_SCRIPT_POLICY, NATIVE_CAPABILITY_POLICY].includes(command.toolPolicyRef) || command.privateTools != null
      || !['TASK', 'PRIVATE'].includes(command.scope.kind) || !command.outputs.mimeTypes.includes('image/png')) fail('NATIVE_IMAGE_AUTHORIZATION_INVALID')
  const { descriptor } = matches[0], { skill, executionBinding } = command.skills[0]
  if (skill.key !== descriptor.skillKey || skill.packageSha256 !== descriptor.packageSha256
      || skill.version !== descriptor.skillVersion || executionBinding.skillInstallationId !== descriptor.skillInstallationId
      || executionBinding.executionId !== command.executionId || executionBinding.scopeSha256 !== skillDigest(command.scope)
      || !chatProvider?.id || typeof chatProvider.baseUrl !== 'string' || chatProvider.wireApi !== 'responses') fail('NATIVE_IMAGE_AUTHORIZATION_INVALID')
  const operation = pinnedImageOperation(descriptor, settings)
  // Recovery consumes the original decision, including an older no-override binding;
  // a restarted chat adapter must not change a turn already bound for execution.
  const fallback = previous ? previous.parentEffort : command.scope.kind === 'TASK'
    ? imageParentEffortFallback(parentProfile,chatProvider,configReadback) : null
  const binding = { ...(fallback ? {parentEffort:fallback} : {}), operation, installationId: descriptor.skillInstallationId, packageSha256: descriptor.packageSha256,
    settingsSha256: skillDigest(settings), providerSha256: skillDigest(chatProvider) }
  if (previous && skillDigest(binding) !== skillDigest(previous)) fail('SKILL_RESULT_UNKNOWN')
  if (!previous) store.write('native-image-binding', binding)
  return operation
}

// A route commitment identifies comparable measured work, not a rate, permission, or proof of complete usage.
// No prompt, input, credential, execution ID, installation ID or historical tariff in this digest.
export function nativeImageRouteDigest(operation, settings, provider) {
  const spec = operations.find(([op]) => op === operation)
  if (!spec || !settings || !skillSha(settings[spec[1]]) || ![settings.model, settings.channel, settings.tier, settings.priceVersion].every(label)
      || !provider?.id || provider.wireApi !== 'responses') return null
  let base; try { base = new URL(provider.baseUrl) } catch { return null }
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || !/^\/v1\/?$/.test(base.pathname)) return null
  return skillDigest(['NATIVE_PROVIDER_ROUTE_V1','openai-images-v1',operation,settings[spec[1]],settings.mountPinnedSkill === true,
    provider.id,base.origin + '/v1',settings.model,settings.channel,settings.tier,'openai-images-modalities-v1'])
}

export function nativeImageToolDefinition(operation) {
  if (!['generate','edit'].includes(operation)) fail('NATIVE_IMAGE_CONFIG_INVALID')
  const edit = operation === 'edit'
  return { type: 'function', name: edit ? 'native_image_edit' : 'native_image_generate',
    description: `${edit ? 'Edit approved image inputRefs' : 'Generate one image'} through the Agent image model. This host tool itself implements the authorized generation or edit; do not search for an equivalent executable. This may be a paid operation. Call only for the authorized user request, at most once. The response includes a read-only file path and an already staged artifactRef. When the attached preview suffices, inspect it directly without reopening the path. Use the original for finer details or if no preview is attached. Select the reference only if the original meets the request; otherwise use the tools and authorized skills available for the task.`,
    inputSchema: { type: 'object', properties: { prompt: { type: 'string' },
      ...(!edit ? { quality: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Optional provider rendering quality. Set only when the user or published tool explicitly specifies a quality level; otherwise omit.' } } : {}),
      ...(edit ? { inputRefs: { type: 'array', minItems: 1, maxItems: 4, uniqueItems: true, items: { type: 'string' } } } : {}) },
    required: ['prompt', ...(edit ? ['inputRefs'] : [])], additionalProperties: false } }
}

export function nativeImageToolPolicy({ operation, settings, chatProvider, configReadback, subjectHome, store, checkActive, signal, session, fetchFn, reconcileOnly }) {
  if (!reconcileOnly) {
    try { nativeImagesEndpoint(operation, chatProvider, configReadback()) } catch { fail('NATIVE_IMAGE_CONFIG_INVALID') }
  }
  const edit = operation === 'edit', tool = nativeImageToolDefinition(operation)
  return { tool, async call(ctx) {
    session.requireBoundTurn(ctx)
    if (store.read('result') || store.read('native-terminal') || store.read('native-selection')) fail('NATIVE_RESULT_ALREADY_FROZEN')
    const args = ctx.arguments
    const keys = args && Object.keys(args).sort().join(',')
    if (!(edit ? keys === 'inputRefs,prompt' : keys === 'prompt' || (keys === 'prompt,quality' && ['low','medium','high'].includes(args.quality)))) fail('NATIVE_TOOL_ARGUMENTS_INVALID', true)
    const active = () => {
      checkActive()
      if (store.read('native-selection') || store.read('native-terminal')) fail('NATIVE_RESULT_ALREADY_FROZEN')
    }
    try {
      const invoke = prepareNativeImageInvocation({ operation, model: settings.model, pricing: settings, childRouteSha256: nativeImageRouteDigest(operation, settings, chatProvider), subjectHome,
        chatProvider, configReadback: configReadback(), fetchFn, inputRefs: args.inputRefs, checkActive: active, store })
      const bytes = await invoke({ prompt: args.prompt, quality: args.quality, signal })
      return await persistTimedImage(store, () => session.stageHostImage(ctx, bytes))
    } catch (error) {
      if (['NATIVE_IMAGE_INPUT_INVALID', 'SKILL_INPUT_SNAPSHOT_INVALID', 'NATIVE_IMAGE_PROMPT_INVALID', 'NATIVE_IMAGE_ALREADY_STARTED'].includes(error.code)) fail(error.code, true)
      if (error.code?.startsWith('MODEL_AUTH_')) fail('NATIVE_IMAGE_CONFIG_INVALID')
      if (error.code === 'CONTROLLED_IMAGE_PROVIDER_REJECTED' || error.code === 'CONTROLLED_IMAGE_RESPONSE_INVALID') {
        store.write('native-image-failure', { code: error.code })
        fail('NATIVE_EXECUTION_TURN_FAILED')
      }
      throw error
    }
  } }
}
