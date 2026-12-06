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
