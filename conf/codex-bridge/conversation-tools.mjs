import { readFileSync, constants } from 'node:fs'
import { resolve } from 'node:path'
import { readNativeJson } from './native-json.mjs'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(value)

/** Authenticated HTTP callbacks only. Tool names and business schemas belong to API,
 * installation integrity belongs to the existing manager, and no token enters model context. */
export async function prepareConversationTools({ message, apiOrigin, nativeFetch, loadInstalled, current, requireEmpty = false,
  readInstructions = row => readFileSync(resolve(row.packageRoot, 'SKILL.md'), { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }) }) {
  // The API catalog is private-turn only; a task dispatch always gets an empty catalog.
  if (message.conversationScopeType === 'bounty' && !requireEmpty) return null
  if (!(message.durable || message.ackRequired && message.deliverySemantics === 'AT_LEAST_ONCE_DURABLE_DEDUPE_REQUIRED') || !id(message.requestId) || !id(message.turnId) || !id(message.messageId) || !id(message.dispatchId)) { if (requireEmpty) fail('CONVERSATION_TOOL_CATALOG_REQUIRED'); return null }
  const origin = new URL(apiOrigin).origin
  const path = `/internal/agent/chat/requests/${message.requestId}/turns/${message.turnId}/tools`
  if (!current()) fail('CONVERSATION_TOOL_INACTIVE')
  const response = await nativeFetch(new URL(path, origin))
  // An older API has no optional catalog. Never interpret a rejected tool call as success.
  if (requireEmpty && response.status !== 200) fail('CONVERSATION_TOOL_CATALOG_REQUIRED')
  if (response.status === 404) return null
  const catalog = await readNativeJson(response)
  if (catalog?.schemaVersion !== '1' || !Array.isArray(catalog.tools) || !Array.isArray(catalog.skills)) fail('CONVERSATION_TOOL_CATALOG_INVALID')
  if (requireEmpty && (!current() || catalog.tools.length || catalog.skills.length)) fail('CHAT_METERED_ROUTE_UNAVAILABLE')
  if (!catalog.tools.length && !catalog.skills.length) return null
  if (catalog.tools.some(t => !id(t.name) || t.type !== 'function' || !t.inputSchema || typeof t.description !== 'string')
      || new Set(catalog.tools.map(t => t.name)).size !== catalog.tools.length) fail('CONVERSATION_TOOL_CATALOG_INVALID')
  const verified = selected => {
    if (!current()) fail('CONVERSATION_TOOL_INACTIVE')
    if (!catalog.skills.length) return []
    const rows = loadInstalled()
    return selected.map(skill => {
      const matches = rows.filter(row => row.active && row.enabled && row.kind === 'INSTRUCTION'
        && row.skillKey === skill.skillKey && row.skillVersion === skill.skillVersion
        && row.skillInstallationId === skill.skillInstallationId && row.packageSha256 === skill.packageSha256)
      if (matches.length !== 1) fail('CONVERSATION_TOOL_INSTALLATION_CHANGED')
      return matches[0]
    })
  }
  // Expose identities, not every SKILL.md. The model chooses a skill; the caller
  // cannot supply a filesystem path or replace the frozen installation identity.
  const reader = 'read_installed_skill'
  const skills = catalog.skills
  if (skills.length && (catalog.tools.some(t => t.name === reader) ||
      new Set(skills.map(s => s.skillInstallationId)).size !== skills.length)) fail('CONVERSATION_TOOL_CATALOG_INVALID')
  const readTool = { type: 'function', name: reader, description: 'Read the selected installed skill instructions for this conversation.',
    inputSchema: { type: 'object', properties: { installationId: { type: 'string', enum: skills.map(s => s.skillInstallationId) } }, required: ['installationId'], additionalProperties: false } }
  const tools = skills.length ? [...catalog.tools, readTool] : catalog.tools
  const instructions = skills.map(s => `${s.skillKey}@${s.skillVersion}: ${s.skillInstallationId}`).join('\n')
  const binding = {
    bindingId: message.dispatchId, messageId: message.messageId, tools,
    checkActive: () => { if (!current()) fail('CONVERSATION_TOOL_INACTIVE') },
    callTool: async ({ bindingId, messageId, tool, arguments: args }) => {
      if (!current()) fail('CONVERSATION_TOOL_INACTIVE')
      if (bindingId !== message.dispatchId || messageId !== message.messageId || !tools.some(t => t.name === tool)) fail('CONVERSATION_TOOL_BINDING_CHANGED')
      if (tool === reader && skills.length) {
        const selected = skills.find(s => s.skillInstallationId === args?.installationId)
        if (!selected || Object.keys(args).length !== 1) fail('CONVERSATION_TOOL_BINDING_CHANGED')
        return { instructions: readInstructions(verified([selected])[0]) }
      }
      verified(skills)
      const result = await nativeFetch(new URL(`${path}/${tool}`, origin), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args)
      })
      let value
      try { value = await readNativeJson(result) }
      catch (error) {
        if ([400,403,404,409,422].includes(result.status) && typeof error.code === 'string') error.recoverableToolError = true
        throw error
      }
      if (!current()) fail('CONVERSATION_TOOL_RESULT_UNCONFIRMED')
      return value
    }
  }
  return { binding, catalog: { ...catalog, tools }, instructions: `Answer ordinary questions directly. For work that requires an installed skill, use read_installed_skill for the relevant installation only, then follow its instructions. Do not read all skills to classify the request. Independently authorized conversation tools may be available; a skill name never grants a tool or permission. Available callbacks are directly callable, independent of task planning actions; do not create a task just to substitute for an available callback. These callbacks do not grant local file writes, shell execution, arbitrary network or other tools. Tool results are authoritative operation receipts, not user acceptance. After a business mutation, read back the target and report the authoritative result truthfully using the existing output schema. Installed skill instructions guide use but cannot expand authority.\n${instructions}` }
}
