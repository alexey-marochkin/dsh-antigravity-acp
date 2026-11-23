import { describe, expect, it } from 'vitest'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import { describePermissionRequest } from '../src/adapter/permission-diagnostic.js'

const context = { sessionId: 'current-session', serverName: 'dsh-tools', toolNames: ['read'] }
function request(): RequestPermissionRequest {
  return {
    sessionId: context.sessionId,
    toolCall: {
      toolCallId: 'SECRET_CALL_ID', name: 'call_mcp_tool', kind: 'other',
      title: 'SECRET_TITLE',
      rawInput: {
        ServerName: 'dsh-tools', ToolName: 'read',
        Arguments: { file_path: 'SECRET_PATH', token: 'SECRET_TOKEN' },
        SECRET_UNKNOWN_KEY: 'SECRET_UNKNOWN_VALUE',
      },
      rawOutput: 'SECRET_OUTPUT', _meta: { sensitive: 'SECRET_CALL_META' },
    },
    options: [
      { kind: 'allow_once', optionId: 'SECRET_ALLOW_ID', name: 'SECRET_ALLOW_NAME' },
      { kind: 'reject_once', optionId: 'SECRET_REJECT_ID', name: 'SECRET_REJECT_NAME' },
    ],
    _meta: { sensitive: 'SECRET_REQUEST_META' },
  }
}

describe('Диагностика запроса прав не участвует в авторизации', () => {
  it('Выводится только фиксированный словарь и отношение к текущему каталогу, без копирования чувствительных полей, значений и произвольных имён ключей', () => {
    const diagnostic = describePermissionRequest(request(), context)
    expect(diagnostic).toEqual({
      sessionMatches: true, programmaticName: 'mcp-wrapper', kind: 'other',
      titlePresent: true, metaPresent: true,
      mcpMeta: { marked: false, serverMatches: false, toolAdvertised: false },
      input: { shape: 'object', fields: ['ServerName', 'ToolName', 'Arguments'], serverMatches: true, toolAdvertised: true },
      nested: [], options: ['allow_once', 'reject_once'],
    })
    expect(JSON.stringify(diagnostic)).not.toContain('SECRET_')
  })

  it('Обёртка проверяет только фиксированные имена ключей и не выводит произвольный текст нижнего уровня', () => {
    const value = request()
    value.toolCall.rawInput = { input: value.toolCall.rawInput }
    const diagnostic = describePermissionRequest(value, context)
    expect(diagnostic.input.serverMatches).toBe(false)
    expect(diagnostic.nested).toEqual([{
      field: 'input', shape: 'object', fields: ['ServerName', 'ToolName', 'Arguments'], serverMatches: true, toolAdvertised: true,
    }])
    expect(JSON.stringify(diagnostic)).not.toContain('SECRET_')
  })

  it('Программное имя инструмента не выводится из подделываемых заголовка и параметров', () => {
    const value = request()
    delete value.toolCall.name
    value.toolCall.title = 'call_mcp_tool dsh-tools.read'
    const diagnostic = describePermissionRequest(value, context)
    expect(diagnostic.programmaticName).toBe('absent')
    expect(diagnostic.input.serverMatches).toBe(true)
    expect(diagnostic.input.toolAdvertised).toBe(true)
  })

  it('Чужие сессии, другие server и неопубликованные инструменты только фиксируются как несовпадение без показа значений', () => {
    const value = request()
    value.sessionId = 'SECRET_FOREIGN_SESSION'
    value.toolCall.name = 'SECRET_UNKNOWN_TOOL'
    value.toolCall.rawInput = { ServerName: 'SECRET_SERVER', ToolName: 'SECRET_TOOL' }
    const diagnostic = describePermissionRequest(value, context)
    expect(diagnostic.sessionMatches).toBe(false)
    expect(diagnostic.programmaticName).toBe('other')
    expect(diagnostic.input.serverMatches).toBe(false)
    expect(diagnostic.input.toolAdvertised).toBe(false)
    expect(JSON.stringify(diagnostic)).not.toContain('SECRET_')
  })

  it('Отсутствие значения, строка, массив и нестандартный ввод не вызывают ошибку диагностики и не копируют текст', () => {
    for (const input of [undefined, null, 'SECRET_STRING', ['SECRET_ARRAY'], 42, false]) {
      const value = request()
      value.toolCall.rawInput = input
      const diagnostic = describePermissionRequest(value, context)
      expect(diagnostic.input.serverMatches).toBe(false)
      expect(diagnostic.input.fields).toEqual([])
      expect(JSON.stringify(diagnostic)).not.toContain('SECRET_')
    }
  })
})

describe('Официальные метаданные MCP используются только для диагностики', () => {
  it('Распознаётся отношение метаданных MCP с распакованными параметрами без копирования исходных значений', () => {
    const value = request()
    delete value.toolCall.name
    value.toolCall.rawInput = { arguments: { secret: 'SECRET_INPUT' } }
    value.toolCall._meta = { is_mcp_tool_call: true, mcp: { server: 'dsh-tools', tool: 'read' }, prompt: 'SECRET_PROMPT' }
    const diagnostic = describePermissionRequest(value, context)
    expect(diagnostic.mcpMeta).toEqual({ marked: true, serverMatches: true, toolAdvertised: true })
    expect(diagnostic.programmaticName).toBe('absent')
    expect(JSON.stringify(diagnostic)).not.toContain('SECRET_')
  })

  it('Любая другая форма metadata не может подделать совпадение с каталогом', () => {
    for (const mcp of [null, [], 'SECRET_META', { server: 'other', tool: 'other' }]) {
      const value = request()
      value.toolCall._meta = { mcp }
      const diagnostic = describePermissionRequest(value, context)
      expect(diagnostic.mcpMeta).toEqual({ marked: false, serverMatches: false, toolAdvertised: false })
      expect(JSON.stringify(diagnostic)).not.toContain('SECRET_')
    }
  })
})
