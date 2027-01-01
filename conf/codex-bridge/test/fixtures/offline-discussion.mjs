// Only the engine boundary is synthetic. No provider, tools, readiness publication or billing.
import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { buildProtocolEnvelope, runFastChat } from '../../agent-client.mjs'
import { CODEX_APP_SERVER_SCHEMA_CONTRACTS } from './recorded-app-server-schemas.mjs'

export function offlineDiscussion(state, chatWorkdir) {
  mkdirSync(chatWorkdir, { mode: 0o700 })
  const profile = { ...state.profile, agentName: 'Offline', chatEngine: 'app-server', chatSandbox: 'read-only',
    chatToolPolicy: 'read-only-constrained', chatModel: 'fixture-model' }
  const contract = CODEX_APP_SERVER_SCHEMA_CONTRACTS['codex-cli-0.159.2']
  const adapter = deliverable => ({
    closed: false, readback: { initialize: { capabilities: {} }, account: { account: { type: 'apiKey' } },
      config: {}, tools: { data: [] }, models: { data: [] }, schema: { ...contract, schemaContractId: contract.contractId, measured: true } },
    async startOrResumeThread() { return { threadId: randomUUID(), state: 'HOT' } },
    async reconcileTurn() { return { status: 'ABSENT' } },
    async runTurn({ threadId, onAccepted, policy, input }) {
      if (!policy.outputSchema) throw new Error('Typed CHAT required')
      const turnId = randomUUID()
      onAccepted({ threadId, turnId })
      // Only the test harness selects the offline formatter; the request cannot opt itself in.
      const text = deliverable ? `# 通知\n\n${JSON.parse(input).currentUserMessage.content}\n` : '已收到需求，尚未交付。'
      return { threadId, turnId, finishReason: 'completed', content: JSON.stringify({ schemaVersion: 5, kind: 'ANSWER', text,
        clarification: null, action: null, deliverable, deliveryRelation: null, revision: null,
        ...(policy.outputSchema.required.includes('proposal') ? { proposal: null } : {}) }) }
    }
  })
  const sendProtocolFn = (type, payload) => state.transport.send(buildProtocolEnvelope(type, payload, profile))
  return (message, controls, deliverable) => runFastChat(profile, message, { adapter: adapter(deliverable), chatWorkdir, controls, sendProtocolFn })
}
