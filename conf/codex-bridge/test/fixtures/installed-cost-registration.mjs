// Owned integration fixture: only the installed instruction and the local toolchain
// are measured. Engine identity and model route are offline test inputs, not a
// readiness declaration, provider usage, rate, or execution authority.
import { resolve } from 'node:path'
import { channelFixture } from '../../../cyf-agent-runtime-v1/test/channel-fixture.mjs'
import { installedCostProfiles } from '../../cost-profile-report.mjs'
import { measureInstalledInstructionConfiguration } from '../../native-execution.mjs'
import { measureMinimalNativeExecutionToolchain, measureProspectiveNativeGroup } from '../../native-execution-profile.mjs'
import { meteredProviderNamespace } from '../../metered-cost-route.mjs'
import { skillDigest } from '../../skill-executor.mjs'

export async function registerInstalledCosts({ scope, fence, root }, registry, send, after) {
  const { installationId, hostId, runtimeInstanceId, sessionGeneration } = fence
  if (sessionGeneration !== '1') throw new Error('BRIDGE_FIRST_SESSION_REQUIRED')
  const channel = await channelFixture({ after }, {
    ackRegistration: false, types: [], hostId, instanceId: runtimeInstanceId,
    previousGeneration: 0,
    firstIdentity: { installationId, tenantId: scope.tenantId, clientId: scope.clientId, canonicalAgentId: scope.agentId },
    registrationWire: send
  })
  const state = channel.states()[0], publish = installedCostProfiles()
  const toolchain = measureMinimalNativeExecutionToolchain()
  const offline = {
    prospectiveNativeGroup: options => measureProspectiveNativeGroup({ ...options, verifiedOnly: true,
      modelCatalogSha256: null, toolchain, stateRoot: resolve(root, 'offline-engine') }, {
      binarySha256: skillDigest('offline-test-engine'), engineVersion: 'fixture-1', model: 'fixture-model',
      channelNamespace: meteredProviderNamespace('fixture', 'https://fixture.invalid'),
      instructionsSha256: options.instructionsSha256, toolPolicyRef: options.toolPolicyRef,
      coveragePolicyVersion: 'NATIVE_LOCAL_ARTIFACT_TEXT_V1'
    })
  }
  state.registrationPayload = () => ({ skillExecution: registry.declaration() })
  state.pricingProfiles = session => publish(registry.declaration().skills.flatMap(item => {
    const entry = registry.preparedInstruction({ key: item.skillKey, version: item.skillVersion,
      installationId: item.skillInstallationId, packageSha256: item.packageSha256, policy: 'NATIVE_SKILL_SCRIPT_V1' }, session)
    if (!entry?.descriptor.quoteSpecBindings?.length) return []
    const configuration = measureInstalledInstructionConfiguration(offline, entry, [], null, null, null)
    return [{ descriptor: entry.descriptor, configuration }]
  }))
  const activation = channel.executors[0].activate()
  await Promise.race([channel.opened(), activation])
  activation.catch(() => {}) // EOF may abort an incomplete exchange; caller asserts the wire sequence.
  return {
    async acknowledge(bytes) {
      channel.sockets[0].emit('message', bytes)
      await channel.tick()
      if (state.registration.registered) await activation
    },
    // Policy changes must refresh the existing session, not restart report sequences.
    async refresh() {
      if (!state.transport.refreshCapabilities()) throw new Error('BRIDGE_REFRESH_UNAVAILABLE')
      await channel.tick()
    }
  }
}
