/**
 * Регрессионные тесты многосессионности приватного loopback-моста MCP (оригинальные).
 *
 * Покрывает B2: каждый ACP `session/new` заставляет агента создавать новое соединение MCP, поэтому мост должен
 * обслуживать несколько сессий MCP одновременно, а не только первый initialize. Везде настоящая
 * HTTP-точка 127.0.0.1 + официальные Client/Transport из SDK, без единого дочернего процесса.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import {
  AGY_BRIDGE_ERROR,
  BRIDGE_AUTH_HEADER,
  BRIDGE_MCP_SERVER_NAME,
  BRIDGE_SESSION_HEADER,
  matchesBridgeToken,
  McpToolBridge,
} from '../src/bridge/mcp-bridge.js'

const TOOLS: ToolSchema[] = [
  {
    name: 'read_file',
    description: 'Прочитай один файл на хосте',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
]

interface Endpoint {
  url: string
  headers: Record<string, string>
}

/** Форма MCP server типа http, регистрируемого ACP session/new (сужается по данным SDK в рантайме). */
interface HttpMcpRegistration {
  type: string
  url: string
  headers: Array<{ name: string; value: string }>
}

const bridges: McpToolBridge[] = []
const clients: Client[] = []

afterEach(async () => {
  while (clients.length > 0) await clients.pop()?.close().catch(() => undefined)
  while (bridges.length > 0) await bridges.pop()?.close()
})

function makeBridge(): McpToolBridge {
  const bridge = new McpToolBridge()
  bridge.publishTools(TOOLS)
  bridges.push(bridge)
  return bridge
}

/** Достаёт loopback-точку моста и заголовок аутентификации (то же, что ACP session/new регистрирует для агента). */
function endpointOf(bridge: McpToolBridge): Endpoint {
  const registration = bridge.acpRegistration()[0] as HttpMcpRegistration | undefined
  if (!registration || registration.type !== 'http') throw new Error('Мост не зарегистрировал MCP server типа http')
  return {
    url: registration.url,
    headers: Object.fromEntries(registration.headers.map((header) => [header.name, header.value])),
  }
}

/** Подключается к точке моста от имени агента (каждый Client — отдельная сессия MCP). */
async function connectClient(endpoint: Endpoint, name: string): Promise<Client> {
  const client = new Client({ name, version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), {
    requestInit: { headers: endpoint.headers },
  }))
  clients.push(client)
  return client
}

/** Извлекает текст результата MCP tool (тип возврата callTool — объединение, в тестах сужается по месту). */
function textOf(result: unknown): string | undefined {
  const content = (result as { content?: Array<{ text?: string }> }).content
  return content?.[0]?.text
}

describe('Изоляция сессий в мосте MCP', () => {
  it('Неизвестный или отозванный вызов инструмента сразу отклоняется без park', async () => {
    const bridge = makeBridge()
    await bridge.start()
    const client = await connectClient(endpointOf(bridge), 'catalog-check')
    const parked = vi.fn()
    bridge.onParked(parked)
    // Тайм-аут нужен лишь для быстрого сбоя старой реализации без проверки белого списка и не является условием успеха.
    const unknown = await client.callTool({ name: 'not_published', arguments: {} }, undefined, { timeout: 150 })
    expect(unknown.isError).toBe(true)
    expect(textOf(unknown)).toContain(AGY_BRIDGE_ERROR.UNKNOWN_TOOL)
    bridge.publishTools([])
    const revoked = await client.callTool({ name: 'read_file', arguments: { path: 'x' } }, undefined, { timeout: 150 })
    expect(revoked.isError).toBe(true)
    expect(parked).not.toHaveBeenCalled()
    expect(bridge.pendingCallIds()).toEqual([])
  })

  it('После смены хода старый канал не может доставить вызов в новый ход, и учётные данные ротируются', async () => {
    const bridge = makeBridge()
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
    await bridge.attach(serverSide)
    const client = new Client({ name: 'old-round', version: '0.0.0' })
    clients.push(client)
    await client.connect(clientSide)
    const previousToken = bridge.token
    expect((await client.listTools()).tools).toHaveLength(1)
    bridge.beginRound(TOOLS)
    expect(bridge.token).not.toBe(previousToken)
    expect((await client.listTools()).tools).toEqual([])
    const result = await client.callTool({ name: 'read_file', arguments: { path: 'old.txt' } })
    expect(result.isError).toBe(true)
    expect(bridge.pendingCallIds()).toEqual([])
  })

  it('Два независимых MCP Client подключаются и инициализируются на одной точке моста, обратные передачи не пересекаются', async () => {
    const bridge = makeBridge()
    await bridge.start()
    const endpoint = endpointOf(bridge)

    const first = await connectClient(endpoint, 'agent-session-1')
    // Старая реализация: initialize второго Client упирался в единственный stateful transport и получал
    // 400 "Server already initialized", а здесь это должно проходить.
    const second = await connectClient(endpoint, 'agent-session-2')

    expect((await first.listTools()).tools.map((tool) => tool.name)).toEqual(['read_file'])
    expect((await second.listTools()).tools.map((tool) => tool.name)).toEqual(['read_file'])
    // Оба соединения проходят рукопожатие, и имя сервера у них из одного моста.
    expect(first.getServerVersion()?.name).toBe(BRIDGE_MCP_SERVER_NAME)
    expect(second.getServerVersion()?.name).toBe(BRIDGE_MCP_SERVER_NAME)

    let firstSettled: string | undefined
    let secondSettled: string | undefined
    const firstCall = first.callTool({ name: 'read_file', arguments: { path: 'first.txt' } })
    void firstCall.then((result) => { firstSettled = textOf(result) }, () => undefined)
    await vi.waitFor(() => expect(bridge.pendingCallIds()).toHaveLength(1))
    const secondCall = second.callTool({ name: 'read_file', arguments: { path: 'second.txt' } })
    void secondCall.then((result) => { secondSettled = textOf(result) }, () => undefined)
    await vi.waitFor(() => expect(bridge.pendingCallIds()).toHaveLength(2))

    const [firstId, secondId] = bridge.pendingCallIds() as [string, string]
    expect(firstId).not.toBe(secondId)

    await bridge.deliverResults([{ callId: firstId, text: 'Результат первой сессии', isError: false }])
    await vi.waitFor(() => expect(firstSettled).toBe('Результат первой сессии'))
    // Обратная передача рассчитывает только вызов своей сессии, другая остаётся в park.
    expect(secondSettled).toBeUndefined()
    expect(bridge.pendingCallIds()).toEqual([secondId])

    await bridge.deliverResults([{ callId: secondId, text: 'Результат второй сессии', isError: false }])
    await vi.waitFor(() => expect(secondSettled).toBe('Результат второй сессии'))
    expect(bridge.pendingCallIds()).toEqual([])
  })

  it('После DELETE первой сессии вторая не страдает, старый session id отклоняется', async () => {
    const bridge = makeBridge()
    await bridge.start()
    const endpoint = endpointOf(bridge)

    const first = await connectClient(endpoint, 'agent-session-1')
    const second = await connectClient(endpoint, 'agent-session-2')
    const firstSessionId = (first.transport as StreamableHTTPClientTransport).sessionId
    const secondSessionId = (second.transport as StreamableHTTPClientTransport).sessionId
    expect(firstSessionId).toBeTruthy()
    expect(secondSessionId).toBeTruthy()
    // У каждой сессии отдельный transport (с собственным mcp-session-id).
    expect(firstSessionId).not.toBe(secondSessionId)

    const firstTransport = first.transport as StreamableHTTPClientTransport
    await firstTransport.terminateSession()
    await first.close()

    // Старый id сессии больше не принимается (по спецификации MCP возвращается 404), а очистка касается только его.
    const stale = await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        ...endpoint.headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        [BRIDGE_SESSION_HEADER]: firstSessionId as string,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(stale.status).toBe(404)
    expect(await stale.text()).toContain(AGY_BRIDGE_ERROR.UNKNOWN_SESSION)

    // Вторая сессия продолжает работать: listTools и tools/call проходят по всей цепочке.
    expect((await second.listTools()).tools.map((tool) => tool.name)).toEqual(['read_file'])
    const call = second.callTool({ name: 'read_file', arguments: { path: 'still-works.txt' } })
    void call.catch(() => undefined)
    await vi.waitFor(() => expect(bridge.pendingCallIds()).toHaveLength(1))
    await bridge.deliverResults([{ callId: bridge.pendingCallIds()[0]!, text: 'Вторая сессия по-прежнему доступна', isError: false }])
    expect(textOf(await call)).toBe('Вторая сессия по-прежнему доступна')
  })

  it('close() моста закрывает все каналы сессий', async () => {
    const bridge = makeBridge()
    await bridge.start()
    const endpoint = endpointOf(bridge)
    const first = await connectClient(endpoint, 'agent-session-1')
    const second = await connectClient(endpoint, 'agent-session-2')

    await bridge.close()

    expect(bridge.listening).toBe(false)
    expect(bridge.acpRegistration()).toEqual([])
    await expect(fetch(endpoint.url, { method: 'POST', body: '{}', headers: endpoint.headers })).rejects.toThrow()
    await expect(first.listTools()).rejects.toThrow()
    await expect(second.listTools()).rejects.toThrow()
  })

  it('Повторный attach отклоняется, канал in-memory работает как обычно', async () => {
    const bridge = makeBridge()
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await bridge.attach(serverSide)
    expect(bridge.listening).toBe(true)
    await expect(bridge.attach(InMemoryTransport.createLinkedPair()[1]))
      .rejects.toThrow(AGY_BRIDGE_ERROR.ALREADY_ATTACHED)

    const client = new Client({ name: 'in-memory-client', version: '0.0.0' })
    await client.connect(clientSide)
    clients.push(client)
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['read_file'])
  })

  it('Без случайного token сессии не создаются', async () => {
    const bridge = makeBridge()
    await bridge.start()
    const endpoint = endpointOf(bridge)
    const unauthorized = await fetch(endpoint.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    expect(unauthorized.status).toBe(401)
    expect(await unauthorized.text()).toContain(AGY_BRIDGE_ERROR.UNAUTHORIZED)
    // После 401 сессия всё равно создаётся нормально (отказ не портит состояние моста).
    const client = await connectClient(endpoint, 'agent-session-1')
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['read_file'])
    expect(endpointOf(bridge).headers[BRIDGE_AUTH_HEADER]).toBe(`Bearer ${bridge.token}`)
    expect(BRIDGE_MCP_SERVER_NAME).toBe('dsh-tools')
  })

  it('При смене хода канал MCP-сессии предыдущего хода закрывается, старый session id отклоняется', async () => {
    const bridge = makeBridge()
    await bridge.start()
    const old = await connectClient(endpointOf(bridge), 'old-round')
    const oldSessionId = (old.transport as StreamableHTTPClientTransport).sessionId
    expect(oldSessionId).toBeTruthy()

    bridge.beginRound(TOOLS)
    const endpoint = endpointOf(bridge)
    // До исправления: канал снимался только в transport.onclose, и старые соединения накапливались по ходам.
    const stale = await fetch(endpoint.url, {
      method: 'POST',
      headers: {
        ...endpoint.headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        [BRIDGE_SESSION_HEADER]: oldSessionId as string,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(stale.status).toBe(404)
    expect(await stale.text()).toContain(AGY_BRIDGE_ERROR.UNKNOWN_SESSION)

    // Новый ход проходит рукопожатие и работает как обычно.
    const fresh = await connectClient(endpoint, 'new-round')
    expect((await fresh.listTools()).tools.map((tool) => tool.name)).toEqual(['read_file'])
  })

  it('Запрос без заголовка session и не initialize при сбое не оставляет канал сессии', async () => {
    const bridge = makeBridge()
    await bridge.start()
    const endpoint = endpointOf(bridge)
    const malformed = await fetch(endpoint.url, {
      method: 'POST',
      headers: { ...endpoint.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect(malformed.status).toBe(400)

    // Повреждённый запрос не портит мост: последующие нормальные initialize и перечисление инструментов работают.
    const client = await connectClient(endpoint, 'after-malformed')
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['read_file'])
    // HTTP-ошибка рантайма не отбрасывается молча (при здоровом состоянии должно быть undefined).
    expect(bridge.lastHttpError).toBeUndefined()
  })

  it('Заголовок Bearer сравнивается за постоянное время; несовпадение длины или содержимого и отсутствие заголовка всегда дают отказ', () => {
    const token = 'a'.repeat(64)
    expect(matchesBridgeToken(`Bearer ${token}`, token)).toBe(true)
    // Отсутствие заголовка, дублированный заголовок (массив), верный префикс с иным значением и другая длина — всё отклоняется.
    expect(matchesBridgeToken(undefined, token)).toBe(false)
    expect(matchesBridgeToken([`Bearer ${token}`], token)).toBe(false)
    expect(matchesBridgeToken(`Bearer ${'b'.repeat(64)}`, token)).toBe(false)
    expect(matchesBridgeToken(`Bearer ${'a'.repeat(63)}`, token)).toBe(false)
    expect(matchesBridgeToken(token, token)).toBe(false)
    // Пропускать только из-за совпадения префикса нельзя (старая реализация использовала строгое равенство; здесь защита от отката к startsWith и подобному).
    expect(matchesBridgeToken(`Bearer ${token}x`, token)).toBe(false)
  })
})
