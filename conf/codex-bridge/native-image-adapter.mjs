import { prepareNativeImageInvocation } from './native-image-invocation.mjs'
import { imageParentEffortFallback, selectNativeImageTool, nativeImageToolPolicy, nativeImageRouteDigest, nativeImageToolDefinition, pinnedImageOperation } from './native-image-tool.mjs'
import { nativeImagesEndpoint } from './native-image-transport.mjs'
import { measuredCostRouteReference } from './metered-cost-route.mjs'
import { skillPackageTreeDigest } from './skill-manifest.mjs'
import { nativeArtifactOutputTools } from './native-artifact-session.mjs'
import { skillDigest, NATIVE_SKILL_SCRIPT_POLICY } from './skill-executor.mjs'
const fail = code => { throw Object.assign(new Error(code), {code}) }
// Read the same selected package, mounted tools, gateway readback and model route as launch.
// This function owns no store, network transport, adapter factory or execution authority.
const imageCostResources = (operation, settings, provider) => [measuredCostRouteReference({
  kind:'NATIVE_PROVIDER_CALL', component:operation, providerId:provider.id, baseUrl:provider.baseUrl,
  modelOrTool:settings.model, normalizationBasis:'openai-images-modalities-v1'})]
function prepare({profileRuntime, outputs, entry, settings, provider, config, pricingDescriptor, instructionsSha256, selectedPackages, dispatch}) {
  if (dispatch && !outputs?.mimeTypes?.includes('image/png')) return null
  const operation = pinnedImageOperation(entry.descriptor, settings)
  const childRouteSha256 = nativeImageRouteDigest(operation,settings,provider)
  if (!childRouteSha256) return null
  nativeImagesEndpoint(operation,provider,config)
  if (!settings.mountPinnedSkill && skillPackageTreeDigest(entry.descriptor.packageRoot) !== entry.descriptor.packageTreeDigest) return null
  const tools = out => [...nativeArtifactOutputTools(out),nativeImageToolDefinition(operation)]
  return profileRuntime.prospectiveNativeGroup({preparedLocalBudget:true,imageParentEffort:imageParentEffortFallback(profileRuntime.profile,provider,config),
    ...(pricingDescriptor ? {costResources:imageCostResources(operation,settings,provider)} : {}), skills:settings.mountPinnedSkill ? selectedPackages([entry]) : [],
    skillConfiguration:[],networkAccess:false,localArtifactOnly:false,childRouteSha256,tools:tools(outputs),profileTools:tools({dataSchema:null}),
    toolPolicyRef:NATIVE_SKILL_SCRIPT_POLICY,instructionsSha256})
}
export function imageCapability(nativeImage) {
  return {admission: () => ({costResources:imageCostResources(nativeImage.operation,nativeImage.settings,nativeImage.chatProvider),
    childRouteSha256:nativeImageRouteDigest(nativeImage.operation,nativeImage.settings,nativeImage.chatProvider)}),
    open({entries,store,skillConfiguration,domainSocket,checkActive,signal,session}) {
      const imageBinding = store.read('native-image-binding')
      const pinned = entries[0]?.descriptor
      if (skillConfiguration.length || domainSocket || imageBinding?.operation !== nativeImage.operation
          || imageBinding.settingsSha256 !== skillDigest(nativeImage.settings)
          || (nativeImage.settings.mountPinnedSkill
            ? entries.length !== 1 || pinned.packageSha256 !== imageBinding.packageSha256 || pinned.skillInstallationId !== imageBinding.installationId
            : entries.length !== 0)) fail('NATIVE_IMAGE_AUTHORIZATION_INVALID')
      return nativeImageToolPolicy({...nativeImage, store, checkActive, signal, session, reconcileOnly:Boolean(store.read('native-start-attempt'))})
    }}
}
export const imageAdapter = {
  matches:pinnedImageOperation, prepare, hasBinding:store => Boolean(store.read('native-image-binding')),
  async direct(request, context) {
    const { settings, chatProvider, subjectHome, fetchFn } = context
    const { command, entries, store, checkActive, signal } = request
    const operation = pinnedImageOperation(entries[0].descriptor, settings)
    if (!['generate', 'edit'].includes(operation) || (operation === 'edit') !== (command.parameters.input === 'file')
        || command.parameters.operation !== `images.${operation}` || store.read('native-image-start'))
      fail('NATIVE_IMAGE_AUTHORIZATION_INVALID')
    const configReadback = await context.configReadback()
    if (selectNativeImageTool({ command, entries, store, settings, chatProvider, configReadback }) !== operation)
      fail('NATIVE_IMAGE_AUTHORIZATION_INVALID')
    const invoke = prepareNativeImageInvocation({ operation, inputRefs: command.inputRefs, model: settings.model, pricing: settings, store, checkActive,
      childRouteSha256: nativeImageRouteDigest(operation, settings, chatProvider), subjectHome, chatProvider, configReadback, fetchFn })
    return invoke({ prompt: command.parameters.text, signal })
  },
  bind(request, context) {
    const operation = selectNativeImageTool({...request,...context,configReadback:context.configReadback()})
    if (!operation) return null
    return {capability:imageCapability({...context,operation}), mountPackage:context.settings.mountPinnedSkill === true,
      effort:request.store.read('native-image-binding')?.parentEffort}
  }
}
