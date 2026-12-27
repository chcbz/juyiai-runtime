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
export function teamCanary({ apiOrigin, rootDir, registrationAck, session, send, promotion = false }) {
  const url = new URL(apiOrigin)
  const binding = skillSessionBinding(registrationAck, session)
  requireTeam(binding && typeof send === 'function' && apiOrigin === url.origin &&
    ['127.0.0.1','[::1]'].includes(url.hostname) && url.port && ['http:','https:'].includes(url.protocol))
  const { scope, fence } = binding
  const proof = () => runtimeSessionHeaders(session)
  const fetchFn = async (endpoint, { method, body, headers, signal }) => {
    const inbox = method === 'GET' && endpoint.pathname === '/internal/agent/executions/commands' && body === undefined
    requireTeam(endpoint.href === apiOrigin + endpoint.pathname && headers['Team-Protocol'] === protocol &&
      (inbox || (method === 'POST' && run.test(endpoint.pathname))))
    const requestId = headers['X-Request-Id']
    const options = { method, headers, signal, redirect: 'error' }
    if (body !== undefined) options.body = body instanceof FormData ? body : JSON.stringify(encodeHttpRequest(parseStrictJson(body), requestId))
    const response = await send(endpoint, options)
    if (inbox && response.ok) {
      const { value } = decodeHttpResponse(await response.clone().text(), { status: response.status, requestId,
        responseRequestId: response.headers.get('X-Request-Id') })
      requireTeam(Array.isArray(value.items))
      for (const item of value.items) validateTeamCommand(item, scope.agentId)
    }
    return response
  }
  const lane = new SkillConversationLane({ apiOrigin, rootDir, agentId: scope.agentId, runtimeInstanceId: fence.runtimeInstanceId,
    registry: { fence }, scope, getRuntimeHeaders: proof, fetchFn, installationId: fence.installationId,
    teamSyntheticOrigin: apiOrigin, teamPromotion: promotion })
  return { poll: () => lane.poll(), reconcile: () => lane.poll({ discover: false }),
    stop() { lane.registry.fence = null; lane.teamNode?.stop() } }
}
