/** Local integration fixture only, never installed. JOIN supplies an isolated
 * server's actual session + registration ACK and an explicit HTTP transport.
 * It cannot enroll, adopt production credentials or execute ordinary work. */
import { skillSessionBinding } from '../../../cyf-agent-runtime-v1/lib/execution-adapter.mjs'
import { runtimeSessionHeaders } from '../../../cyf-agent-runtime-v1/lib/runtime-client.mjs'
import { decodeHttpResponse, encodeHttpRequest, parseStrictJson } from '../../api-envelope.mjs'
import { SkillConversationLane } from '../../skill-conversation.mjs'
import { protocol, requireTeam, validateTeamCommand } from '../../team-node-wire.mjs'

const id = '[A-Za-z0-9][A-Za-z0-9._:-]{0,99}'
const run = new RegExp(`^/internal/agent/executions/${id}/runs/${id}/(?:lease(?:/renew)?|inputs(?:/${id}/content)?|outputs/${id}/content|result-commits/${id}|failure|team/(?:context|admission|consume|receipt))$`)
export function teamCanary({ apiOrigin, rootDir, registrationAck, session, send, promotion = false, probeEmptyOrdinary = false }) {
  const url = new URL(apiOrigin)
  const binding = skillSessionBinding(registrationAck, session)
  requireTeam(binding && typeof send === 'function' && apiOrigin === url.origin &&
    ['127.0.0.1','[::1]'].includes(url.hostname) && url.port && ['http:','https:'].includes(url.protocol))
  const { scope, fence } = binding
  const proof = () => runtimeSessionHeaders(session)
  // Drive mixed discovery without permitting a single ordinary execution in this fixture.
  let ordinarySeen = false, teamSeen = false
  const fetchFn = async (endpoint, { method, body, headers, signal }) => {
    const inbox = method === 'GET' && endpoint.pathname === '/internal/agent/executions/commands' && body === undefined
    const ordinary = probeEmptyOrdinary && inbox && !Object.hasOwn(headers, 'Team-Protocol')
    requireTeam(endpoint.href === apiOrigin + endpoint.pathname && (ordinary || headers['Team-Protocol'] === protocol) &&
      (inbox || (method === 'POST' && run.test(endpoint.pathname))))
    const requestId = headers['X-Request-Id']
    const options = { method, headers, signal, redirect: 'error' }
    if (body !== undefined) options.body = body instanceof FormData ? body : JSON.stringify(encodeHttpRequest(parseStrictJson(body), requestId))
    const response = await send(endpoint, options)
    if (inbox && response.ok) {
      const { value } = decodeHttpResponse(await response.clone().text(), { status: response.status, requestId,
        responseRequestId: response.headers.get('X-Request-Id') })
      requireTeam(Array.isArray(value.items))
      if (ordinary) {
        requireTeam(value.items.length === 0)
        ordinarySeen = true
      } else {
        for (const item of value.items) validateTeamCommand(item, scope.agentId)
        teamSeen = true
      }
    }
    return response
  }
  const deny = () => { throw new Error('ordinary execution forbidden in team probe') }
  const lane = new SkillConversationLane({ apiOrigin, rootDir, agentId: scope.agentId, runtimeInstanceId: fence.runtimeInstanceId,
    registry: probeEmptyOrdinary ? { fence, requireExact: deny } : { fence }, runNative: probeEmptyOrdinary ? deny : null, scope, getRuntimeHeaders: proof, fetchFn, installationId: fence.installationId,
    teamSyntheticOrigin: apiOrigin, teamPromotion: promotion })
  return { async poll () {
    ordinarySeen = teamSeen = false
    try { return await lane.poll() } finally {
      if (probeEmptyOrdinary) requireTeam(ordinarySeen && teamSeen)
    }
  },
    // Test process only. Never return a worker error, session or unrecognised code.
    probeStatus() {
      const ready = lane.teamNode?.cachedReadiness()
      if (ready === true) return 'READY'
      if (ready === undefined) return 'SKILL_TEAM_READINESS_EXPIRED'
      const code = lane.teamNode.readiness.cause?.code
      requireTeam(['SKILL_TEAM_STORAGE_FULL', 'SKILL_TEAM_DEPENDENCY_MISSING', 'SKILL_TEAM_LAUNCH_DENIED',
        'SKILL_TEAM_HANDSHAKE_TIMEOUT', 'SKILL_TEAM_HANDSHAKE_FAILED'].includes(code))
      return code
    },
    reconcile: () => lane.poll({ discover: false }),
    stop() { lane.registry.fence = null; lane.teamNode?.stop() } }
}
