/**
 * Внутрипроцессный фальшивый ACP agent (тестовый стенд, не продуктовый код).
 *
 * Тот же приём, что в tests/agent-link.test.ts: два перекрёстных TransformStream образуют
 * двунаправленный канал JSON-RPC, внедряемый в AgentLink; **реальный официальный бинарник не запускается,
 * child_process не затрагивается**. Стенд дополнительно даёт:
 * - ответчики, регистрируемые по методу (возвращаемое значение — JSON-RPC result; при NO_REPLY запрос
 *   зависает и отвечается тестом вручную);
 * - запросы agent → client (для session/request_permission и неожиданных нативных запросов);
 * - записи клиентских запросов и уведомлений для проверок.
 *
 * При создании можно внедрить внешний двунаправленный поток сообщений (например, преобразованный из байтового канала фальшивого subprocess),
 * по умолчанию строится собственная внутренняя пара каналов.
 */
import type { AnyMessage, JsonRpcId, Stream } from '@agentclientprotocol/sdk'

/** Ответчик, возвращающий этот символ, означает «на этот раз без автоматического ответа». */
export const NO_REPLY = Symbol('no-reply')

type AnyMessageView = AnyMessage & { method?: string; params?: unknown; id?: JsonRpcId | null }

export interface RecordedRequest {
  id: JsonRpcId
  method: string
  params: Record<string, unknown>
}

export type RequestHandler = (params: Record<string, unknown>) => unknown | Promise<unknown>

export class FakeAcpAgent {
  /** Двунаправленный поток, внедряемый в AgentLink. */
  readonly stream: Stream
  /** Записи запросов client → agent (в порядке поступления). */
  readonly requests: RecordedRequest[] = []
  /** Записи уведомлений client → agent (в порядке поступления). */
  readonly notifications: Array<{ method: string; params: Record<string, unknown> }> = []
  /** id клиентских запросов без ответа. */
  readonly unanswered = new Set<JsonRpcId>()

  #reader: ReadableStreamDefaultReader<AnyMessage>
  #writer: WritableStreamDefaultWriter<AnyMessage>
  #handlers = new Map<string, RequestHandler>()
  #clientRequestSeq = 1
  #clientCallWaiters = new Map<JsonRpcId, (message: AnyMessageView) => void>()

  constructor(stream?: Stream) {
    if (stream) {
      this.stream = stream
      this.#reader = stream.readable.getReader()
      this.#writer = stream.writable.getWriter()
    } else {
      const agentToClient = new TransformStream<AnyMessage, AnyMessage>()
      const clientToAgent = new TransformStream<AnyMessage, AnyMessage>()
      this.stream = { writable: clientToAgent.writable, readable: agentToClient.readable }
      this.#reader = clientToAgent.readable.getReader()
      this.#writer = agentToClient.writable.getWriter()
    }
    void this.#pump()
  }

  /** Регистрирует автоматический ответчик для метода запроса client → agent. */
  on(method: string, handler: RequestHandler): this {
    this.#handlers.set(method, handler)
    return this
  }

  /** Возвращает все полученные запросы метода. */
  requestsFor(method: string): RecordedRequest[] {
    return this.requests.filter((request) => request.method === method)
  }

  /** Возвращает полученные уведомления метода. */
  notificationsFor(method: string): Array<{ method: string; params: Record<string, unknown> }> {
    return this.notifications.filter((notification) => notification.method === method)
  }

  /** Вручную отвечает на index-й запрос метода. */
  async reply(method: string, result: unknown, index = 0): Promise<void> {
    const request = this.requestsFor(method)[index]
    if (!request) throw new Error(`Фальшивый агент не получил запрос ${method} (index=${index})`)
    this.unanswered.delete(request.id)
    await this.#write({ jsonrpc: '2.0', id: request.id, result })
  }

  /** Отвечает JSON-RPC error на index-й запрос метода. */
  async replyError(method: string, error: { code: number; message: string }, index = 0): Promise<void> {
    const request = this.requestsFor(method)[index]
    if (!request) throw new Error(`Фальшивый агент не получил запрос ${method} (index=${index})`)
    this.unanswered.delete(request.id)
    await this.#write({ jsonrpc: '2.0', id: request.id, error })
  }

  /** Сам отправляет уведомление client (например, session/update). */
  async notify(method: string, params: Record<string, unknown>): Promise<void> {
    await this.#write({ jsonrpc: '2.0', method, params })
  }

  /** Сам инициирует запрос agent → client и ждёт ответа client. */
  async callClient(method: string, params: Record<string, unknown>, timeoutMs = 2_000): Promise<AnyMessageView> {
    const id: JsonRpcId = `agent-req-${this.#clientRequestSeq++}`
    const waiter = new Promise<AnyMessageView>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#clientCallWaiters.delete(id)
        reject(new Error(`Инициированный фальшивым агентом ${method} ждёт ответа client до тайм-аута`))
      }, timeoutMs)
      this.#clientCallWaiters.set(id, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
    })
    await this.#write({ jsonrpc: '2.0', id, method, params })
    return waiter
  }

  async #write(message: AnyMessage): Promise<void> {
    await this.#writer.write(message)
  }

  async #pump(): Promise<void> {
    for (;;) {
      const { done, value } = await this.#reader.read()
      if (done) return
      const message = value as AnyMessageView
      if ('method' in message && message.id !== undefined && message.id !== null) {
        const record: RecordedRequest = {
          id: message.id,
          method: message.method ?? '',
          params: (message.params ?? {}) as Record<string, unknown>,
        }
        this.requests.push(record)
        this.unanswered.add(record.id)
        const handler = this.#handlers.get(record.method)
        if (!handler) continue
        void Promise.resolve().then(() => handler(record.params)).then(
          (result) => {
            if (result === NO_REPLY) return
            if (!this.unanswered.has(record.id)) return
            this.unanswered.delete(record.id)
            void this.#write({ jsonrpc: '2.0', id: record.id, result })
          },
          (error: unknown) => {
            if (!this.unanswered.has(record.id)) return
            this.unanswered.delete(record.id)
            void this.#write({
              jsonrpc: '2.0',
              id: record.id,
              error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
            })
          },
        )
        continue
      }
      if ('method' in message) {
        this.notifications.push({
          method: message.method ?? '',
          params: (message.params ?? {}) as Record<string, unknown>,
        })
        continue
      }
      const id = 'id' in message ? message.id : undefined
      if (id === undefined || id === null) continue
      const waiter = this.#clientCallWaiters.get(id)
      if (!waiter) continue
      this.#clientCallWaiters.delete(id)
      waiter(message)
    }
  }
}
