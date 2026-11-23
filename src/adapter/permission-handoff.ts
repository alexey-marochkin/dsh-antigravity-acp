/**
 * Распознаёт частный маршрут MCP в официальных запросах прав ACP. Метаданные не служат
 * самостоятельным доказательством идентичности: вызывающий код обязан одновременно через
 * session/new отключить встроенные инструменты AGY и возможности ACP fs/terminal.
 * Здесь разрешён только вход в частный мост; итоговую проверку аргументов, подтверждение,
 * песочницу и исполнение по-прежнему выполняет DSH.
 */
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

export function parsePermissionHandoff(
  request: RequestPermissionRequest,
  context: { sessionId: string; serverName: string; tools: readonly ToolSchema[] },
): { name: string; arguments: string } | undefined {
  if (request.sessionId !== context.sessionId || !request.toolCall.toolCallId) return undefined
  const meta = record(request.toolCall._meta)
  const mcp = record(meta?.mcp)
  const input = record(request.toolCall.rawInput) ?? {}
  // У eager-инструментов MCP в запросах прав официальной версии 1.4.0 нет ни _meta.mcp, ни name;
  // server.py формирует фиксированный заголовок "Run <name>?" из фактического имени инструмента.
  // Сессия уже отключила встроенные инструменты, поэтому здесь эту форму можно точно сопоставить
  // с текущим каталогом, не угадывая имя инструмента по произвольному описанию.
  const wrappedMcp = meta?.is_mcp_tool_call === true
  const tool = wrappedMcp
    ? mcp?.server === context.serverName ? context.tools.find((item) => item.name === mcp?.tool) : undefined
    : context.tools.find((item) => request.toolCall.title === `Run ${item.name}?`
      || request.toolCall.title === `Run ${context.serverName}_${item.name}?`)
  if (!tool) return undefined
  // Явное нативное имя по-прежнему отклоняется; kind — только категория отображения и не решает, относится ли вызов к частному мосту.
  const name = request.toolCall.name
  if (name != null && name !== 'call_mcp_tool' && name !== tool.name) return undefined
  if (!wrappedMcp) return { name: tool.name, arguments: JSON.stringify(input) }

  // Аргументы в запросе прав служат только диагностике, а не исполнению, и различия упаковки
  // не должны блокировать уже распознанный маршрут моста.
  // Фактические аргументы приходят в последующем tools/call; мост передаёт их DSH на проверку
  // и подтверждение.
  const properties = record(record(tool.parameters)?.properties)
  const args = properties && Object.hasOwn(properties, 'arguments')
    ? input
    : record(input.arguments) ?? input
  return { name: tool.name, arguments: JSON.stringify(args) }
}
