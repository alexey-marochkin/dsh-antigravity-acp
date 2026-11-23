import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { AGY_BRIDGE_ERROR, McpToolBridge } from '../src/bridge/mcp-bridge.js'
import { buildPromptContent } from '../src/adapter/prompt-transcript.js'
import {
  inspectToolArguments,
  normalizeToolArguments,
  renderToolSignature,
  renderToolSignatures,
  safeKeyNames,
} from '../src/adapter/tool-args.js'

const BASH: ToolSchema = {
  name: 'bash',
  description: 'run',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      description: { type: 'string' },
      timeoutMs: { type: 'number' },
      sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'] },
    },
    // Порядок объявления отличается от порядка properties: в сигнатуре обязательные параметры идут в порядке required.
    required: ['description', 'command'],
  },
}
const READ: ToolSchema = {
  name: 'read',
  description: 'read',
  parameters: { type: 'object', properties: { file_path: { type: 'string' }, limit: { type: 'number' } }, required: ['file_path'] },
}

describe('Сигнатура параметров инструмента', () => {
  it('Обязательные идут первыми (в порядке required), необязательные с ?, перечисления и массивы отрисовываются', () => {
    expect(renderToolSignature(BASH)).toBe(
      'bash(description: string, command: string, timeoutMs?: number, sandbox_permissions?: "workspace-write"|"danger-full-access")',
    )
    expect(renderToolSignature({
      name: 'web_search', description: '',
      parameters: { type: 'object', properties: { queries: { type: 'array', items: { type: 'string' } } }, required: ['queries'] },
    })).toBe('web_search(queries: string[])')
  })

  it('Отсутствие параметров или повреждённая schema не даёт ошибку', () => {
    expect(renderToolSignature({ name: 'tool_list', description: '', parameters: {} })).toBe('tool_list()')
    expect(renderToolSignature({ name: 'x', description: '', parameters: { properties: { a: null }, required: [1, 'a'] } })).toBe('x(a: any)')
  })

  it('Пустой каталог не создаёт блок сигнатур; при наличии каталога prompt несёт блок сигнатур и обратный разбор сообщений не страдает', () => {
    expect(renderToolSignatures([])).toBeUndefined()
    const none = buildPromptContent(undefined, [])
    expect(none.some((block) => block.type === 'text' && block.text.startsWith('<dsh-tool-signatures>'))).toBe(false)
    const blocks = buildPromptContent(undefined, [], [BASH, READ])
    const text = blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).find((item) => item.startsWith('<dsh-tool-signatures>'))
    expect(text).toContain('Параметр без ? обязателен')
    expect(text).toContain('- read(file_path: string, limit?: number)')
  })
})

describe('Предварительная проверка параметров', () => {
  it('Находятся отсутствующие обязательные параметры и необъявленные ключи; null остаётся для проверки типов в DSH', () => {
    expect(inspectToolArguments(BASH, { command: 'git status' })).toEqual({ missing: ['description'], unknown: [] })
    expect(inspectToolArguments(READ, { path: 'package.json' })).toEqual({ missing: ['file_path'], unknown: ['path'] })
    expect(inspectToolArguments(READ, { file_path: null })).toEqual({ missing: [], unknown: [] })
    expect(inspectToolArguments(READ, { file_path: 'a', limit: 1 })).toEqual({ missing: [], unknown: [] })
  })

  it('Не строже DSH: типы не проверяются, без объявленных properties неизвестные ключи не определяются, не-объект считается пустым', () => {
    expect(inspectToolArguments(READ, { file_path: 123 })).toEqual({ missing: [], unknown: [] })
    expect(inspectToolArguments({ parameters: { type: 'object' } }, { anything: 1 })).toEqual({ missing: [], unknown: [] })
    expect(inspectToolArguments(READ, 'oops')).toEqual({ missing: ['file_path'], unknown: [] })
  })

  it('Управляемое моделью имя ключа выводится только если похоже на идентификатор', () => {
    expect(safeKeyNames(['path', 'a b', 'x'.repeat(80), 'SECRET=token\nnext', 'ok.key-1'])).toEqual(['path', 'ok.key-1'])
  })
})

describe('Консервативное исправление псевдонимов параметров', () => {
  it.each(['path', 'AbsolutePath', 'absolute_path', 'TargetFile'])('Единственный псевдоним %s заменяется на file_path из schema без изменения исходного объекта', (key) => {
    const input = { [key]: 'a.txt', limit: 3 }
    expect(normalizeToolArguments(READ, input)).toEqual({
      arguments: { file_path: 'a.txt', limit: 3 }, renamed: [{ from: key, to: 'file_path' }],
    })
    expect(input).toEqual({ [key]: 'a.txt', limit: 3 })
  })

  it('Существующая цель не перезаписывается; несколько источников, не-строка и необъявленные поля не обрабатываются', () => {
    for (const input of [
      { file_path: 'a', path: 'b' }, { file_path: null, path: 'b' },
      { path: 'a', AbsolutePath: 'b' }, { path: 123 }, { unknown: 'a' },
    ]) expect(normalizeToolArguments(READ, input)).toEqual({ arguments: input, renamed: [] })
  })

  it('Если schema объявляет два близких поля, цель не угадывается', () => {
    const tool = { parameters: { properties: { path: { type: 'string' }, file_path: { type: 'string' } } } }
    expect(normalizeToolArguments(tool, { AbsolutePath: 'a' }).renamed).toEqual([])
  })

  it('CommandLine исправляется, но отсутствующее описание не угадывается и единицы timeout не пересчитываются', () => {
    expect(normalizeToolArguments(BASH, { CommandLine: 'pwd', timeout: 1 })).toEqual({
      arguments: { command: 'pwd', timeout: 1 }, renamed: [{ from: 'CommandLine', to: 'command' }],
    })
  })
})

describe('Вызов через мост MCP без обязательных параметров', () => {
  const bridges: McpToolBridge[] = []
  const clients: Client[] = []
  afterEach(async () => {
    while (clients.length > 0) await clients.pop()?.close().catch(() => undefined)
    while (bridges.length > 0) await bridges.pop()?.close()
  })

  it('Сразу возвращается ошибка с правильной сигнатурой без постановки в очередь park; при полных параметрах park выполняется как обычно', async () => {
    const bridge = new McpToolBridge()
    bridges.push(bridge)
    bridge.publishTools([BASH])
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
    await bridge.attach(serverSide)
    const client = new Client({ name: 'agent', version: '0.0.0' })
    clients.push(client)
    await client.connect(clientSide)
    const parked = vi.fn()
    bridge.onParked(parked)

    const rejected = await client.callTool({ name: 'bash', arguments: { command: 'git status' } }, undefined, { timeout: 1000 })
    expect(rejected.isError).toBe(true)
    const text = (rejected.content as Array<{ text?: string }>)[0]?.text ?? ''
    expect(text).toContain(AGY_BRIDGE_ERROR.INVALID_ARGUMENTS)
    expect(text).toContain('description')
    expect(text).toContain('bash(description: string, command: string')
    expect(parked).not.toHaveBeenCalled()
    expect(bridge.pendingCallIds()).toEqual([])

    const accepted = client.callTool({ name: 'bash', arguments: { command: 'git status', description: 'Show status' } }, undefined, { timeout: 5000 })
    await vi.waitFor(() => expect(parked).toHaveBeenCalledTimes(1))
    await bridge.deliverResults([{ callId: bridge.pendingCallIds()[0]!, text: 'ok', isError: false }])
    expect((await accepted).isError).toBe(false)
  })
})
