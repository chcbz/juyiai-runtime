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
  let inbox, processor, rejection, saved, formatText = false
  return {
    // Preserve the registered adapter and its session fence. Test delivery, never run a model.
    async receiveChat(bytes) {
      if (!state.registration.registered) throw new Error('BRIDGE_REGISTRATION_REQUIRED')
      if (!inbox) {
        const { AgentMessageProcessor, PersistentCommandInbox, PersistentChatInbox, ChatAckOutbox } = await import('../../agent-client.mjs')
        const options = { profile: state.profile, rootDir: resolve(root, 'discussion') }
        inbox = new PersistentChatInbox(options)
        const { offlineDiscussion } = await import('./offline-discussion.mjs')
        const run = offlineDiscussion(state, resolve(root, 'empty-chat'))
        processor = new AgentMessageProcessor({ profile: state.profile, inbox: new PersistentCommandInbox(options),
          chatInbox: inbox, chatAckOutbox: new ChatAckOutbox(options), sendFn: state.transport.send,
          runChat: (message, controls) => run(message, controls, formatText), onReject: error => { rejection = error } })
        processor.start({ drain: false })
        state.handleFrame = async frame => {
          if (frame.type === 'agent_message_saved') return (saved = await processor.handle(frame))
          if (frame.messageType !== 'chat.message' || frame.ackRequired !== true) throw new Error('BRIDGE_CHAT_REQUIRED')
          return processor.handle(frame)
        }
      }
      const socket = channel.sockets[0]
      socket.chatAckWire = null
      socket.emit('message', bytes)
      await channel.tick()
      if (!socket.chatAckWire) throw Object.assign(new Error('Missing durable acknowledgment'), { code: 'BRIDGE_CHAT_ACK_MISSING' })
      return { wireBase64: Buffer.from(socket.chatAckWire).toString('base64'), pending: inbox.listPending().length }
    },
    async confirmChat(bytes) {
      const start = channel.logs.length
      channel.sockets[0].emit('message', bytes)
      await channel.tick()
      if (!channel.logs.slice(start).some(row => row.event === 'runtime-control-receipt' && row.type === 'chat_dispatch_acknowledged'))
        throw Object.assign(new Error('Missing dispatch receipt'), { code: 'BRIDGE_CHAT_RECEIPT_MISSING' })
    },
    async drainChat(format = false) {
      const wire = [], socket = channel.sockets[0]
      socket.observeWire = bytes => wire.push(Buffer.from(bytes).toString('base64'))
      // Withhold all API receipts until the offline turns have reached durable recovery.
      try {
        formatText = format
        processor.resume()
        await channel.tick()
        if (rejection) throw rejection
        if (inbox.count('pending') || inbox.count('processing')) throw new Error('Offline drain incomplete')
        return { wire, unconfirmed: inbox.count('recovery') }
      } finally {
        processor.pause()
        formatText = false
        delete socket.observeWire
      }
    },
    async confirmFinal(bytes) {
      saved = null
      channel.sockets[0].emit('message', bytes)
      await channel.tick()
      if (saved?.kind !== 'chat-final-saved') throw rejection || new Error('Missing final receipt')
      const record = inbox.findByKey(saved.key).record
      return { status: saved.status, state: record.state, persistence: record.result.serverPersistence,
        messageId: record.finalConfirmation.persistedMessageId, unconfirmed: inbox.count('recovery') }
    },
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
