/**
 * Диагностика запросов прав ACP по фиксированному словарю; в решении об авторизации не участвует.
 * Не выводит title, идентификатор вызова, метаданные, тело аргументов, произвольные имена полей
 * и неизвестные имена инструментов.
 */
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'

const INPUT_FIELDS = [
  'ServerName', 'ToolName', 'Arguments', 'name', 'tool_name', 'toolName',
  'server_name', 'serverName', 'args', 'input', 'arguments', 'parameters',
  'tool_input', 'toolInput',
] as const
const TOOL_KINDS = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'])
const OPTION_KINDS = ['allow_once', 'allow_always', 'reject_once', 'reject_always'] as const

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function shape(value: unknown): string {
  if (value === null || value === undefined) return 'absent'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function inputSummary(value: unknown, serverName: string, toolNames: readonly string[]) {
  const input = record(value)
  return {
    shape: shape(value),
    fields: INPUT_FIELDS.filter((key) => input && Object.hasOwn(input, key)),
    // Только констатирует связь с текущим каталогом, не выводит значения аргументов и тем более не считает эти управляемые моделью аргументы доверенной идентичностью.
    serverMatches: input?.ServerName === serverName || input?.server_name === serverName || input?.serverName === serverName,
    toolAdvertised: [input?.ToolName, input?.tool_name, input?.toolName].some(
      (name) => typeof name === 'string' && toolNames.includes(name),
    ),
  }
}

export function describePermissionRequest(
  request: RequestPermissionRequest,
  context: { sessionId: string; serverName: string; toolNames: readonly string[] },
) {
  const call = request.toolCall
  const input = record(call.rawInput)
  const meta = record(call._meta)
  const mcp = record(meta?.mcp)
  return {
    sessionMatches: request.sessionId === context.sessionId,
    programmaticName: call.name === 'call_mcp_tool' ? 'mcp-wrapper' : call.name == null ? 'absent' : 'other',
    kind: call.kind == null ? 'absent' : TOOL_KINDS.has(call.kind) ? call.kind : 'unrecognized',
    titlePresent: typeof call.title === 'string',
    metaPresent: request._meta != null || call._meta != null,
    // Официальная версия 1.4.0 формирует это из конверта аргументов; требуется сверка с инструментами сессии, самостоятельной идентичностью исполнения это быть не может.
    mcpMeta: {
      marked: meta?.is_mcp_tool_call === true,
      serverMatches: mcp?.server === context.serverName,
      toolAdvertised: typeof mcp?.tool === 'string' && context.toolNames.includes(mcp.tool),
    },
    input: inputSummary(call.rawInput, context.serverName, context.toolNames),
    // Ограниченная проверка фиксированного слоя обёртки: не опирается на ещё не измеренную структуру rawInput и не обходит произвольное тело.
    nested: ['args', 'input', 'arguments', 'parameters', 'tool_input', 'toolInput']
      .filter((key) => input && Object.hasOwn(input, key))
      .map((key) => ({ field: key, ...inputSummary(input?.[key], context.serverName, context.toolNames) })),
    options: OPTION_KINDS.filter((kind) => request.options.some((option) => option.kind === kind)),
  }
}

export type PermissionDiagnostic = ReturnType<typeof describePermissionRequest>
