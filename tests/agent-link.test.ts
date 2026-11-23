/**
 * Тестовый стенд рукопожатия ACP: официальный бинарник не запускается, используется внедрённый фальшивый двунаправленный поток (Web
 * TransformStream с перекрёстным соединением) для проверки формирования запроса initialize, связывания ответов,
 * параметров authenticate, сохранения сессии session/new, тайм-аутов, доставки уведомлений и семантики закрытия.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AnyMessage } from '@agentclientprotocol/sdk'
import { AgentLink, AGY_LINK_ERROR, AgentLinkError, OAUTH_PERSONAL_AUTH_METHOD, agentStreamFromSubprocess, boundedFrameStream, launchAcpAgent, officialAgentEnv } from '../src/protocol/agent-link.js'
import type { Stream } from '@agentclientprotocol/sdk'

/** Перекрёстное соединение Stream на стороне client и читающего/пишущего конца фальшивого агента. */
function fakePair(): {
  stream: Stream
  agentIn: ReadableStreamDefaultReader<AnyMessage>
  agentOut: WritableStreamDefaultWriter<AnyMessage>
} {
  const agentToClient = new TransformStream<AnyMessage, AnyMessage>()
  const clientToAgent = new TransformStream<AnyMessage, AnyMessage>()
  const stream: Stream = {
    writable: clientToAgent.writable,
    readable: agentToClient.readable,
  }
  return {
    stream,
    agentIn: clientToAgent.readable.getReader(),
    agentOut: agentToClient.writable.getWriter(),
  }
}

/** Представление сообщений на стороне фальшивого агента: method/id/params из AnyMessage сужаются по месту. */
type FakeAgentView = AnyMessage & { method?: string; params?: unknown; id?: string | number | null }

/** Входной насос фальшивого агента: для каждого полученного сообщения вызывается handler. */
function pumpAgent(
  pair: ReturnType<typeof fakePair>,
  handler: (message: FakeAgentView, reply: (response: AnyMessage) => Promise<void>) => void | Promise<void>,
): void {
  void (async () => {
    for (;;) {
      const { done, value } = await pair.agentIn.read()
      if (done) break
      await handler(value as FakeAgentView, (response) => pair.agentOut.write(response))
    }
  })()
}

afterEach(() => {
  vi.useRealTimers()
})

describe('Рукопожатие AgentLink', () => {
  it('Запрос initialize формируется корректно, ответ разбирается', async () => {
    const pair = fakePair()
    let seenMethod: string | undefined
    let seenParams: unknown
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        seenMethod = message.method
        seenParams = message.params
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1, agentCapabilities: {} } })
      }
    })
    const link = new AgentLink({ stream: pair.stream, clientInfo: { name: 'test-client', version: '0.0.1' } })
    link.start()
    const response = await link.initialize()
    expect(link.initialized).toBe(true)
    expect(response.protocolVersion).toBe(1)
    expect(seenMethod).toBe('initialize')
    expect(seenParams).toMatchObject({ protocolVersion: 1, clientInfo: { name: 'test-client', version: '0.0.1' } })
    await link.close()
  })

  it('Ответы на параллельные запросы сопоставляются по id', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      } else if (message.method === 'session/new') {
        // Ответ намеренно задерживается, чтобы нарушить порядок возврата относительно initialize.
        await new Promise((resolve) => setTimeout(resolve, 10))
        await reply({ jsonrpc: '2.0', id: message.id!, result: { sessionId: 'session-concurrent' } })
      } else if (message.method === 'session/list') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { sessions: [] } })
      }
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    const [authless, session] = await Promise.all([
      link.request('session/list', {}),
      link.newSession({ cwd: '/tmp', mcpServers: [] }),
    ])
    expect(session.sessionId).toBe('session-concurrent')
    expect(link.sessionId).toBe('session-concurrent')
    expect(authless).toBeDefined()
    await link.close()
  })

  it('authenticate по умолчанию передаёт id метода oauth-personal', async () => {
    const pair = fakePair()
    let seenAuthParams: unknown
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      } else if (message.method === 'authenticate') {
        seenAuthParams = message.params
        await reply({ jsonrpc: '2.0', id: message.id!, result: {} })
      }
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    await link.authenticate()
    expect(seenAuthParams).toEqual({ methodId: OAUTH_PERSONAL_AUTH_METHOD })
    await link.close()
  })

  it('До initialize вызов методов сессии даёт AGY_NOT_INITIALIZED', async () => {
    const pair = fakePair()
    const link = new AgentLink({ stream: pair.stream })
    await expect(link.newSession({ cwd: '/tmp', mcpServers: [] })).rejects.toMatchObject({
      code: AGY_LINK_ERROR.NOT_INITIALIZED,
    })
  })
})

describe('Тайм-ауты и отмена в AgentLink', () => {
  it('Если запись навсегда заблокирована backpressure, deadline всё равно завершает запрос и закрывает соединение', async () => {
    const link = new AgentLink({
      stream: { writable: new WritableStream({ write: () => new Promise(() => {}) }), readable: new ReadableStream() },
      requestTimeoutMs: 20, closeTimeoutMs: 20,
    })
    const result = await Promise.race([
      link.request('test', {}).then(() => 'unexpected', (error: AgentLinkError) => error.code),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 200)),
    ])
    expect(result).toBe(AGY_LINK_ERROR.REQUEST_TIMEOUT)
    expect(link.closed).toBe(true)
    await link.close()
  })

  it('При заблокированной записи abort срабатывает сразу; close не ждёт никогда не завершающийся нижележащий поток', async () => {
    const link = new AgentLink({
      stream: { writable: new WritableStream({ write: () => new Promise(() => {}) }), readable: new ReadableStream({ cancel: () => new Promise(() => {}) }) },
      requestTimeoutMs: 10_000, closeTimeoutMs: 20,
    })
    link.start()
    const controller = new AbortController()
    const pending = link.request('test', {}, { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: AGY_LINK_ERROR.REQUEST_TIMEOUT })
    expect(await Promise.race([link.close().then(() => 'closed'), new Promise((resolve) => setTimeout(() => resolve('hung'), 200))])).toBe('closed')
  })
  it('Тайм-аут рукопожатия даёт AGY_HANDSHAKE_TIMEOUT', async () => {
    const pair = fakePair()
    // Фальшивый агент не отвечает на initialize.
    pumpAgent(pair, () => undefined)
    const link = new AgentLink({ stream: pair.stream, handshakeTimeoutMs: 30 })
    link.start()
    await expect(link.initialize()).rejects.toMatchObject({ code: AGY_LINK_ERROR.HANDSHAKE_TIMEOUT })
    await link.close()
  })

  it('Тайм-аут обычного запроса даёт AGY_REQUEST_TIMEOUT', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      }
    })
    const link = new AgentLink({ stream: pair.stream, requestTimeoutMs: 30 })
    link.start()
    await link.initialize()
    await expect(link.request('session/list', {})).rejects.toMatchObject({ code: AGY_LINK_ERROR.REQUEST_TIMEOUT })
    await link.close()
  })

  it('authenticate использует отдельный authTimeoutMs и не обрезается тайм-аутом обычных запросов', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      }
      // authenticate намеренно не отвечает: сработать должен только authTimeoutMs.
    })
    const link = new AgentLink({ stream: pair.stream, requestTimeoutMs: 10, authTimeoutMs: 40 })
    link.start()
    await link.initialize()
    // Тайм-аут аутентификации имеет отдельный код: его повторяемость совсем иная, чем у обычного тайм-аута (повтор означает новый
    // spawn и повторный показ входа), и он должен различаться на верхнем уровне.
    await expect(link.authenticate()).rejects.toMatchObject({
      code: AGY_LINK_ERROR.AUTH_TIMEOUT,
      message: expect.stringContaining('40 мс'),
    })
    await link.close()
  })

  it('Без authTimeoutMs authenticate использует минутный лимит по умолчанию и не ограничивается коротким тайм-аутом обычных запросов', async () => {
    const pair = fakePair()
    let authSeen = false
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      } else if (message.method === 'authenticate') {
        authSeen = true // Не отвечает: ответа на аутентификацию нет.
      }
    })
    const link = new AgentLink({ stream: pair.stream, requestTimeoutMs: 30 })
    link.start()
    await link.initialize()
    const pending = link.authenticate()
    const settled = await Promise.race([
      pending.then(() => 'settled', () => 'settled'),
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 200)),
    ])
    expect(authSeen).toBe(true)
    // Тайм-аут обычного запроса (30ms) давно прошёл, а аутентификация всё ждёт → используется отдельный минутный лимит.
    expect(settled).toBe('pending')
    await link.close()
  })

  it('Внешний abort отклоняет запрос и отправляет $/cancel_request', async () => {
    const pair = fakePair()
    const cancelNotifications: unknown[] = []
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      } else if (message.method === '$/cancel_request') {
        cancelNotifications.push(message.params)
      }
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    const controller = new AbortController()
    const pending = link.request('session/prompt', { sessionId: 's', prompt: [] }, { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: AGY_LINK_ERROR.REQUEST_TIMEOUT })
    await vi.waitFor(() => expect(cancelNotifications).toEqual([{ requestId: 2 }]))
    await link.close()
  })
})

describe('Согласование возможностей AgentLink v1', () => {
  it.each([0, 2, undefined])('Отказ при несовпадающей или отсутствующей версии протокола %s', async (protocolVersion) => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion, agentCapabilities: {} } })
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await expect(link.initialize()).rejects.toMatchObject({ code: AGY_LINK_ERROR.INCOMPATIBLE_PROTOCOL })
    expect(link.initialized).toBe(false)
    await link.close()
  })

  it('Без объявленных mcpCapabilities http mcpServers пропускаются (именно так и работает официальный agy acp)', async () => {
    const pair = fakePair()
    const methods: string[] = []
    pumpAgent(pair, async (message, reply) => {
      methods.push(message.method!)
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1, agentCapabilities: {} } })
        return
      }
      await reply({ jsonrpc: '2.0', id: message.id!, result: { sessionId: 's-oauthless' } })
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    // ACP v1 не требует объявлять mcpCapabilities; трактовка «не объявлено» как «не поддерживается» сделала бы официальный
    // путь `agy acp` полностью непригодным, поэтому отказ только при явном http:false.
    const session = await link.newSession({ cwd: '/tmp', mcpServers: [{ type: 'http', name: 'tools', url: 'http://127.0.0.1:1/mcp', headers: [] }] })
    expect(session.sessionId).toBe('s-oauthless')
    expect(methods).toEqual(['initialize', 'session/new'])
    // Послабление объявления возможностей касается только MCP: без объявленной поддержки изображений запрос по-прежнему отклоняется до отправки.
    await expect(link.prompt({ sessionId: 'test', prompt: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }] })).rejects.toMatchObject({ code: AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY })
    await link.close()
  })

  it('Если сервер явно объявил отсутствие поддержки HTTP MCP, отказ выдаётся до отправки запроса', async () => {
    const pair = fakePair()
    const methods: string[] = []
    pumpAgent(pair, async (message, reply) => {
      methods.push(message.method!)
      await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: false } } } })
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    await expect(link.newSession({ cwd: '/tmp', mcpServers: [{ type: 'http', name: 'tools', url: 'http://127.0.0.1:1/mcp', headers: [] }] })).rejects.toMatchObject({ code: AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY })
    expect(methods).toEqual(['initialize'])
    await link.close()
  })
})

describe('События и сессии AgentLink', () => {
  it('Уведомление session/update доставляется зарегистрированному обработчику', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
        await pair.agentOut.write({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } },
        })
      }
    })
    const updates: unknown[] = []
    const link = new AgentLink({ stream: pair.stream, handlers: { onSessionUpdate: (n) => void updates.push(n) } })
    link.start()
    await link.initialize()
    await vi.waitFor(() => expect(updates.length).toBe(1))
    expect(updates[0]).toMatchObject({ sessionId: 's1' })
    await link.close()
  })

  it('Немаршрутизируемый повреждённый кадр только логируется и отбрасывается, соединение и текущие запросы не страдают', async () => {
    const pair = fakePair()
    const violations: string[] = []
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
        // Ошибка противоположной стороны: кадр без method и не являющийся допустимым ответом.
        await pair.agentOut.write({ jsonrpc: '2.0', id: 999, nonsense: true } as unknown as AnyMessage)
        await pair.agentOut.write({ jsonrpc: '2.0' } as unknown as AnyMessage)
        return
      }
      if (message.method === 'session/list') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { sessions: [] } })
      }
    })
    const link = new AgentLink({
      stream: pair.stream,
      requestTimeoutMs: 2_000,
      handlers: { onProtocolViolation: (detail) => void violations.push(detail) },
    })
    link.start()
    await link.initialize()
    // Соединение живо: обычный запрос после повреждённого кадра выполняется как обычно.
    await expect(link.request('session/list', {})).resolves.toMatchObject({ sessions: [] })
    expect(link.closed).toBe(false)
    await vi.waitFor(() => expect(violations).toHaveLength(2))
    expect(violations[0]).toContain('Немаршрутизируемое сообщение JSON-RPC')
    await link.close()
  })

  it('Ошибка в самом обработчике логирования не закрывает соединение', async () => {
    // Обработчик приходит из adapter; если его ошибка не изолирована, она через насос сообщений убивает всё соединение,
    // сводя на нет исправление «один повреждённый кадр не убивает соединение».
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
        await pair.agentOut.write({ jsonrpc: '2.0' } as unknown as AnyMessage)
        return
      }
      if (message.method === 'session/list') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { sessions: [] } })
      }
    })
    const link = new AgentLink({
      stream: pair.stream,
      requestTimeoutMs: 2_000,
      handlers: { onProtocolViolation: () => { throw new Error('Сбой записи журнала') } },
    })
    link.start()
    await link.initialize()
    await expect(link.request('session/list', {})).resolves.toMatchObject({ sessions: [] })
    expect(link.closed).toBe(false)
    await link.close()
  })

  it('Некорректный по форме ответ сразу отклоняет соответствующий запрос как нарушение протокола, без пустого ожидания тайм-аута', async () => {
    // Кадр с id, но без result и без error, попавший в текущий запрос, должен сразу приводить к сбою:
    // простой отброс заставит этот запрос ждать requestTimeoutMs (по умолчанию 30s) до тайм-аута.
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
        return
      }
      if (message.method === 'session/list') {
        // Ошибка противоположной стороны: в ответе только id, без result/error.
        await pair.agentOut.write({ jsonrpc: '2.0', id: message.id } as unknown as AnyMessage)
      }
    })
    // Тайм-аут задан очень длинным: если бы срабатывал путь тайм-аута, тест заметно зависал бы вместо сбоя.
    const link = new AgentLink({ stream: pair.stream, requestTimeoutMs: 30_000 })
    link.start()
    await link.initialize()
    await expect(link.request('session/list', {})).rejects.toMatchObject({ code: AGY_LINK_ERROR.PROTOCOL_VIOLATION })
    expect(link.closed).toBe(false)
    await link.close()
  })

  it('session/cancel отправляется уведомлением без id', async () => {
    const pair = fakePair()
    const notifications: AnyMessage[] = []
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      } else if (message.method === 'session/cancel') {
        notifications.push(message)
      }
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    await link.cancel('s-9')
    await vi.waitFor(() => expect(notifications.length).toBe(1))
    expect(notifications[0]).toMatchObject({ method: 'session/cancel', params: { sessionId: 's-9' } })
    expect(notifications[0]).not.toHaveProperty('id')
    await link.close()
  })

  it('Входящий session/request_permission передаётся обработчику для ответа', async () => {
    const pair = fakePair()
    let permissionOutcome: unknown
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
        // Фальшивый агент сам инициирует запрос прав и ждёт ответа client (его даёт handler).
        await pair.agentOut.write({
          jsonrpc: '2.0',
          id: 'perm-1',
          method: 'session/request_permission',
          params: { sessionId: 's1', toolCall: { toolCallId: 't1' }, options: [{ optionId: 'opt-1', name: 'Allow', kind: 'allow_once' }] },
        })
      } else if (message.method === 'session/prompt') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { stopReason: 'end_turn' } })
      } else if (message.id === 'perm-1' && !('method' in message)) {
        permissionOutcome = message
      }
    })
    const link = new AgentLink({
      stream: pair.stream,
      handlers: {
        onRequestPermission: () => ({ outcome: { outcome: 'selected', optionId: 'opt-1' } }),
      },
    })
    link.start()
    await link.initialize()
    await link.request('session/prompt', { sessionId: 's1', prompt: [] })
    await vi.waitFor(() => expect(permissionOutcome).toBeDefined())
    expect(permissionOutcome).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'opt-1' } } })
    await link.close()
  })

  it('JSON-RPC error с той стороны отображается как AGY_AGENT_REFUSED', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      } else if (message.method === 'session/new') {
        await reply({ jsonrpc: '2.0', id: message.id!, error: { code: -32000, message: 'auth required' } })
      }
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    const caught: unknown = await link.newSession({ cwd: '/tmp', mcpServers: [] }).then(
      () => null,
      (e: unknown) => e,
    )
    const error = caught as AgentLinkError
    expect(caught).toBeInstanceOf(AgentLinkError)
    expect(error.code).toBe(AGY_LINK_ERROR.AGENT_REFUSED)
    expect(error.jsonRpc?.code).toBe(-32000)
    await link.close()
  })

  it('При сбое session/new добавляется диагностический текст, код ошибки и детали JSON-RPC не меняются; без диагностики сообщение прежнее', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      } else if (message.method === 'session/new') {
        await reply({ jsonrpc: '2.0', id: message.id!, error: { code: -32603, message: 'Internal error' } })
      }
    })
    let detail: string | undefined = "PermissionError: [Errno 13] Permission denied: '…/localharness_external'"
    const link = new AgentLink({ stream: pair.stream, diagnostics: () => detail })
    link.start()
    await link.initialize()
    const withDetail = await link.newSession({ cwd: '/tmp', mcpServers: [] }).then(() => null, (e: unknown) => e) as AgentLinkError
    expect(withDetail).toBeInstanceOf(AgentLinkError)
    expect(withDetail.code).toBe(AGY_LINK_ERROR.AGENT_REFUSED)
    expect(withDetail.jsonRpc?.code).toBe(-32603)
    expect(withDetail.message).toContain('Internal error')
    expect(withDetail.message).toContain('(диагностика: PermissionError: [Errno 13]')
    expect(withDetail.jsonRpc).toEqual({ code: -32603, message: 'Internal error' })
    expect(withDetail.cause).toBeInstanceOf(AgentLinkError)
    const original = withDetail.cause as AgentLinkError
    detail = '   '
    const plain = await link.newSession({ cwd: '/tmp', mcpServers: [] }).then(() => null, (e: unknown) => e) as AgentLinkError
    expect(plain.message).toBe(original.message)
    await link.close()
  })

  it('Ошибка в обработчике диагностики не меняет исходную ошибку — она выбрасывается как есть', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      } else if (message.method === 'session/new') {
        await reply({ jsonrpc: '2.0', id: message.id!, error: { code: -32603, message: 'Internal error' } })
      }
    })
    const link = new AgentLink({ stream: pair.stream, diagnostics: () => { throw new Error('stderr unavailable') } })
    link.start()
    await link.initialize()
    const error = await link.newSession({ cwd: '/tmp', mcpServers: [] }).then(() => null, (e: unknown) => e) as AgentLinkError
    expect(error).toBeInstanceOf(AgentLinkError)
    expect(error.code).toBe(AGY_LINK_ERROR.AGENT_REFUSED)
    expect(error.message).not.toContain('Диагностика')
    expect(error.cause).not.toBeInstanceOf(AgentLinkError)
    await link.close()
  })

  it('При прерывании session/new вызывающей стороной диагностика не добавляется', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
    })
    const link = new AgentLink({ stream: pair.stream, diagnostics: () => 'stderr tail' })
    link.start()
    await link.initialize()
    const controller = new AbortController()
    const pending = link.newSession({ cwd: '/tmp', mcpServers: [] }, { signal: controller.signal }).then(() => null, (e: unknown) => e)
    controller.abort(new Error('user cancelled'))
    const error = await pending as Error
    expect(error).toBeInstanceOf(Error)
    expect(error.message).not.toContain('Диагностика')
    await link.close()
  })
})

describe('Семантика закрытия AgentLink', () => {
  it('После close текущие запросы отклоняются как AGY_LINK_CLOSED', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      }
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    const pending = link.request('session/list', {})
    await link.close()
    await expect(pending).rejects.toMatchObject({ code: AGY_LINK_ERROR.LINK_CLOSED })
    await expect(link.request('session/list', {})).rejects.toMatchObject({ code: AGY_LINK_ERROR.LINK_CLOSED })
  })

  it('agentStreamFromSubprocess при неполном stdio выбрасывает AGY_LAUNCH_FAILED', () => {
    expect(() => agentStreamFromSubprocess({ stdin: undefined, stdout: undefined, stderr: undefined, control: undefined, collected: {}, done: Promise.resolve({ exitCode: 0, signal: null }), terminate: () => undefined, waitForExit: async () => true } as never)).toThrowError(
      expect.objectContaining({ code: AGY_LINK_ERROR.LAUNCH_FAILED }),
    )
  })
})

describe('launchAcpAgent', () => {
  it('По умолчанию cwd и PATH указывают на каталог официального бинарника', () => {
    const specs: unknown[] = []
    const subprocess = {
      spawn: (spec: unknown) => {
        specs.push(spec)
        return {
          stdin: undefined,
          stdout: undefined,
          collected: {},
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate: () => undefined,
        }
      },
    }
    const exe = process.platform === 'win32' ? 'D:\\cache\\agy_acp_server.exe' : '/cache/agy_acp_server.exe'
    launchAcpAgent(subprocess as never, { executable: exe, tmpDir: 'D:\\tmp\\agy' })
    expect(specs).toHaveLength(1)
    const spec = specs[0] as { cwd: string; env: { PATH: string; TEMP: string; TMP: string }; argv: string[] }
    expect(spec.argv[0]).toBe(exe)
    expect(spec.cwd.toLowerCase()).toBe(process.platform === 'win32' ? 'd:\\cache' : '/cache')
    expect(spec.env.PATH.toLowerCase().startsWith(spec.cwd.toLowerCase())).toBe(true)
    expect(spec.env.TEMP).toBe('D:\\tmp\\agy')
    expect(spec.env.TMP).toBe('D:\\tmp\\agy')
  })

  it('officialAgentEnv принудительно задаёт записываемые TEMP/TMP для PyInstaller', () => {
    const env = officialAgentEnv({
      binaryDir: 'D:\\bin',
      tmpDir: 'D:\\tmp\\agy',
      parent: { PATH: 'C:\\Windows\\System32', USERPROFILE: 'C:\\Users\\x', SystemRoot: 'C:\\Windows' },
    })
    expect(env.TEMP).toBe('D:\\tmp\\agy')
    expect(env.TMP).toBe('D:\\tmp\\agy')
    expect(env.TMPDIR).toBe('D:\\tmp\\agy')
    expect(env.USERPROFILE).toBe('C:\\Users\\x')
    expect(env.SystemRoot).toBe('C:\\Windows')
  })

  it('Без настроенного прокси officialAgentEnv не вставляет переменные *_PROXY', () => {
    const env = officialAgentEnv({ binaryDir: 'D:\\bin', tmpDir: 'D:\\tmp\\agy', parent: {} })
    expect(Object.keys(env).filter((key) => key.toLowerCase().includes('proxy'))).toEqual([])
  })

  it('officialAgentEnv пишет прокси в обе регистровые формы переменных, loopback всегда обходится', () => {
    const env = officialAgentEnv({
      binaryDir: 'D:\\bin',
      tmpDir: 'D:\\tmp\\agy',
      proxy: { url: '127.0.0.1:7890' },
      parent: { HTTP_PROXY: 'http://stale:1' },
    })
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(env.https_proxy).toBe('http://127.0.0.1:7890')
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1')
    expect(env.TEMP).toBe('D:\\tmp\\agy')
  })

  it('launchAcpAgent передаёт прокси в env дочернего процесса', () => {
    const specs: unknown[] = []
    const subprocess = {
      spawn: (spec: unknown) => {
        specs.push(spec)
        return { stdin: {}, stdout: {}, collected: { stderr: { readFrom: () => ({ text: '' }) } }, terminate: () => undefined }
      },
    }
    launchAcpAgent(subprocess as never, {
      executable: process.platform === 'win32' ? 'D:\\cache\\agy_acp_server.exe' : '/cache/agy_acp_server.exe',
      tmpDir: 'D:\\tmp\\agy',
      proxy: { url: 'http://127.0.0.1:7890', bypass: '10.0.0.0/8' },
    })
    const spec = specs[0] as { env: Record<string, string> }
    expect(spec.env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(spec.env.NO_PROXY).toBe('10.0.0.0/8,localhost,127.0.0.1,::1')
  })

  it('При некорректном адресе прокси launchAcpAgent выбрасывает ошибку на месте, без spawn', () => {
    let spawned = false
    const subprocess = {
      spawn: () => {
        spawned = true
        return { stdin: {}, stdout: {}, terminate: () => undefined }
      },
    }
    expect(() => launchAcpAgent(subprocess as never, {
      executable: process.platform === 'win32' ? 'D:\\cache\\agy_acp_server.exe' : '/cache/agy_acp_server.exe',
      tmpDir: 'D:\\tmp\\agy',
      proxy: { url: 'ftp://127.0.0.1:21' },
    })).toThrow()
    expect(spawned).toBe(false)
  })
})

describe('Сбой записи запроса AgentLink', () => {
  it('При сбое записи незавершённые запросы очищаются без unhandled rejection', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    const stream: Stream = {
      writable: new WritableStream<AnyMessage>({
        write() {
          throw new Error('pipe broken')
        },
      }),
      readable: new ReadableStream<AnyMessage>({ start() { /* никогда не выдаёт */ } }),
    }
    const link = new AgentLink({ stream, requestTimeoutMs: 30 })
    link.start()
    try {
      await expect(link.request('session/list', {})).rejects.toThrow('pipe broken')
      // Ждём дольше requestTimeoutMs: до исправления эту pending-запись никто не забирал, и по истечении таймера
      // отклонялся promise, который никто не ждёт (поведение Node по умолчанию — завершение процесса).
      await new Promise((resolve) => setTimeout(resolve, 120))
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await link.close()
    }
    expect(unhandled).toEqual([])
  })
})

describe('Предел одного кадра ACP', () => {
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
  const sourceOf = (...chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    })
  const readAll = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let text = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return text
      text += decoder.decode(value, { stream: true })
    }
  }

  it('Перевод строки сбрасывает счётчик кадра: склейка нескольких кадров не считается превышением', async () => {
    const stream = boundedFrameStream(sourceOf(encode('{"a":1}\n{"b":2}\n')), 8)
    expect(await readAll(stream)).toBe('{"a":1}\n{"b":2}\n')
  })

  it('Если один chunk сразу превышает предел, выдаётся нарушение протокола, а не неограниченная буферизация', async () => {
    const stream = boundedFrameStream(sourceOf(encode('x'.repeat(12))), 8)
    const failure = await stream.getReader().read().catch((cause: unknown) => cause)
    expect(failure).toBeInstanceOf(AgentLinkError)
    expect((failure as AgentLinkError).code).toBe(AGY_LINK_ERROR.PROTOCOL_VIOLATION)
    expect((failure as Error).message).toContain('Кадр ACP превысил предел')
  })

  it('Один кадр, накопленный по разным chunk, тоже приводит к отказу', async () => {
    const stream = boundedFrameStream(sourceOf(encode('x'.repeat(6)), encode('y'.repeat(6))), 8)
    const reader = stream.getReader()
    await reader.read()
    const failure = await reader.read().catch((cause: unknown) => cause)
    expect((failure as AgentLinkError).code).toBe(AGY_LINK_ERROR.PROTOCOL_VIOLATION)
  })
})
