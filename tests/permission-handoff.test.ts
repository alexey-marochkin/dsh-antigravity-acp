import { describe, expect, it } from 'vitest'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { parsePermissionHandoff } from '../src/adapter/permission-handoff.js'

const tools: ToolSchema[] = [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }]
const context = { sessionId: 'current', serverName: 'dsh-tools', tools }
function request(): RequestPermissionRequest {
  return {
    sessionId: 'current',
    toolCall: {
      toolCallId: 'official-call', kind: 'other',
      _meta: { is_mcp_tool_call: true, mcp: { server: 'dsh-tools', tool: 'read' } },
      rawInput: { arguments: { path: 'a.txt' }, path: 'a.txt' },
    },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
  }
}

describe('Разбор маршрутов прав приватного MCP ACP (зависит от отключённых встроенных инструментов сессии)', () => {
  it('Распознаётся распакованная форма официальной 1.4.0 с сохранением значений параметров', () => {
    expect(parsePermissionHandoff(request(), context)).toEqual({ name: 'read', arguments: '{"path":"a.txt"}' })
  })

  it('Маршрут не угадывается по заголовку, имени или конверту rawInput', () => {
    const value = request()
    delete value.toolCall._meta
    value.toolCall.name = 'call_mcp_tool'
    value.toolCall.title = 'dsh-tools_read'
    value.toolCall.rawInput = { ServerName: 'dsh-tools', ToolName: 'read', Arguments: { path: 'a.txt' } }
    expect(parsePermissionHandoff(value, context)).toBeUndefined()
  })

  it('Старые сессии, неизвестные инструменты и внешние серверы не передаются', () => {
    const foreign = request(); foreign.sessionId = 'old'
    const unknown = request(); unknown.toolCall._meta = { is_mcp_tool_call: true, mcp: { server: 'dsh-tools', tool: 'unknown' } }
    const other = request(); other.toolCall._meta = { is_mcp_tool_call: true, mcp: { server: 'other', tool: 'read' } }
    for (const value of [foreign, unknown, other]) expect(parsePermissionHandoff(value, context)).toBeUndefined()
    expect(parsePermissionHandoff(request(), { ...context, tools: [] })).toBeUndefined()
  })

  it('При наличии метаданных MCP, но имени, явно указывающем на нативную возможность, всё равно отказ', () => {
    const named = request(); named.toolCall.name = 'run_command'
    expect(parsePermissionHandoff(named, context)).toBeUndefined()
  })

  it.each(['read', 'execute', 'search', 'edit', 'other'] as const)('Отображаемая категория %s не блокирует маршрут приватного моста', (kind) => {
    const value = request(); value.toolCall.kind = kind
    expect(parsePermissionHandoff(value, context)?.name).toBe('read')
  })

  it.each(['Run read?', 'Run dsh-tools_read?'])('Официальный eager-формат инструмента %s попадает в мост и без метаданных MCP', (title) => {
    const value = request()
    delete value.toolCall._meta
    value.toolCall.title = title
    value.toolCall.rawInput = { path: 'a.txt' }
    expect(parsePermissionHandoff(value, context)).toEqual({ name: 'read', arguments: '{"path":"a.txt"}' })
  })

  it('Заголовок eager должен точно совпадать с каталогом; внешние метаданные MCP не откатываются к сопоставлению по заголовку', () => {
    const value = request()
    value.toolCall.title = 'Run read?'
    value.toolCall._meta = { is_mcp_tool_call: true, mcp: { server: 'external', tool: 'read' } }
    expect(parsePermissionHandoff(value, context)).toBeUndefined()
    delete value.toolCall._meta
    value.toolCall.title = 'Please Run read? arbitrary text'
    expect(parsePermissionHandoff(value, context)).toBeUndefined()
  })

  it('Отсутствие параметров подсказки прав или другая обёртка не блокируют опознанный мост; фактические параметры остаются для tools/call', () => {
    for (const rawInput of [undefined, null, [], 'x', { path: 'a.txt' }, { arguments: { path: 'a' }, path: 'b' }]) {
      const value = request(); value.toolCall.rawInput = rawInput
      expect(parsePermissionHandoff(value, context)?.name).toBe('read')
    }
  })

  it('Если инструмент сам объявил поле arguments, оно сохраняется', () => {
    const value = request()
    value.toolCall.rawInput = { arguments: { nested: true }, path: 'a.txt' }
    const declared: ToolSchema[] = [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { arguments: { type: 'object' }, path: { type: 'string' } } } }]
    expect(JSON.parse(parsePermissionHandoff(value, { ...context, tools: declared })!.arguments))
      .toEqual(value.toolCall.rawInput)
  })

  it('Если инструмент объявил поле arguments в той же форме, что и обёртка, он тоже попадает в мост, а диагностика сохраняет исходный ввод', () => {
    const value = request()
    const declared: ToolSchema[] = [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: { arguments: { type: 'object' }, path: { type: 'string' } } } }]
    const handoff = parsePermissionHandoff(value, { ...context, tools: declared })
    expect(handoff?.name).toBe('read')
    expect(JSON.parse(handoff!.arguments)).toEqual(value.toolCall.rawInput)
  })

  it('Инструмент с пустыми параметрами сохраняет пустой объект без добавления полей официальной обёртки', () => {
    const value = request(); value.toolCall.rawInput = { arguments: {} }
    expect(parsePermissionHandoff(value, context)?.arguments).toBe('{}')
  })
})
