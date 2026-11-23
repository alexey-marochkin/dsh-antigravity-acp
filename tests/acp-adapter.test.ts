/**
 * Протокольные тесты Antigravity ACP adapter: внутрипроцессный фальшивый ACP agent (tests/helpers/
 * fake-acp-agent.ts) + настоящий loopback-мост MCP; официальный бинарник не запускается,
 * child_process не затрагивается. Проверки охватывают каталог моделей, последовательность StreamChunk, reasoning, неподдерживаемые элементы,
 * abort, park/продолжение инструментов, отказ в правах, отказ в нативной активности и пересборку prompt.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  resolveRetryPolicy,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { RequestMessage, StreamChunk, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { AdapterRequestOptions } from '../src/adapter/request-options.js'
import type { ContentBlock, RequestPermissionRequest, SessionConfigOption } from '@agentclientprotocol/sdk'
import { AntigravityAcpAdapter, AGY_PROVIDER_ID, AGY_PLACEHOLDER_MODEL_ID, AGY_ADAPTER_ERROR } from '../src/adapter/antigravity-adapter.js'
import type { ModelOverride } from '../src/settings.js'
import type { AdapterLog, AntigravityAcpAdapterOptions } from '../src/adapter/antigravity-adapter.js'
import type { ImageReader } from '../src/adapter/image-content.js'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { SessionMapStore } from '../src/runtime/session-map.js'
import type { SessionMapEntry } from '../src/runtime/session-map.js'
import { outputHash, prefixHash, routeFingerprint } from '../src/adapter/session-reuse.js'
import { AGY_TURN_ERROR } from '../src/adapter/prompt-turn.js'
import { AGY_BRIDGE_ERROR } from '../src/bridge/mcp-bridge.js'
import { AgentLink, AGY_LINK_ERROR } from '../src/protocol/agent-link.js'
import { AGY_CLIENT_CAPABILITIES } from '../src/index.js'
import { parsePromptTranscript } from '../src/adapter/prompt-transcript.js'
import { FakeAcpAgent, NO_REPLY } from './helpers/fake-acp-agent.js'

/** Конфигурация сессии, объявляемая фальшивым агентом: один boolean + один model select. */
const MODEL_CONFIG_OPTIONS: SessionConfigOption[] = [
  { id: 'thought', type: 'boolean', name: 'Deep Thinking', currentValue: false },
  {
    id: 'model',
    type: 'select',
    name: 'Model',
    category: 'model',
    currentValue: 'gemini-3-pro',
    options: [
      { value: 'gemini-3-pro', name: 'Gemini 3 Pro', description: 'Качество в приоритете' },
      { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
    ],
  },
]

const SESSION_1 = 'acp-session-1'
const SESSION_2 = 'acp-session-2'

const TOOLS: ToolSchema[] = [
  {
    name: 'read_file',
    description: 'Прочитай один файл на хосте',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
]

interface McpRegistration {
  type: string
  url: string
  headers: Array<{ name: string; value: string }>
}

interface Harness {
  agent: FakeAcpAgent
  adapter: AntigravityAcpAdapter
  currentAgent: () => FakeAcpAgent
  bridgeTeardown: () => Promise<void>
  recycles: () => number
  recycleAttempts: () => number
}

const teardowns: Array<() => Promise<void>> = []

afterEach(async () => {
  while (teardowns.length > 0) await teardowns.pop()?.()
  vi.restoreAllMocks()
})

/**
 * Собирает «фальшивый agent + adapter». initialize / authenticate / session/new /
 * session/set_config_option отвечает фальшивый агент, а session/prompt остаётся тестовому сценарию.
 */
function createHarness(
  options: {
    parkSettleMs?: number
    modelOverrides?: Record<string, ModelOverride>
    readSettings?: AntigravityAcpAdapterOptions['readSettings']
    log?: AdapterLog
    configOptions?: SessionConfigOption[] | null
    promptTimeoutMs?: number
    recycleFailure?: Error
    /** Сбой только при первом пересоздании: имитация «старый процесс ещё не завершился, выйдет позже». */
    recycleFailureOnce?: Error
    holdRecycle?: Promise<void>
    holdRecycleAttempts?: number[]
    onRecycleAttempt?: (count: number) => void
    loadCachedCatalog?: () => Promise<{ id: string; name: string; description?: string }[] | undefined>
    saveCatalog?: (models: readonly { id: string; name: string; description?: string }[]) => Promise<void> | void
    loadCliCatalog?: () => Promise<readonly { id: string; name: string }[]>
    readImage?: ImageReader
    canReadImages?: () => boolean
    imageCapability?: boolean
    onGetLink?: (purpose?: 'warmup') => void
    /** Переключатель переиспользования ACP-сессии (по умолчанию берётся значение adapter true). */
    reuseSessions?: boolean
    resumeSessions?: boolean
    sessionStore?: SessionMapStore
    loadSessionMap?: () => Promise<Record<string, SessionMapEntry>>
    saveSessionMap?: (entries: Record<string, SessionMapEntry>) => Promise<void> | void
    /** Объявляет ли фальшивый agent возможность loadSession. */
    loadSessionCapability?: boolean
    /** Заставляет n-й getLink сразу завершиться сбоем: имитация сбоя запуска, а не восстановления сессии. */
    failGetLinkOnce?: () => boolean
    keepProcessAfterCancel?: boolean
    cancelGraceMs?: number
    idleRecycleMs?: number
  } = {},
): Harness {
  let agent = new FakeAcpAgent()
  let recycles = 0
  let recycleFailedOnce = false
  let recycleAttempts = 0
  let configOptions: SessionConfigOption[] | null = options.configOptions === undefined ? MODEL_CONFIG_OPTIONS : options.configOptions
  let sessionSeq = 0

  const configureAgent = (): void => {
    agent.on('initialize', () => ({
      protocolVersion: 1,
      agentCapabilities: {
        promptCapabilities: { embeddedContext: false, image: options.imageCapability === true, audio: false },
        mcpCapabilities: { http: true },
        loadSession: options.loadSessionCapability === true,
      },
    }))
    agent.on('authenticate', () => ({}))
    agent.on('session/new', () => ({
      sessionId: sessionSeq++ === 0 ? SESSION_1 : SESSION_2,
      configOptions,
    }))
    agent.on('session/set_config_option', (params) => {
      configOptions = (configOptions ?? []).map((option) =>
        option.id === params.configId && option.type === 'select'
          ? { ...option, currentValue: params.value as string }
          : option)
      return { configOptions }
    })
    agent.on('session/prompt', () => NO_REPLY)
    agent.on('session/load', () => ({ configOptions }))
    agent.on('session/close', () => ({}))
  }
  configureAgent()

  let link: AgentLink | undefined
  let inflight: Promise<AgentLink> | undefined
  let bridgeTeardown: (() => Promise<void>) | undefined
  const adapter = new AntigravityAcpAdapter({
    modelOverrides: options.modelOverrides,
    readSettings: options.readSettings,
    getLink: async (handlers, _signal, purpose) => {
      options.onGetLink?.(purpose)
      if (options.failGetLinkOnce?.()) throw new Error('Не удалось запустить ACP')
      if (link) return link
      // Как и в производственном ensureAcpRuntime, single-flight: параллельные тесты проверяют adapter, а не борьбу фальшивого соединения за блокировку.
      inflight ??= (async () => {
        const created = new AgentLink({ stream: agent.stream, handlers, requestTimeoutMs: 5_000 })
        created.start()
        await created.initialize({ clientCapabilities: AGY_CLIENT_CAPABILITIES })
        await created.authenticate()
        link = created
        return created
      })()
      return inflight
    },
    recycleLink: async (old) => {
      recycleAttempts += 1
      options.onRecycleAttempt?.(recycleAttempts)
      if (options.holdRecycleAttempts?.includes(recycleAttempts)) await options.holdRecycle
      if (options.recycleFailure) throw options.recycleFailure
      if (options.recycleFailureOnce && !recycleFailedOnce) {
        recycleFailedOnce = true
        throw options.recycleFailureOnce
      }
      await old.close()
      if (link === old) {
        recycles += 1
        link = undefined
        inflight = undefined
        agent = new FakeAcpAgent()
        configureAgent()
      }
    },
    registerBridgeTeardown: (fn) => {
      bridgeTeardown = fn
    },
    parkSettleMs: options.parkSettleMs ?? 15,
    log: options.log,
    promptTimeoutMs: options.promptTimeoutMs,
    loadCachedCatalog: options.loadCachedCatalog,
    saveCatalog: options.saveCatalog,
    loadCliCatalog: options.loadCliCatalog,
    readImage: options.readImage,
    canReadImages: options.canReadImages,
    reuseSessions: options.reuseSessions,
    resumeSessions: options.resumeSessions,
    sessionStore: options.sessionStore,
    keepProcessAfterCancel: options.keepProcessAfterCancel,
    cancelGraceMs: options.cancelGraceMs,
    idleRecycleMs: options.idleRecycleMs,
    loadSessionMap: options.loadSessionMap,
    saveSessionMap: options.saveSessionMap,
  })
  teardowns.push(async () => {
    await bridgeTeardown?.()
    await link?.close()
  })
  return {
    get agent() { return agent },
    recycles: () => recycles,
    recycleAttempts: () => recycleAttempts,
    currentAgent: () => agent,
    adapter,
    bridgeTeardown: async () => {
      await bridgeTeardown?.()
    },
  }
}

function baseOptions(overrides: Partial<AdapterRequestOptions> = {}): AdapterRequestOptions {
  return {
    provider: AGY_PROVIDER_ID,
    model: 'gemini-3-pro',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'Привет' }], source: { kind: 'user' } })],
    ...overrides,
  }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

/** Ждёт, пока фальшивый агент получит count-й запрос метода. */
async function waitForRequest(agent: FakeAcpAgent, method: string, count = 1): Promise<void> {
  await vi.waitFor(() => {
    expect(agent.requestsFor(method).length).toBeGreaterThanOrEqual(count)
  })
}

/** Извлекает текст результата MCP tool (тип возврата callTool — объединение, в тестах сужается по месту). */
function toolResultText(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content
  return content?.[0]?.text ?? ''
}

/** Извлекает id вызова из chunk tool-call block-end. */
function toolCallIdOf(chunk: StreamChunk | undefined): string {
  if (!chunk || chunk.type !== 'block-end' || chunk.block.type !== 'tool-call') {
    throw new Error(`Этот chunk не является tool-call block-end: ${JSON.stringify(chunk)}`)
  }
  return chunk.block.id
}

/** Строит полную историю в формате «пользователь → assistant(tool-call) → tool(result)». */
function toolHistory(entries: ReadonlyArray<{ callId: string; path: string; result: string }>): RequestMessage[] {
  return [
    createUserMessage({ content: [{ type: 'text', text: 'Привет' }], source: { kind: 'user' } }),
    ...entries.flatMap((entry): RequestMessage[] => [
      createAssistantMessage({
        content: [{ type: 'tool-call', id: ToolCallId(entry.callId), name: 'read_file', arguments: JSON.stringify({ path: entry.path }) }],
        source: { provider: AGY_PROVIDER_ID, model: 'gemini-3-pro' },
      }),
      createToolResultMessage({ callId: ToolCallId(entry.callId), content: [{ type: 'text', text: entry.result }], isError: false }),
    ]),
  ]
}

/** Сохраняет фактически выданные блоки assistant: продолжение не может переписать их аргументы или текст. */
function emittedAssistant(chunks: readonly StreamChunk[]): RequestMessage {
  return createAssistantMessage({
    content: chunks.flatMap((chunk) => chunk.type === 'block-end' ? [chunk.block] : []),
    source: { provider: AGY_PROVIDER_ID, model: 'gemini-3-pro' },
  })
}

/** Достаёт loopback MCP server, зарегистрированный последним session/new для агента. */
function registeredMcpServer(harness: Harness): McpRegistration {
  const params = harness.agent.requestsFor('session/new').at(-1)?.params
  const servers = (params?.mcpServers ?? []) as McpRegistration[]
  const server = servers.find((entry) => entry.type === 'http')
  if (!server) throw new Error('Текущий session/new не зарегистрировал MCP server типа http')
  return server
}

/** Со стороны фальшивого агента: подключение к мосту MCP этого плагина по url + header из ACP. */
async function connectAgentMcpClient(harness: Harness): Promise<Client> {
  const server = registeredMcpServer(harness)
  const client = new Client({ name: 'fake-antigravity-agent', version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: Object.fromEntries(server.headers.map((header) => [header.name, header.value])) },
  }))
  teardowns.push(async () => {
    // Мост может быть уже закрыт (в некоторых случаях намеренно), тогда close клиента даёт
    // сбой "Connection closed" — завершение не должно из-за этого проваливать тест.
    await client.close().catch(() => undefined)
  })
  return client
}

describe('Каталог моделей берётся из конфигурации ACP-сессии', () => {
  it('Изменения переключателей и отображаемых имён из живой конфигурации сразу видны в каталоге, adapter пересоздавать не нужно', async () => {
    let modelOverrides: Record<string, ModelOverride> = { 'gemini-test': { enabled: false } }
    const harness = createHarness({
      readSettings: () => ({ modelOverrides }),
      loadCliCatalog: async () => [{ id: 'gemini-test', name: 'Gemini' }, { id: 'claude-test', name: 'Claude' }],
    })
    expect((await harness.adapter.listModels(AGY_PROVIDER_ID)).map(model => model.id)).toEqual(['claude-test'])
    modelOverrides = { 'gemini-test': { name: 'После переименования' } }
    const models = await harness.adapter.listModels(AGY_PROVIDER_ID)
    expect(models.map(model => model.id)).toEqual(['gemini-test', 'claude-test'])
    expect(models[0]?.name).toBe('После переименования')
    modelOverrides = {}
    expect((await harness.adapter.listModels(AGY_PROVIDER_ID)).map(model => model.name)).toEqual(['Gemini', 'Claude'])
    expect(harness.agent.requestsFor('session/prompt')).toHaveLength(0)
  })

  it('Явное обнаружение моделей идёт через session/new без инструментов: даже без CLI при первом запуске каталог доступен и prompt не отправляется', async () => {
    const harness = createHarness()
    expect(await harness.adapter.listModels(AGY_PROVIDER_ID)).toEqual([])
    const models = await harness.adapter.discoverModels()
    expect(models.length).toBeGreaterThan(0)
    expect(harness.agent.requestsFor('session/new')[0]?.params).toMatchObject({
      mcpServers: [], _meta: { antigravity: { enabledTools: [], eagerMcpServers: [] } },
    })
    expect(harness.agent.requestsFor('session/prompt')).toEqual([])
    expect(harness.adapter.busy).toBe(false)
  })

  it.each([true, false])('При обнаружении каталога interactive=%s напрямую определяет, разрешена ли интерактивная аутентификация', async (interactive) => {
    const onGetLink = vi.fn()
    const harness = createHarness({ onGetLink })
    if (interactive) await harness.adapter.discoverModels()
    else await harness.adapter.discoverModels(undefined, false)
    expect(onGetLink).toHaveBeenCalledWith(interactive ? undefined : 'warmup')
    expect(harness.agent.requestsFor('session/prompt')).toEqual([])
  })

  it('Отмена во время обнаружения каталога пересоздаёт соединение и освобождает слот планировщика', async () => {
    const harness = createHarness()
    harness.agent.on('session/new', () => NO_REPLY)
    const controller = new AbortController()
    const pending = harness.adapter.discoverModels(controller.signal)
    await waitForRequest(harness.agent, 'session/new')
    controller.abort()
    await expect(pending).rejects.toBeDefined()
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    expect(harness.adapter.busy).toBe(false)
  })

  it('Перед первым запросом изображения согласуются возможности: нативное изображение реально отправляется, а метаданные можно широковещать', async () => {
    const data = Uint8Array.from([137, 80, 78, 71])
    const ref = { attachmentId: 'sha256:test', mediaType: 'image/png', bytes: data.length, width: 1, height: 1 } as ImageAttachmentRef
    const readImage = vi.fn(async () => ({ ref, data }))
    const harness = createHarness({ readImage, imageCapability: true })
    expect((await harness.adapter.resolveModel(AGY_PROVIDER_ID, 'gemini-3-pro')).inputModalities).toBeUndefined()
    expect(harness.agent.requests).toEqual([])
    const prepared = await harness.adapter.prepareCall(AGY_PROVIDER_ID, 'gemini-3-pro')
    expect(prepared.model.inputModalities).toEqual(['text', 'image'])
    expect(harness.agent.requestsFor('session/new')).toEqual([])
    const result = collect(prepared.stream(baseOptions({ messages: [createUserMessage({ content: [{ type: 'image', attachment: ref }], source: { kind: 'user' } })] })))
    await waitForRequest(harness.agent, 'session/prompt')
    expect(harness.agent.requestsFor('session/prompt')[0]?.params.prompt).toContainEqual({ type: 'image', mimeType: 'image/png', data: Buffer.from(data).toString('base64') })
    await replyWithText(harness, 'Изображение прочитано')
    await result
    const follower = createHarness({ readImage })
    follower.adapter.importMetadata(harness.adapter.exportMetadata())
    expect((await follower.adapter.resolveModel(AGY_PROVIDER_ID, 'gemini-3-pro')).inputModalities).toEqual(['text', 'image'])
    expect(follower.agent.requests).toEqual([])
  })

  it('Результат инструмента с изображением возвращается в исходный prompt как MCP image', async () => {
    const data = Uint8Array.from([137, 80, 78, 71])
    const ref = { attachmentId: 'sha256:tool', mediaType: 'image/png', bytes: data.length, width: 1, height: 1 } as ImageAttachmentRef
    const harness = createHarness({ readImage: async () => ({ ref, data }), imageCapability: true })
    const first = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')
    const client = await connectAgentMcpClient(harness)
    const pending = client.callTool({ name: 'read_file', arguments: { path: 'image.png' } })
    const chunks = await first
    const callId = toolCallIdOf(chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call'))
    const next = collect(harness.adapter.stream(baseOptions({ tools: TOOLS, messages: [
      ...baseOptions().messages, emittedAssistant(chunks),
      createToolResultMessage({ callId: ToolCallId(callId), content: [{ type: 'image', attachment: ref }], isError: false }),
    ] })))
    expect(await pending).toMatchObject({ content: [{ type: 'image', mimeType: 'image/png', data: Buffer.from(data).toString('base64') }], isError: false })
    await replyWithText(harness, 'Скриншот прочитан')
    await next
    expect(harness.agent.requestsFor('session/prompt')).toHaveLength(1)
  })

  it('Без согласованной поддержки изображений прямой запрос не отправляет JSON картинки под видом изображения', async () => {
    const ref = { attachmentId: 'sha256:test', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } as ImageAttachmentRef
    const harness = createHarness({ readImage: async () => ({ ref, data: Uint8Array.of(1) }) })
    await expect(collect(harness.adapter.stream(baseOptions({ messages: [createUserMessage({ content: [{ type: 'image', attachment: ref }], source: { kind: 'user' } })] })))).rejects.toMatchObject({ code: 'AGY_IMAGE_UNAVAILABLE' })
    expect(harness.agent.requestsFor('session/prompt')).toEqual([])
  })

  it('Неподдерживаемый не текстовый вывод модели явно завершается ошибкой, а base64 не показывается как текст ответа', async () => {
    const harness = createHarness()
    const pending = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'PRIVATE_IMAGE_BYTES', mimeType: 'image/png' } },
    })
    const result = await pending
    expect(result.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'AGY_UNSUPPORTED_CONTENT' } } })
    expect(JSON.stringify(result)).not.toContain('PRIVATE_IMAGE_BYTES')
  })
  it('Прогрев сохраняет то же соединение и обработчики событий; чат его переиспользует, а прогрев не отправляет prompt', async () => {
    const harness = createHarness()
    await harness.adapter.warmup()
    const agent = harness.agent
    expect(agent.requestsFor('initialize')).toHaveLength(1)
    expect(agent.requestsFor('session/new')).toHaveLength(0)
    expect(agent.requestsFor('session/prompt')).toHaveLength(0)
    const first = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(agent, 'session/prompt')
    await replyWithText(harness, 'Ответ после прогрева')
    expect(visibleText(await first)).toBe('Ответ после прогрева')
    expect(agent.requestsFor('initialize')).toHaveLength(1)
    expect(harness.recycles()).toBe(0)
  })
  it('Отключённые пользователем модели не попадают в селектор, и самодельные записи не добавляются', async () => {
    const harness = createHarness({
      modelOverrides: { 'gemini-test': { enabled: false } },
      loadCliCatalog: async () => [{ id: 'gemini-test', name: 'Gemini' }, { id: 'claude-test', name: 'Claude' }],
    })
    expect((await harness.adapter.listModels(AGY_PROVIDER_ID)).map((row) => row.id)).toEqual(['claude-test'])
    expect(harness.agent.requests).toHaveLength(0)
  })

  it('Цель сопоставления вне каталога не добавляется как модель, записи каталога остаются официальным списком', async () => {
    const harness = createHarness({
      modelOverrides: { 'claude-test': { target: 'claude-test-high' } },
      loadCliCatalog: async () => [{ id: 'gemini-test', name: 'Gemini' }, { id: 'claude-test', name: 'Claude' }],
    })
    expect((await harness.adapter.listModels(AGY_PROVIDER_ID)).map((row) => row.id)).toEqual(['gemini-test', 'claude-test'])
  })

  it('Переопределение отображаемого имени действует и на каталог, и на разбор сессии', async () => {
    const harness = createHarness({
      modelOverrides: { 'gemini-test': { name: 'Своё имя' } },
      loadCliCatalog: async () => [{ id: 'gemini-test', name: 'Gemini' }],
    })
    expect((await harness.adapter.listModels(AGY_PROVIDER_ID))[0]?.name).toBe('Своё имя')
    expect((await harness.adapter.resolveModel(AGY_PROVIDER_ID, 'gemini-test')).name).toBe('Своё имя')
  })

  it('Настроенный уровень по умолчанию становится уровнем reasoning по умолчанию для этой модели, а необъявленные уровни откатываются к официальному значению', async () => {
    const harness = createHarness({
      modelOverrides: { 'claude-test': { effort: 'high' }, 'gemini-test': { effort: 'low' } },
      loadCliCatalog: async () => [
        { id: 'claude-test-low', name: 'Claude (Low)' },
        { id: 'claude-test-high', name: 'Claude (High)' },
        { id: 'gemini-test-medium', name: 'Gemini (Medium)' },
      ],
    })
    const reasoning = (await harness.adapter.resolveModel(AGY_PROVIDER_ID, 'claude-test')).reasoning
    expect(reasoning?.defaultEffort?.toString()).toBe('high')
    // Если официальная сторона объявляет только medium, настроенный пользователем low не может указывать на несуществующий вариант.
    expect((await harness.adapter.resolveModel(AGY_PROVIDER_ID, 'gemini-test')).reasoning?.defaultEffort?.toString()).toBe('medium')
  })

  it('Элемент конфигурации model select из session/new отображается в каталог LlmModelInfo', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming

    expect(harness.adapter.catalogObserved).toBe(true)
    // Показывается только реальный каталог; старая сессия server-default по-прежнему маршрутизируется, но заглушка первого входа больше не рекламируется.
    expect(await harness.adapter.listModels(AGY_PROVIDER_ID)).toEqual([
      { provider: AGY_PROVIDER_ID, id: 'gemini-3-pro', name: 'Gemini 3 Pro', description: 'Качество в приоритете', inputModalities: ['text'] },
      { provider: AGY_PROVIDER_ID, id: 'gemini-3-flash', name: 'Gemini 3 Flash', inputModalities: ['text'] },
    ])
  })

  it('listModels не запускает рантайм ради перечисления каталога (без наблюдения — пусто и без единого взаимодействия ACP)', async () => {
    const harness = createHarness()
    expect(await harness.adapter.listModels(AGY_PROVIDER_ID)).toEqual([
    ])
    expect(harness.agent.requests).toHaveLength(0)
  })

  it('Без наблюдённого реального каталога селектор моделей держится на дисковом кэше, и взаимодействий ACP по-прежнему нет', async () => {
    const reads: number[] = []
    const harness = createHarness({
      loadCachedCatalog: async () => {
        reads.push(1)
        return [{ id: 'gemini-3-flash-cached', name: 'Gemini 3 Flash (кэш)', description: 'Наблюдалось в прошлой сессии' }]
      },
    })
    const models = await harness.adapter.listModels(AGY_PROVIDER_ID)
    expect(models).toHaveLength(1)
    expect(models[0]).toEqual({
      provider: AGY_PROVIDER_ID,
      id: 'gemini-3-flash-cached',
      name: 'Gemini 3 Flash (кэш)',
      description: 'Наблюдалось в прошлой сессии',
      inputModalities: ['text'],
    })
    // Кэш читается чисто локально и никогда не запускает рантайм.
    expect(harness.agent.requests).toHaveLength(0)
    // Читается один раз: последующее перечисление каталога не обращается к файловой системе.
    await harness.adapter.listModels(AGY_PROVIDER_ID)
    expect(reads).toHaveLength(1)
  })

  it('При ошибке чтения кэша возвращается пустой каталог без выдуманных моделей-заглушек', async () => {
    const harness = createHarness({
      loadCachedCatalog: async () => {
        throw new Error('cache unreadable')
      },
    })
    const models = await harness.adapter.listModels(AGY_PROVIDER_ID)
    expect(models).toHaveLength(0)
  })

  it.each([false, true])('Сбой записи кэша после наблюдения каталога не влияет на текущий ход (синхронная ошибка=%s)', async (synchronous) => {
    const saved: { id: string; name: string; description?: string }[][] = []
    const harness = createHarness({
      saveCatalog: (models) => {
        saved.push([...models])
        if (synchronous) throw new Error('disk full')
        return Promise.reject(new Error('disk full'))
      },
    })
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming

    expect(saved).toHaveLength(1)
    expect(saved[0]?.map((entry) => entry.id)).toEqual(['gemini-3-pro', 'gemini-3-flash'])
    expect(JSON.stringify(saved[0])).not.toMatch(/token|secret|oauth/i)
  })

  it('Без наблюдённого селектора model кэш не пишется', () => {
    const saved: unknown[] = []
    const harness = createHarness({
      saveCatalog: (models) => {
        saved.push(models)
      },
    })
    // Есть только boolean-элементы конфигурации → findModelSelector возвращает undefined, кэшируемый каталог не создаётся.
    harness.adapter.observeSessionConfigOptions([
      { id: 'thought', type: 'boolean', name: 'Deep Thinking', currentValue: false },
    ])
    expect(saved).toHaveLength(0)
  })

  it('providerRetryPolicy не объявляет ни одного повторяемого кода отказа (повтор шага заново запустит spawn/OAuth/вызовы инструментов)', () => {
    const harness = createHarness()
    // Намеренно undefined: словарь хоста по умолчанию не содержит ни одного AGY_*, семантика та же, что у явного пустого набора, но честнее.
    expect(harness.adapter.providerRetryPolicy(AGY_PROVIDER_ID)).toBeUndefined()
  })

  it('Наши коды отказа не пересекаются со словарём повторов хоста по умолчанию (условие «вернул undefined — не повторяем»)', () => {
    // Политика по умолчанию, которую хост применяет в providerRetryPolicy() ?? resolveRetryPolicy(undefined).
    const defaults = resolveRetryPolicy(undefined, 'test.defaults')
    const hostCodes = defaults.mode === 'normal' ? [...defaults.retryableCodes] : []
    const agyCodes = [
      ...Object.values(AGY_LINK_ERROR),
      ...Object.values(AGY_ADAPTER_ERROR),
      ...Object.values(AGY_TURN_ERROR),
      ...Object.values(AGY_BRIDGE_ERROR),
      'AGY_INVALID_PROXY',
    ]
    for (const code of agyCodes) {
      expect(code.startsWith('AGY_')).toBe(true)
      expect(hostCodes).not.toContain(code)
    }
  })

  it('При совпадении id заглушки с официальным каталогом дубликаты убираются, в селекторе нет повторяющихся записей', async () => {
    const harness = createHarness({
      configOptions: [
        {
          id: 'model',
          type: 'select',
          name: 'Model',
          category: 'model',
          currentValue: AGY_PLACEHOLDER_MODEL_ID,
          options: [{ value: AGY_PLACEHOLDER_MODEL_ID, name: 'Server Default' }, { value: 'gemini-3-flash', name: 'Gemini 3 Flash' }],
        },
      ],
    })
    harness.adapter.observeSessionConfigOptions([
      {
        id: 'model',
        type: 'select',
        name: 'Model',
        category: 'model',
        currentValue: AGY_PLACEHOLDER_MODEL_ID,
        options: [{ value: AGY_PLACEHOLDER_MODEL_ID, name: 'Server Default' }, { value: 'gemini-3-flash', name: 'Gemini 3 Flash' }],
      },
    ])
    const models = await harness.adapter.listModels(AGY_PROVIDER_ID)
    const ids = models.map((model) => model.id)
    expect(ids).toEqual(['gemini-3-flash'])
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('Для модели-заглушки session/set_config_option не вызывается, используется значение сессии по умолчанию', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions({ model: AGY_PLACEHOLDER_MODEL_ID })))
    await waitForRequest(harness.agent, 'session/prompt')
    expect(harness.agent.requestsFor('session/set_config_option')).toHaveLength(0)
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
  })

  it('Модель, отличная от заданной по умолчанию, записывается в сессию через session/set_config_option', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions({ model: 'gemini-3-flash' })))
    await waitForRequest(harness.agent, 'session/set_config_option')
    expect(harness.agent.requestsFor('session/set_config_option')[0]?.params).toMatchObject({
      sessionId: SESSION_1,
      configId: 'model',
      value: 'gemini-3-flash',
    })
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
  })

  it('Если RPC выбора модели прошёл, но конфигурация не вернулась, диалог продолжается, а каталог сохраняется', async () => {
    const harness = createHarness()
    harness.agent.on('session/set_config_option', () => NO_REPLY)
    const streaming = collect(harness.adapter.stream(baseOptions({ model: 'gemini-3-flash' })))
    await waitForRequest(harness.agent, 'session/set_config_option')
    const before = await harness.adapter.listModels(AGY_PROVIDER_ID)
    expect(before.length).toBeGreaterThan(0)
    await harness.agent.reply('session/set_config_option', {})
    await waitForRequest(harness.agent, 'session/prompt')
    expect(await harness.adapter.listModels(AGY_PROVIDER_ID)).toEqual(before)
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
  })

  it('Если RPC выбора модели прошёл и сервер вернул нормализованный ID, диалог продолжается', async () => {
    const harness = createHarness()
    harness.agent.on('session/set_config_option', () => ({ configOptions: [{
      id: 'model', type: 'select', name: 'Model', category: 'model',
      currentValue: 'gemini-3-flash-medium',
      options: [{ value: 'gemini-3-flash-medium', name: 'Gemini Flash Medium' }],
    }] }))
    const streaming = collect(harness.adapter.stream(baseOptions({ model: 'gemini-3-flash' })))
    await waitForRequest(harness.agent, 'session/prompt')
    expect(harness.agent.requestsFor('session/set_config_option')[0]?.params.value).toBe('gemini-3-flash')
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
  })

  it('config_option_update тоже обновляет каталог моделей', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [
          { id: 'model', type: 'select', name: 'Model', category: 'model', currentValue: 'gemini-3-flash', options: [{ value: 'gemini-3-flash', name: 'Gemini 3 Flash' }] },
        ],
      },
    })
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
    expect(await harness.adapter.listModels(AGY_PROVIDER_ID)).toEqual([
      { provider: AGY_PROVIDER_ID, id: 'gemini-3-flash', name: 'Gemini 3 Flash', inputModalities: ['text'] },
    ])
  })

  it('Если сессия не объявила элемент конфигурации model, выдаётся AGY_NO_MODEL_SELECTOR', async () => {
    const harness = createHarness({ configOptions: [{ id: 'thought', type: 'boolean', name: 'Deep Thinking', currentValue: false }] })
    await expect(collect(harness.adapter.stream(baseOptions()))).rejects.toMatchObject({
      code: AGY_ADAPTER_ERROR.NO_MODEL_SELECTOR,
    })
  })

  it('resolveModel по-прежнему принимает id вне каталога (членство в каталоге носит рекомендательный характер)', async () => {
    const harness = createHarness()
    const resolved = await harness.adapter.resolveModel(AGY_PROVIDER_ID, 'Модель не зарегистрирована')
    expect(resolved).toMatchObject({ id: 'Модель не зарегистрирована', name: 'Модель не зарегистрирована', inputModalities: ['text'] })
  })

  it('listModels сворачивает в семейства (Opus 5.5 / Sonnet 5.5 / Argon) и не выносит силу рассуждений в модель', async () => {
    const harness = createHarness({
      loadCachedCatalog: async () => [{ id: 'gemini-3-flash', name: 'Gemini 3 Flash' }],
      loadCliCatalog: async () => [
        { id: 'gemini-3-flash', name: 'При дубликатах приоритет у каталога' },
        { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
        { id: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
        { id: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' },
        { id: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' },
        { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
      ],
    })
    const models = await harness.adapter.listModels(AGY_PROVIDER_ID)
    const ids = models.map((model) => model.id)
    expect(ids).not.toContain(AGY_PLACEHOLDER_MODEL_ID)
    expect(ids).toContain('claude-opus-5-5')
    expect(ids).toContain('gemini-4-argon')
    expect(ids).toContain('claude-sonnet-5-5')
    // В селекторе нет id с уровнем и нет gpt-oss-120b, близкого к снятию.
    expect(ids.some((id) => /-(low|medium|high)$/.test(id))).toBe(false)
    expect(ids.some((id) => id.includes('gpt-oss'))).toBe(false)
    // При совпадении id сохраняется имя из каталога.
    expect(models.find((model) => model.id === 'gemini-3-flash')?.name).toBe('Gemini 3 Flash')
    expect(models.find((model) => model.id === 'claude-opus-5-5')?.name).toBe('Claude Opus 5.5')
  })

  it('При сбое получения списка CLI основная часть каталога не страдает', async () => {
    const harness = createHarness({
      loadCachedCatalog: async () => [{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
      loadCliCatalog: async () => {
        throw new Error('cli недоступен')
      },
    })
    const models = await harness.adapter.listModels(AGY_PROVIDER_ID)
    expect(models.map((model) => model.id)).toEqual(['gemini-3-pro'])
  })

  it('resolveModel объявляет меню силы рассуждений (низкая/средняя/высокая), уровень по умолчанию — medium', async () => {
    const harness = createHarness()
    const resolved = await harness.adapter.resolveModel(AGY_PROVIDER_ID, 'claude-opus-5-5')
    expect(resolved.reasoning?.efforts.map((effort) => String(effort.id))).toEqual(['low', 'medium', 'high'])
    expect(String(resolved.reasoning?.defaultEffort)).toBe('medium')
    expect(resolved.reasoning?.efforts.map((effort) => effort.name)).toEqual(['Низкий', 'Средний', 'Высокий'])
  })

  it('Маршрутизация силы рассуждений: выбор high ведёт на claude-opus-5-5-high', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions({ model: 'claude-opus-5-5', reasoningEffort: 'high' as never })))
    await waitForRequest(harness.agent, 'session/set_config_option')
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
    const requested = harness.agent.requests
      .filter((request) => request.method === 'session/set_config_option')
      .map((request) => (request.params as { value: string }).value)
    expect(requested).toContain('claude-opus-5-5-high')
  })

  it('Маршрутизация силы рассуждений: без выбранной силы и при известном уровне семейства используется medium по умолчанию', async () => {
    const harness = createHarness({
      loadCliCatalog: async () => [
        { id: 'gemini-4-argon-low', name: 'Gemini 4 Argon (Low)' },
        { id: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' },
        { id: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
      ],
    })
    const streaming = collect(harness.adapter.stream(baseOptions({ model: 'gemini-4-argon' })))
    await waitForRequest(harness.agent, 'session/set_config_option')
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
    const requested = harness.agent.requests
      .filter((request) => request.method === 'session/set_config_option')
      .map((request) => (request.params as { value: string }).value)
    expect(requested).toContain('gemini-4-argon-medium')
  })

  it('При сопоставлении с официальным ID он записывается как есть, с приоритетом над маршрутизацией семейство + уровень', async () => {
    const harness = createHarness({
      modelOverrides: { 'gemini-4-argon': { target: 'gemini-4-argon-preview-x' } },
      loadCliCatalog: async () => [
        { id: 'gemini-4-argon-low', name: 'Gemini 4 Argon (Low)' },
        { id: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
      ],
    })
    const streaming = collect(harness.adapter.stream(baseOptions({ model: 'gemini-4-argon', reasoningEffort: 'high' as never })))
    await waitForRequest(harness.agent, 'session/set_config_option')
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
    const requested = harness.agent.requests
      .filter((request) => request.method === 'session/set_config_option')
      .map((request) => (request.params as { value: string }).value)
    // Цель сопоставления приоритетна: даже при явном выборе high цель, заданная пользователем, не переписывается.
    expect(requested).toEqual(['gemini-4-argon-preview-x'])
  })

  it('Настройка уровня рассуждений по умолчанию определяет маршрут, когда сила не выбрана', async () => {
    const harness = createHarness({
      modelOverrides: { 'gemini-4-argon': { effort: 'high' } },
      loadCliCatalog: async () => [
        { id: 'gemini-4-argon-low', name: 'Gemini 4 Argon (Low)' },
        { id: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' },
        { id: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
      ],
    })
    const streaming = collect(harness.adapter.stream(baseOptions({ model: 'gemini-4-argon' })))
    await waitForRequest(harness.agent, 'session/set_config_option')
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
    const requested = harness.agent.requests
      .filter((request) => request.method === 'session/set_config_option')
      .map((request) => (request.params as { value: string }).value)
    expect(requested).toEqual(['gemini-4-argon-high'])
  })

  it('Маршрут заглушки из настроек записывается по сопоставлению, без сопоставления используется значение сессии по умолчанию', async () => {
    // Текущее value сессии — gemini-3-pro; один RPC возникает только при сопоставлении с другим ID.
    const mapped = createHarness({
      modelOverrides: { [AGY_PLACEHOLDER_MODEL_ID]: { target: 'gemini-3-flash' } },
    })
    const streaming = collect(mapped.adapter.stream(baseOptions({ model: AGY_PLACEHOLDER_MODEL_ID })))
    await waitForRequest(mapped.agent, 'session/set_config_option')
    expect(mapped.agent.requestsFor('session/set_config_option')[0]?.params).toMatchObject({ value: 'gemini-3-flash' })
    await mapped.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
    const unmapped = createHarness()
    const second = collect(unmapped.adapter.stream(baseOptions({ model: AGY_PLACEHOLDER_MODEL_ID })))
    await waitForRequest(unmapped.agent, 'session/prompt')
    expect(unmapped.agent.requestsFor('session/set_config_option')).toHaveLength(0)
    await unmapped.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await second
  })

  it('Если конфигурация явно закрепляет уровень, а сила не выбрана, соблюдается закреплённый уровень', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions({ model: 'gemini-3.8-flash-high' })))
    await waitForRequest(harness.agent, 'session/set_config_option')
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
    const requested = harness.agent.requests
      .filter((request) => request.method === 'session/set_config_option')
      .map((request) => (request.params as { value: string }).value)
    expect(requested).toContain('gemini-3.8-flash-high')
  })
})

describe('Отображение последовательности StreamChunk', () => {
  it('agent_message_chunk → text block, после stop — usage + finish stop, причём finish — последний chunk', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    for (const [messageId, text] of [['m1', 'Мир'], ['m1', ', привет'], ['m2', '!']] as const) {
      await harness.agent.notify('session/update', {
        sessionId: SESSION_1,
        update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } },
      })
    }
    await harness.agent.reply('session/prompt', {
      stopReason: 'end_turn',
      usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17, thoughtTokens: 2 },
    })

    const chunks = await streaming
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'Мир' },
      { type: 'text-delta', index: 0, text: ', привет' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'Мир, привет' } },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: '!' },
      { type: 'block-end', index: 1, block: { type: 'text', text: '!' } },
      { type: 'usage', usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17, reasoningTokens: 2 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    expect(chunks.at(-1)?.type).toBe('finish')
  })

  it('agent_thought_chunk → reasoning block, нумерация независима от последующего text block', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: { sessionUpdate: 'agent_thought_chunk', messageId: 't1', content: { type: 'text', text: 'Сначала подумать' } },
    })
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: { sessionUpdate: 'agent_thought_chunk', messageId: 't1', content: { type: 'text', text: ' немного' } },
    })
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Ответ' } },
    })
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })

    expect(await streaming).toEqual([
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'Сначала подумать' },
      { type: 'reasoning-delta', index: 0, text: ' немного' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'Сначала подумать немного' } },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: 'Ответ' },
      { type: 'block-end', index: 1, block: { type: 'text', text: 'Ответ' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
  })

  it('max_tokens stopReason отображается в max-tokens finish', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.reply('session/prompt', { stopReason: 'max_tokens' })
    expect((await streaming).at(-1)).toEqual({ type: 'finish', reason: { kind: 'max-tokens' } })
  })

  it('refusal stopReason отображается в error finish', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.reply('session/prompt', { stopReason: 'refusal' })
    expect((await streaming).at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: AGY_TURN_ERROR.REFUSED } },
    })
  })

  it('refusal — чистый отказ с ответом: соединение не пересоздаётся, следующий ход переиспользует то же соединение', async () => {
    const harness = createHarness()
    const first = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.reply('session/prompt', { stopReason: 'refusal' })
    expect((await first).at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: AGY_TURN_ERROR.REFUSED } },
    })

    // Второй раунд: тот же agent (пересоздания не было), обычный диалог по тому же соединению.
    const second = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt', 2)
    await harness.agent.notify('session/update', {
      sessionId: SESSION_2,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Ответ после восстановления' } },
    })
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' }, 1)
    expect((await second).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    // Даём время (нежелательному) пересозданию проявиться и подтверждаем, что соединение не перезапускалось.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(harness.recycles()).toBe(0)
  })

  it('Прогресс-обновления session/update (plan / usage_update) игнорируются и не принимаются за содержимое', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: { sessionUpdate: 'plan', entries: [{ content: 'Планирование', priority: 'high', status: 'pending' }] },
    })
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: { sessionUpdate: 'usage_update', used: 10, size: 1_000_000 },
    })
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    expect(await streaming).toEqual([{
      type: 'finish', reason: { kind: 'error', failure: {
        code: AGY_TURN_ERROR.EMPTY_RESPONSE,
        message: expect.any(String),
      } },
    }])
  })

  it('usage_update.size записывается как измеренная ёмкость контекста и попадает в resolveModel().context', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: { sessionUpdate: 'usage_update', used: 10, size: 1_048_576 },
    })
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
    const resolved = await harness.adapter.resolveModel(AGY_PROVIDER_ID, 'gemini-3-pro')
    expect(resolved.context).toEqual({ contextWindow: 1_048_576 })
  })

  it('Модели без измеренной ёмкости не объявляют context (официальный каталог не сообщает её, догадки не подставляются)', async () => {
    const harness = createHarness()
    const resolved = await harness.adapter.resolveModel(AGY_PROVIDER_ID, 'gemini-3-pro')
    expect(resolved.context).toBeUndefined()
  })

  it('При свёртке в семейство измеренная ёмкость сохраняется по id семейства, а resolveModel использует отображаемое имя семейства', async () => {
    // Запись каталога — официальный id уровня, а ключ маршрута DSH — свёрнутый id семейства: имена разные.
    const tiered: SessionConfigOption[] = [{
      id: 'model',
      type: 'select',
      name: 'Model',
      category: 'model',
      currentValue: 'claude-opus-5-5-medium',
      options: [
        { value: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
        { value: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
        { value: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
      ],
    }]
    const saved: Array<Array<{ id: string; contextWindow?: number }>> = []
    const harness = createHarness({
      configOptions: tiered,
      saveCatalog: (models) => {
        saved.push(models.map((model) => ({ ...model })))
      },
    })
    const streaming = collect(harness.adapter.stream(baseOptions({ model: 'claude-opus-5-5' })))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: { sessionUpdate: 'usage_update', used: 10, size: 1_000_000 },
    })
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming

    // До исправления: ключ — id семейства, а на диске искали по id уровня → в кэше никогда не было contextWindow.
    const last = saved.at(-1) ?? []
    expect(last.map((row) => row.contextWindow)).toEqual([1_000_000, 1_000_000, 1_000_000])

    const resolved = await harness.adapter.resolveModel(AGY_PROVIDER_ID, 'claude-opus-5-5')
    expect(resolved).toMatchObject({
      name: 'Claude Opus 5.5',
      context: { contextWindow: 1_000_000 },
    })
  })
})

describe('Неподдерживаемые элементы запроса', () => {
  const cases: Array<[string, Partial<AdapterRequestOptions>]> = [
    ['temperature', { temperature: 0.5 }],
    ['stop', { stop: ['END'] }],
  ]
  for (const [label, patch] of cases) {
    it(`${label} игнорируется (только предупреждение), запрос выполняется как обычно`, async () => {
      const log = { info: vi.fn(), warn: vi.fn() }
      const harness = createHarness({ log })
      const streaming = collect(harness.adapter.stream(baseOptions(patch)))
      await waitForRequest(harness.agent, 'session/prompt')
      await replyWithText(harness, 'Завершено как обычно')
      expect(visibleText(await streaming)).toBe('Завершено как обычно')
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(label))
    })
  }

  it('maxTokens молча игнорируется, а не отклоняет весь запрос (хостовые сценарии вроде заголовков сессий всегда его передают)', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions({ maxTokens: 256 })))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Параметры приняты')
    const chunks = await streaming
    expect(visibleText(chunks)).toBe('Параметры приняты')
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('reasoningEffort — ключ маршрутизации, а не неподдерживаемый элемент (выбор силы в меню → маршрут на модель уровня)', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions({ reasoningEffort: 'low' as never })))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Параметры приняты')
    const chunks = await streaming
    expect(visibleText(chunks)).toBe('Параметры приняты')
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })
})

describe('Согласованность метаданных моделей', () => {
  it('При только импортированном каталоге без его перечисления всё равно разрешаются имена семейств и реальные уровни', async () => {
    const loadCliCatalog = async () => [
      { id: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
      { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
    ]
    const source = createHarness({ loadCliCatalog, configOptions: [
      { id: 'model', type: 'select', name: 'Model', category: 'model', currentValue: 'claude-opus-5-5-high', options: [
        { value: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
        { value: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
      ] },
    ] })
    await source.adapter.discoverModels()
    const target = createHarness()
    target.adapter.importMetadata(source.adapter.exportMetadata())
    const resolved = await target.adapter.resolveModel(AGY_PROVIDER_ID, 'claude-opus-5-5')
    expect(resolved.name).toBe('Claude Opus 5.5')
    expect(resolved.reasoning?.efforts.map(entry => entry.id.toString())).toEqual(['low', 'high'])
    expect(resolved.reasoning?.defaultEffort?.toString()).not.toBe('medium')
    // Резерв семейства только из CLI не может перекрыть полное наблюдение уровней ACP другого worker.
    const observed = createHarness()
    await observed.adapter.discoverModels()
    const original = observed.adapter.exportMetadata()
    observed.adapter.importMetadata({ ...source.adapter.exportMetadata(), catalogSource: 'fallback' })
    expect(observed.adapter.exportMetadata().catalog).toEqual(original.catalog)
  })

  it('Дисковый исходный уровень ACP приоритетнее резервного семейства CLI другого worker', async () => {
    const loadCachedCatalog = async () => [
      { id: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
      { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
    ]
    const fallback = createHarness({ loadCliCatalog: async () => [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    ] })
    await fallback.adapter.listModels(AGY_PROVIDER_ID)
    const target = createHarness({ loadCachedCatalog })
    target.adapter.importMetadata(fallback.adapter.exportMetadata())
    const resolved = await target.adapter.resolveModel(AGY_PROVIDER_ID, 'claude-opus-5-5')
    expect(resolved.reasoning?.efforts.map(entry => entry.id.toString())).toEqual(['low', 'high'])
  })
})

describe('Семантика abort', () => {
  it('При сбое пересоздания новый ход запрещён, барьер не обходится ради старого процесса', async () => {
    const failure = new Error('Не удалось подтвердить выход старого процесса')
    const harness = createHarness({ recycleFailure: failure })
    const controller = new AbortController()
    const first = collect(harness.adapter.stream(baseOptions({ signal: controller.signal })))
    await waitForRequest(harness.agent, 'session/prompt')
    controller.abort()
    await first
    await expect(collect(harness.adapter.stream(baseOptions()))).rejects.toBe(failure)
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
  })

  it('После временного сбоя пересоздания барьер повторяем: когда старый процесс завершится, следующий ход восстановится, без вечного зависания', async () => {
    const failure = new Error('Не удалось подтвердить выход старого процесса')
    const harness = createHarness({ recycleFailureOnce: failure })
    const controller = new AbortController()
    const first = collect(harness.adapter.stream(baseOptions({ signal: controller.signal })))
    await waitForRequest(harness.agent, 'session/prompt')
    controller.abort()
    await first
    // Обычный чат не повторяет пересоздание автоматически; уже случившаяся ошибка передаётся вызывающей стороне как есть.
    await vi.waitFor(() => expect(harness.recycleAttempts()).toBe(1))
    await expect(collect(harness.adapter.stream(baseOptions()))).rejects.toBe(failure)
    // Барьер должен быть повторяемым: после успешного пересоздания следующий раунд идёт нормально, а не повторяет тот же сбой.
    const third = collect(harness.adapter.stream(baseOptions()))
    await vi.waitFor(() => expect(harness.currentAgent().requestsFor('session/prompt').length).toBe(1))
    await replyWithText(harness, 'Ответ после восстановления')
    expect((await third).at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    expect(harness.recycles()).toBe(1)
  })

  it('Явный прогрев восстанавливается после разового сбоя пересоздания и не пропускает подтверждение выхода', async () => {
    let releaseRecycle!: () => void
    const holdRecycle = new Promise<void>((resolve) => { releaseRecycle = resolve })
    let failedRecycle!: () => void
    const failed = new Promise<void>((resolve) => { failedRecycle = resolve })
    const harness = createHarness({
      recycleFailureOnce: new Error('Не удалось подтвердить выход старого процесса'), holdRecycle, holdRecycleAttempts: [2],
      onRecycleAttempt: (count) => { if (count === 2) failedRecycle() },
    })
    const controller = new AbortController()
    const first = collect(harness.adapter.stream(baseOptions({ signal: controller.signal })))
    const previousAgent = harness.agent
    await waitForRequest(previousAgent, 'session/prompt')
    controller.abort()
    await first
    await vi.waitFor(() => expect(harness.recycleAttempts()).toBe(1))
    const warmup = harness.adapter.warmup()
    await failed
    expect(harness.recycleAttempts()).toBe(2)
    releaseRecycle()
    await warmup
    // Первый сбой пересоздания уже случился; здесь повтор внутри той же операции прогрева завершается успешным восстановлением.
    expect(harness.recycleAttempts()).toBe(2)
    expect(harness.recycles()).toBe(1)
    expect(previousAgent.requestsFor('session/prompt')).toHaveLength(1)
    expect(harness.agent.requestsFor('session/prompt')).toHaveLength(0)
    const next = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Ответ после восстановления прогрева')
    expect(visibleText(await next)).toBe('Ответ после восстановления прогрева')
  })

  it('По таймауту prompt соединение пересоздаётся, следующий диалог не застревает в AGY_BUSY', async () => {
    const harness = createHarness({ promptTimeoutMs: 150 })
    const first = await collect(harness.adapter.stream(baseOptions()))
    expect(first.at(-1)).toMatchObject({ reason: { kind: 'error', failure: { code: AGY_LINK_ERROR.REQUEST_TIMEOUT } } })
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    const second = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Ответ после восстановления')
    expect((await second).at(-1)).toMatchObject({ reason: { kind: 'stop' } })
  })

  it('Если сторона не поддерживает отмену, соединение всё равно пересоздаётся и следующий диалог доступен', async () => {
    const harness = createHarness()
    const controller = new AbortController()
    const first = collect(harness.adapter.stream(baseOptions({ signal: controller.signal })))
    const oldAgent = harness.agent
    await waitForRequest(oldAgent, 'session/prompt')
    controller.abort('Остановка пользователем')
    expect((await first).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    expect(oldAgent.notificationsFor('session/cancel')).toHaveLength(1)
    const second = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Ответ после восстановления')
    expect((await second).at(-1)).toMatchObject({ reason: { kind: 'stop' } })
  })

  it('Отмена во время ожидания результата инструмента срабатывает: pending очищается и диалог снова возможен', async () => {
    const harness = createHarness()
    const controller = new AbortController()
    const first = collect(harness.adapter.stream(baseOptions({ tools: TOOLS, signal: controller.signal })))
    const oldAgent = harness.agent
    await waitForRequest(oldAgent, 'session/prompt')
    const client = await connectAgentMcpClient(harness)
    const result = client.callTool({ name: 'read_file', arguments: { path: 'parked.txt' } })
    void result.catch(() => undefined)
    expect((await first).at(-1)).toMatchObject({ reason: { kind: 'tool-calls' } })
    controller.abort('Отмена в ожидании инструмента')
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    expect(harness.adapter.bridge.pendingCallIds()).toEqual([])
    expect(oldAgent.notificationsFor('session/cancel')).toHaveLength(1)
    expect((await result).isError).toBe(true)
    const second = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Ответ после восстановления')
    expect((await second).at(-1)).toMatchObject({ reason: { kind: 'stop' } })
  })

  it('После signal abort отправляется session/cancel и завершение идёт с finish aborted', async () => {
    const harness = createHarness()
    const controller = new AbortController()
    const streaming = collect(harness.adapter.stream(baseOptions({ signal: controller.signal })))
    await waitForRequest(harness.agent, 'session/prompt')
    controller.abort(new Error('Отменено пользователем'))
    await harness.agent.reply('session/prompt', { stopReason: 'cancelled' })

    expect(await streaming).toEqual([
      {
        type: 'finish',
        reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: expect.stringContaining('Отменено пользователем') } },
      },
    ])
    await vi.waitFor(() => expect(harness.agent.notificationsFor('session/cancel')).toHaveLength(1))
    expect(harness.agent.notificationsFor('session/cancel')[0]?.params).toEqual({ sessionId: SESSION_1 })
  })

  it('Уже прерванный signal сразу завершается aborted finish, без отправки prompt', async () => {
    const harness = createHarness()
    const controller = new AbortController()
    controller.abort(new Error('pre-abort'))
    const chunks = await collect(harness.adapter.stream(baseOptions({ signal: controller.signal })))
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
    expect(harness.agent.requestsFor('session/prompt')).toHaveLength(0)
  })
})

describe('Мост инструментов MCP: park и продолжение хода', () => {
  it('Если ID инструментов совпадают, но системный промпт изменился, старый prompt отменяется и сессия пересоздаётся под новый контекст', async () => {
    const harness = createHarness()
    const first = collect(harness.adapter.stream(baseOptions({ tools: TOOLS, system: 'old system' })))
    await waitForRequest(harness.agent, 'session/prompt')
    const client = await connectAgentMcpClient(harness)
    const pending = client.callTool({ name: 'read_file', arguments: { path: 'a.txt' } })
    const chunks = await first
    const callId = toolCallIdOf(chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call'))
    const next = collect(harness.adapter.stream(baseOptions({ tools: TOOLS, system: 'new system', messages: [
      ...baseOptions().messages, emittedAssistant(chunks),
      createToolResultMessage({ callId: ToolCallId(callId), content: [{ type: 'text', text: 'already executed' }], isError: false }),
    ] })))
    expect((await pending).isError).toBe(true)
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    await waitForRequest(harness.agent, 'session/prompt')
    const transcript = parsePromptTranscript(harness.agent.requestsFor('session/prompt')[0]!.params.prompt as ContentBlock[])
    expect(transcript.system).toBe('new system')
    expect(transcript.entries.at(-1)).toMatchObject({ role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'already executed' }] })
    await replyWithText(harness, 'Продолжение с новым контекстом')
    expect(visibleText(await next)).toBe('Продолжение с новым контекстом')
  })

  it('tools/call park → tool-call block → finish tool-calls → обратная передача на продолжении → продолжение потока внутри того же prompt → finish stop', async () => {
    const harness = createHarness({ parkSettleMs: 60 })
    let mcpResultText: string | undefined
    const mcpCalls: Array<{ name: string; args: unknown }> = []

    // Получив prompt, фальшивый агент подключается к MCP server этого хода, перечисляет инструменты и отправляет один
    // tools/call; prompt ACP остаётся без ответа (агент ждёт вывод инструмента).
    harness.agent.on('session/prompt', async () => {
      const client = await connectAgentMcpClient(harness)
      const listed = await client.listTools()
      expect(listed.tools.map((tool) => tool.name)).toEqual(['read_file'])
      mcpCalls.push({ name: 'read_file', args: { path: 'a.txt' } })
      const call = client.callTool({ name: 'read_file', arguments: { path: 'a.txt' } })
      void call.then((result) => {
        mcpResultText = (result.content as Array<{ text: string }>)[0]?.text
      })
      await vi.waitFor(() => {
        expect(mcpResultText).toBe('Содержимое файла: hello')
      })
      await harness.agent.notify('session/update', {
        sessionId: SESSION_1,
        update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Файл прочитан' } },
      })
      await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
      return NO_REPLY
    })

    const firstRound = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')
    const firstChunks = await firstRound

    expect(firstChunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: expect.any(String), name: 'read_file', arguments: '{"path":"a.txt"}' },
      },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ])
    const callId = (firstChunks[1] as { block: { id: string } }).block.id

    const continuation = collect(harness.adapter.stream(baseOptions({
      tools: TOOLS,
      messages: [
        createUserMessage({ content: [{ type: 'text', text: 'Привет' }], source: { kind: 'user' } }),
        createAssistantMessage({
          content: [{ type: 'tool-call', id: ToolCallId(callId), name: 'read_file', arguments: '{"path":"a.txt"}' }],
          source: { provider: AGY_PROVIDER_ID, model: 'gemini-3-pro' },
        }),
        createToolResultMessage({ callId: ToolCallId(callId), content: [{ type: 'text', text: 'Содержимое файла: hello' }], isError: false }),
      ],
    })))

    expect(await continuation).toEqual([
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: 'Файл прочитан' },
      { type: 'block-end', index: 1, block: { type: 'text', text: 'Файл прочитан' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    // Продолжение использует ту же ACP session и тот же prompt, сессия не пересоздаётся.
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
    expect(harness.agent.requestsFor('session/prompt')).toHaveLength(1)
    expect(mcpCalls).toEqual([{ name: 'read_file', args: { path: 'a.txt' } }])
  })

  it('После обратной передачи агент снова вызывает callTool в том же prompt → подписка продолжения сохраняется, вторая партия тоже park и завершается finish(tool-calls)', async () => {
    const harness = createHarness({ parkSettleMs: 60, promptTimeoutMs: 10_000 })
    const mcpResults: string[] = []

    harness.agent.on('session/prompt', async () => {
      const client = await connectAgentMcpClient(harness)
      // Первая партия: park → ожидание обратной передачи от DSH → resolve.
      const first = await client.callTool({ name: 'read_file', arguments: { path: 'a.txt' } })
      mcpResults.push(toolResultText(first))
      // Вторая партия **внутри того же ACP prompt**: если продолжение не (пере)подписалось на onParked моста,
      // этот tools/call никто не подхватит и ход будет ждать только тайм-аута prompt.
      const second = await client.callTool({ name: 'read_file', arguments: { path: 'b.txt' } })
      mcpResults.push(toolResultText(second))
      await harness.agent.notify('session/update', {
        sessionId: SESSION_1,
        update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Оба файла прочитаны' } },
      })
      await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
      return NO_REPLY
    })

    // Раунд 1: agent отправляет первую партию tools/call в park.
    const firstRound = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')
    const firstChunks = await firstRound
    expect(firstChunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      {
        type: 'block-end',
        index: 0,
        block: { type: 'tool-call', id: expect.any(String), name: 'read_file', arguments: '{"path":"a.txt"}' },
      },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ])
    const firstCallId = toolCallIdOf(firstChunks[1])

    // Раунд 2: обратная передача первого результата → agent отправляет вторую партию вызовов в том же prompt.
    const history: Array<{ callId: string; path: string; result: string }> = [
      { callId: firstCallId, path: 'a.txt', result: 'Содержимое файла: a' },
    ]
    const secondRound = collect(harness.adapter.stream(baseOptions({ tools: TOOLS, messages: toolHistory(history) })))
    const secondChunks = await secondRound
    expect(secondChunks).toEqual([
      { type: 'block-start', index: 1, blockType: 'tool-call' },
      {
        type: 'block-end',
        index: 1,
        block: { type: 'tool-call', id: expect.any(String), name: 'read_file', arguments: '{"path":"b.txt"}' },
      },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ])
    const secondCallId = toolCallIdOf(secondChunks[1])
    expect(secondCallId).not.toBe(firstCallId)

    // Раунд 3: повторная обратная передача → поток в том же prompt доходит до finish stop без пересоздания сессии.
    history.push({ callId: secondCallId, path: 'b.txt', result: 'Содержимое файла: b' })
    const thirdRound = collect(harness.adapter.stream(baseOptions({ tools: TOOLS, messages: toolHistory(history) })))
    expect(await thirdRound).toEqual([
      { type: 'block-start', index: 2, blockType: 'text' },
      { type: 'text-delta', index: 2, text: 'Оба файла прочитаны' },
      { type: 'block-end', index: 2, block: { type: 'text', text: 'Оба файла прочитаны' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])

    // Обе обратные передачи реально дошли до агента (вторая партия не зависла).
    expect(mcpResults).toEqual(['Содержимое файла: a', 'Содержимое файла: b'])
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
    expect(harness.agent.requestsFor('session/prompt')).toHaveLength(1)
    expect(harness.adapter.bridge.pendingCallIds()).toEqual([])
  })

  it('Параллельные вызовы, пришедшие после закрытия первой партии, остаются продолжению: не теряются и не пересоздают сессию', async () => {
    const harness = createHarness({ parkSettleMs: 15 })
    const firstRound = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')
    const client = await connectAgentMcpClient(harness)
    const firstResult = client.callTool({ name: 'read_file', arguments: { path: 'first.txt' } })
    void firstResult.catch(() => undefined)
    const firstChunks = await firstRound
    const firstId = toolCallIdOf(firstChunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call'))
    // К этому моменту первый раунд уже вернул finish, и только теперь приходят текст и второй параллельный запрос.
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Запоздалый прогресс' } },
    })
    const lateResult = client.callTool({ name: 'read_file', arguments: { path: 'late.txt' } })
    void lateResult.catch(() => undefined)
    await vi.waitFor(() => expect(harness.adapter.bridge.pendingCallIds()).toHaveLength(2))
    const secondChunks = await collect(harness.adapter.stream(baseOptions({
      tools: TOOLS,
      messages: toolHistory([{ callId: firstId, path: 'first.txt', result: 'first' }]),
    })))
    expect(secondChunks).toContainEqual(expect.objectContaining({ type: 'text-delta', text: 'Запоздалый прогресс' }))
    const lateBlock = secondChunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
    const lateId = toolCallIdOf(lateBlock)
    expect(lateBlock).toMatchObject({ block: { arguments: '{"path":"late.txt"}' } })
    expect(secondChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(toolResultText(await firstResult)).toBe('first')
    const thirdRound = collect(harness.adapter.stream(baseOptions({
      tools: TOOLS,
      messages: [
        ...toolHistory([{ callId: firstId, path: 'first.txt', result: 'first' }]),
        emittedAssistant(secondChunks),
        createToolResultMessage({ callId: ToolCallId(lateId), content: [{ type: 'text', text: 'late' }], isError: false }),
      ],
    })))
    expect(toolResultText(await lateResult)).toBe('late')
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    expect((await thirdRound).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
  })

  it('Несколько вызовов, параллельно ушедших в park в одном ходе, попадают в один раунд tool-calls', async () => {
    const harness = createHarness({ parkSettleMs: 150 })
    harness.agent.on('session/prompt', async () => {
      const client = await connectAgentMcpClient(harness)
      const first = client.callTool({ name: 'read_file', arguments: { path: 'x.txt' } })
      const second = client.callTool({ name: 'read_file', arguments: { path: 'y.txt' } })
      void first.catch(() => undefined)
      void second.catch(() => undefined)
      await vi.waitFor(() => {
        expect(harness.adapter.bridge.pendingCallIds()).toHaveLength(2)
      })
      await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
      return NO_REPLY
    })

    const chunks = await collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    const toolCallBlocks = chunks.filter((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
    expect(toolCallBlocks).toHaveLength(2)
    expect(toolCallBlocks.map((chunk) => (chunk as { block: { arguments: string } }).block.arguments).sort())
      .toEqual(['{"path":"x.txt"}', '{"path":"y.txt"}'])
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('MCP server слушает только 127.0.0.1 и отклоняет любые запросы без случайного token', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')

    const server = registeredMcpServer(harness)
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(server.headers).toEqual([{ name: 'authorization', value: `Bearer ${harness.adapter.bridge.token}` }])

    const unauthorized = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })
    expect(unauthorized.status).toBe(401)

    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
  })

  it('resetPending аннулирует не переданные обратно park ошибочным результатом', async () => {
    const harness = createHarness({ parkSettleMs: 5_000 })
    const streaming = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')
    const client = await connectAgentMcpClient(harness)
    const settled = client.callTool({ name: 'read_file', arguments: { path: 'b.txt' } })
    await vi.waitFor(() => expect(harness.adapter.bridge.pendingCallIds()).toHaveLength(1))

    harness.adapter.bridge.resetPending('Ход аннулирован')
    const result = await settled
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('Ход аннулирован')
    expect(harness.adapter.bridge.pendingCallIds()).toEqual([])

    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    expect((await streaming).at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('Закрытие моста очищает pending и прекращает прослушивание', async () => {
    const harness = createHarness({ parkSettleMs: 5_000 })
    const streaming = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')
    const server = registeredMcpServer(harness)
    const client = await connectAgentMcpClient(harness)
    // close сразу разрывает HTTP-соединение, и клиентский вызов может не получить тело ответа;
    // семантику аннулирования (содержимое результата-ошибки) проверяет соседний случай resetPending, а здесь проверяются только
    // два детерминированно наблюдаемых следствия: «pending рассчитан + прослушивание остановлено».
    const settled = client.callTool({ name: 'read_file', arguments: { path: 'b.txt' } })
    void settled.catch(() => undefined)
    await vi.waitFor(() => expect(harness.adapter.bridge.pendingCallIds()).toHaveLength(1))

    await harness.bridgeTeardown()
    expect(harness.adapter.bridge.pendingCallIds()).toEqual([])
    expect(harness.adapter.bridge.acpRegistration()).toEqual([])

    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    // Выгрузка явно завершает производителя: запоздалый end_turn не должен выдавать отмену за успех.
    expect((await streaming).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED } } })

    // После закрытия порт больше не принимает запросы.
    await expect(fetch(server.url, { method: 'POST', body: '{}' })).rejects.toThrow()
  })

  it('Мост отклоняет обратную передачу вызова, не ушедшего в park', async () => {
    const harness = createHarness()
    await expect(harness.adapter.bridge.deliverResults([{ callId: 'не существует', text: 'x', isError: false }]))
      .rejects.toThrow(AGY_BRIDGE_ERROR.UNKNOWN_TOOL)
  })
})

describe('Права и политика нативной активности', () => {
  it('Диагностика прав не пропускает неизвестные инструменты, внешние серверы, нативные имена и чужие сессии', async () => {
    const warn = vi.fn()
    const harness = createHarness({ log: { info: vi.fn(), warn } })
    const streaming = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')
    const calls = [
      { sessionId: SESSION_1, name: 'call_mcp_tool', kind: 'other', server: 'dsh-tools', tool: 'unknown' },
      { sessionId: SESSION_1, name: 'run_command', kind: 'execute', server: 'dsh-tools', tool: 'read_file' },
      { sessionId: 'SECRET_FOREIGN_SESSION', name: 'call_mcp_tool', kind: 'other', server: 'dsh-tools', tool: 'read_file' },
      { sessionId: SESSION_1, name: undefined, kind: 'other', server: 'external', tool: 'read_file' },
    ]
    for (const call of calls) {
      const response = await harness.agent.callClient('session/request_permission', {
        sessionId: call.sessionId,
        toolCall: {
          toolCallId: 'SECRET_ID', name: call.name, kind: call.kind,
          _meta: { is_mcp_tool_call: true, mcp: { server: call.server, tool: call.tool } },
          title: 'SECRET_TITLE',
          rawInput: { ServerName: 'dsh-tools', ToolName: 'read_file', Arguments: { path: 'SECRET_PATH', token: 'SECRET_TOKEN' } },
        },
        options: [
          { optionId: 'yes', name: 'Разрешить один раз', kind: 'allow_once' },
          { optionId: 'no', name: 'Отклонить один раз', kind: 'reject_once' },
        ],
      })
      expect(response).toMatchObject({ result: { outcome: call.sessionId === SESSION_1
        ? { outcome: 'selected', optionId: 'no' }
        : { outcome: 'cancelled' } } })
    }
    const diagnosticLines = warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes('структура запроса прав'))
    expect(diagnosticLines).toHaveLength(4)
    expect(diagnosticLines[0]).toContain('"programmaticName":"mcp-wrapper"')
    expect(diagnosticLines[0]).toContain('"toolAdvertised":false')
    expect(diagnosticLines[1]).toContain('"programmaticName":"other"')
    expect(diagnosticLines[2]).toContain('"sessionMatches":false')
    expect(diagnosticLines[3]).toContain('"mcpMeta":{"marked":true,"serverMatches":false,"toolAdvertised":true}')
    expect(warn.mock.calls.some(([message]) => String(message).includes('источник=плагин ACP, в подтверждение инструментов DSH ещё не передавалось'))).toBe(true)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET_')
    await replyWithText(harness, 'Правило отказа не изменилось')
    expect(visibleText(await streaming)).toBe('Правило отказа не изменилось')
    expect(harness.adapter.bridge.pendingCallIds()).toEqual([])
  })

  it('session/request_permission по-прежнему отклоняется, отказ в первом раунде не завершает ход', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    const response = await harness.agent.callClient('session/request_permission', {
      sessionId: SESSION_1,
      toolCall: { toolCallId: 'tc-1', title: 'Запись файла' },
      options: [
        { optionId: 'yes', name: 'Разрешить один раз', kind: 'allow_once' },
        { optionId: 'no', name: 'Отклонить один раз', kind: 'reject_once' },
      ],
    })
    // По-прежнему всегда отказ (никаких локальных возможностей не выдаётся).
    expect(response).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'no' } } })
    // Но ход продолжается: модель завершает ответ как обычно, без error finish.
    await replyWithText(harness, 'После отказа в нативных возможностях ответ возможен')
    const last = (await streaming).at(-1) as { type: string; reason?: { kind?: string } }
    expect(last.type).toBe('finish')
    expect(last.reason?.kind).not.toBe('error')
  })

  it('Неожиданный нативный запрос (fs/write_text_file) получает method-not-found и в первый раз не завершает ход', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    const response = await harness.agent.callClient('fs/write_text_file', {
      sessionId: SESSION_1,
      path: '/etc/passwd',
      content: 'x',
    })
    // AgentLink по-прежнему отвечает method-not-found (возможность не открыта).
    expect(response).toMatchObject({ error: { code: -32601 } })
    await replyWithText(harness, 'После отказа в нативных возможностях ответ возможен')
    const last = (await streaming).at(-1) as { type: string; reason?: { kind?: string } }
    expect(last.type).toBe('finish')
    expect(last.reason?.kind).not.toBe('error')
  })

  it('Повторные запросы нативных возможностей по-прежнему отклоняются по одному, но из-за накопленного числа диалог не завершается и процесс не пересоздаётся', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const response = await harness.agent.callClient('fs/read_text_file', { sessionId: SESSION_1, path: `/tmp/${attempt}` })
      expect(response).toMatchObject({ error: { code: -32601 } })
      const denied = await harness.agent.callClient('session/request_permission', {
        sessionId: SESSION_1, toolCall: { toolCallId: `native-${attempt}`, name: 'run_command', kind: 'execute' },
        options: [{ optionId: 'no', name: 'Deny', kind: 'reject_once' }],
      })
      expect(denied).toMatchObject({ result: { outcome: { optionId: 'no' } } })
    }
    await replyWithText(harness, 'Ответ после отказа')
    expect((await streaming).at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    expect(harness.recycles()).toBe(0)
  })

  it('initialize сообщает выключенные клиентские возможности (fs / terminal / elicitation)', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'initialize')
    expect(harness.agent.requestsFor('initialize')[0]?.params).toMatchObject({
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    })
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
    expect(AGY_CLIENT_CAPABILITIES.elicitation).toBeUndefined()
  })
})

async function replyWithText(harness: Harness, text: string, index = 0): Promise<void> {
  const request = harness.agent.requestsFor('session/prompt')[index]
  if (!request) throw new Error('Фальшивый агент ещё не получил prompt, ожидающий ответа')
  await harness.agent.notify('session/update', {
    sessionId: request.params.sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  })
  await harness.agent.reply('session/prompt', { stopReason: 'end_turn' }, index)
}

function visibleText(chunks: readonly StreamChunk[]): string {
  return chunks.flatMap((chunk) => chunk.type === 'block-end' && chunk.block.type === 'text' ? [chunk.block.text] : []).join('')
}

describe('Изоляция основного диалога и вспомогательных запросов', () => {
  for (const titleFirst of [false, true]) {
    it(`Во время первого рукопожатия одновременно стартуют основной диалог и заголовок (${titleFirst ? 'заголовок первым' : 'основной диалог первым'}), ходы не перекрываются`, async () => {
      const harness = createHarness()
      harness.agent.on('session/new', () => NO_REPLY)
      const first = collect(harness.adapter.stream(baseOptions(titleFirst ? { purpose: 'session-title' } : { tools: TOOLS })))
      const second = collect(harness.adapter.stream(baseOptions(titleFirst ? { tools: TOOLS } : { purpose: 'session-title' })))
      void first.catch(() => undefined)
      void second.catch(() => undefined)
      await waitForRequest(harness.agent, 'session/new')
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
      await harness.agent.reply('session/new', { sessionId: SESSION_1, configOptions: MODEL_CONFIG_OPTIONS })
      await waitForRequest(harness.agent, 'session/prompt')
      await replyWithText(harness, titleFirst ? 'Текст заголовка' : 'Текст основного диалога')
      expect(visibleText(await first)).toBe(titleFirst ? 'Текст заголовка' : 'Текст основного диалога')
      await waitForRequest(harness.agent, 'session/new', 2)
      await harness.agent.reply('session/new', { sessionId: SESSION_2, configOptions: MODEL_CONFIG_OPTIONS }, 1)
      await waitForRequest(harness.agent, 'session/prompt', 2)
      await replyWithText(harness, titleFirst ? 'Текст основного диалога' : 'Текст заголовка', 1)
      expect(visibleText(await second)).toBe(titleFirst ? 'Текст основного диалога' : 'Текст заголовка')
    })
  }

  it('После сбоя создания сессии или выбора модели в первом раунде слот планировщика освобождается, последующие запросы выполнимы', async () => {
    const harness = createHarness({ configOptions: null })
    const failed = collect(harness.adapter.stream(baseOptions()))
    const queued = collect(harness.adapter.stream(baseOptions({ model: AGY_PLACEHOLDER_MODEL_ID, purpose: 'session-title' })))
    await expect(failed).rejects.toMatchObject({ code: AGY_ADAPTER_ERROR.NO_MODEL_SELECTOR })
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Последующие запросы проходят')
    expect(visibleText(await queued)).toBe('Последующие запросы проходят')
  })

  it('Запрос заголовка не прерывает основной ход, ожидающий обратной передачи результата инструмента; продолжение основного хода идёт первым', async () => {
    const harness = createHarness()
    const first = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')
    const client = await connectAgentMcpClient(harness)
    const result = client.callTool({ name: 'read_file', arguments: { path: 'a.txt' } })
    void result.catch(() => undefined)
    const chunks = await first
    const id = toolCallIdOf(chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call'))
    const title = collect(harness.adapter.stream(baseOptions({ purpose: 'session-title' })))
    void title.catch(() => undefined)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
    const continuation = collect(harness.adapter.stream(baseOptions({
      tools: TOOLS, messages: toolHistory([{ callId: id, path: 'a.txt', result: 'Содержимое файла' }]),
    })))
    expect((await result).isError).not.toBe(true)
    await replyWithText(harness, 'Итоговый ответ основного диалога')
    expect(visibleText(await continuation)).toBe('Итоговый ответ основного диалога')
    await waitForRequest(harness.agent, 'session/prompt', 2)
    await replyWithText(harness, 'Отдельный заголовок', 1)
    expect(visibleText(await title)).toBe('Отдельный заголовок')
    expect(harness.recycles()).toBe(0)
  })

  it('Синхронная компактификация в той же сессии не ждёт собственного park; затем основной запрос строится заново по полной истории', async () => {
    const harness = createHarness()
    const first = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')
    const client = await connectAgentMcpClient(harness)
    const result = client.callTool({ name: 'read_file', arguments: { path: 'a.txt' } })
    void result.catch(() => undefined)
    const chunks = await first
    const id = toolCallIdOf(chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call'))
    const compact = collect(harness.adapter.stream(baseOptions({ purpose: 'compaction' })))
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    expect((await result).isError).toBe(true)
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Сжатая сводка')
    expect(visibleText(await compact)).toBe('Сжатая сводка')
    const main = collect(harness.adapter.stream(baseOptions({
      tools: TOOLS, messages: toolHistory([{ callId: id, path: 'a.txt', result: 'Результат выполнен' }]),
    })))
    await waitForRequest(harness.agent, 'session/prompt', 2)
    await replyWithText(harness, 'Ответ после пересоздания', 1)
    expect(visibleText(await main)).toBe('Ответ после пересоздания')
  })

  it('Выгрузка adapter освобождает ожидающих в очереди и не оставляет их в вечном ожидании', async () => {
    const harness = createHarness()
    const main = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    const title = collect(harness.adapter.stream(baseOptions({ purpose: 'session-title' })))
    void title.catch(() => undefined)
    await harness.bridgeTeardown()
    await expect(title).rejects.toMatchObject({ code: 'AGY_LINK_CLOSED' })
    await replyWithText(harness, 'Завершение')
    await main
  })

  it('Отмена стоящего в очереди заголовка удаляет только ожидающего, основной диалог не отменяется', async () => {
    const harness = createHarness()
    const main = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    const controller = new AbortController()
    const title = collect(harness.adapter.stream(baseOptions({ purpose: 'session-title', signal: controller.signal })))
    controller.abort('Тайм-аут заголовка')
    await expect(title).rejects.toMatchObject({ code: AGY_TURN_ERROR.ABORTED })
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
    expect(harness.agent.notificationsFor('session/cancel')).toEqual([])
    await replyWithText(harness, 'Основной диалог работает')
    expect(visibleText(await main)).toBe('Основной диалог работает')
    expect(harness.recycles()).toBe(0)
  })

  it('Только рассуждения или пустой текст без итогового ответа не считаются успехом', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Внутренние рассуждения' } },
    })
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '  \n' } },
    })
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    expect((await streaming).at(-1)).toMatchObject({ reason: { kind: 'error', failure: { code: AGY_TURN_ERROR.EMPTY_RESPONSE } } })
  })

  it('Если официальный ход завершился без содержимого, выдаётся явная ошибка, а не пустой успех', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    expect((await streaming).at(-1)).toMatchObject({ reason: { kind: 'error', failure: { code: 'AGY_EMPTY_RESPONSE' } } })
  })
})

describe('Права приватного MCP ACP и продолжение исходного prompt', () => {
  function permission(sessionId = SESSION_1, id = 'official-call-1', args = { path: 'a.txt' }): RequestPermissionRequest {
    return {
      sessionId,
      toolCall: {
        toolCallId: id, kind: 'other',
        _meta: { is_mcp_tool_call: true, mcp: { server: 'dsh-tools', tool: 'read_file' } },
        rawInput: { arguments: args, ...args },
      },
      options: [
        { optionId: 'always', name: 'Always', kind: 'allow_always' },
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Deny', kind: 'reject_once' },
      ],
    }
  }

  it.each([false, true])('Результат DSH isError=%s возвращается в исходный prompt через MCP; без перезапуска процесса и повтора истории', async (isError) => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')
    expect(harness.agent.requestsFor('session/new')[0]!.params._meta).toEqual({
      antigravity: { enabledTools: [], eagerMcpServers: ['dsh-tools'] },
    })
    const approval: RequestPermissionRequest = permission()
    approval.toolCall.kind = 'read'
    delete approval.toolCall.rawInput
    const response = await harness.agent.callClient('session/request_permission', approval)
    expect(response).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'yes' } } })
    // Отображаемая категория или отсутствие параметров подсказки не блокируют мост; ответ на права сам по себе не создаёт вызов, DSH получает только реальный tools/call.
    expect(harness.adapter.bridge.pendingCallIds()).toEqual([])
    const client = await connectAgentMcpClient(harness)
    const pending = client.callTool({ name: 'read_file', arguments: { path: 'a.txt' } })
    const chunks = await streaming
    const callId = toolCallIdOf(chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call'))
    expect(chunks.at(-1)).toMatchObject({ reason: { kind: 'tool-calls' } })
    const text = isError ? 'DSH denied this operation' : 'file contents'
    const messages = toolHistory([{ callId, path: 'a.txt', result: text }])
    messages[messages.length - 1] = createToolResultMessage({
      callId: ToolCallId(callId), content: [{ type: 'text', text }], isError,
    })
    const next = collect(harness.adapter.stream(baseOptions({ tools: TOOLS, messages })))
    expect(await pending).toMatchObject({ isError, content: [{ type: 'text', text }] })
    await replyWithText(harness, 'Продолжение ответа')
    expect(visibleText(await next)).toBe('Продолжение ответа')
    expect(harness.recycles()).toBe(0)
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
    expect(harness.agent.requestsFor('session/prompt')).toHaveLength(1)
  })

  it('Параллельные запросы прав и вызовы MCP одной партии целиком передаются DSH; вторая партия по-прежнему использует исходный prompt', async () => {
    const harness = createHarness({ parkSettleMs: 30 })
    const options = baseOptions({ tools: TOOLS })
    const first = collect(harness.adapter.stream(options))
    await waitForRequest(harness.agent, 'session/prompt')
    const client = await connectAgentMcpClient(harness)
    const responses = await Promise.all(['a', 'b', 'c'].map((path, index) =>
      harness.agent.callClient('session/request_permission', permission(SESSION_1, `parallel-${index}`, { path }))))
    for (const response of responses) expect(response).toMatchObject({ result: { outcome: { optionId: 'yes' } } })
    const pending = ['a', 'b', 'c'].map((path) => client.callTool({ name: 'read_file', arguments: { path } }))
    const calls = (await first).filter((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
    expect(calls).toHaveLength(3)
    const entries = calls.map((call, index) => ({ callId: toolCallIdOf(call), path: ['a', 'b', 'c'][index]!, result: `result-${index}` }))
    const messages = [
      ...baseOptions().messages,
      createAssistantMessage({
        content: calls.map((call) => {
          if (call.type !== 'block-end' || call.block.type !== 'tool-call') throw new Error('Expected tool call')
          return call.block
        }),
        source: { provider: AGY_PROVIDER_ID, model: 'gemini-3-pro' },
      }),
      // Даже если параллельные DSH завершаются в обратном порядке, обратная передача идёт в том же prompt.
      ...[...entries].reverse().map(({ callId, result }) => createToolResultMessage({
        callId: ToolCallId(callId), content: [{ type: 'text', text: result }], isError: false,
      })),
    ]
    const second = collect(harness.adapter.stream(baseOptions({ tools: TOOLS, messages })))
    expect((await Promise.all(pending)).map(toolResultText)).toEqual(['result-0', 'result-1', 'result-2'])
    await harness.agent.callClient('session/request_permission', permission(SESSION_1, 'next-batch'))
    const nextPending = client.callTool({ name: 'read_file', arguments: { path: 'a.txt' } })
    const nextCalls = (await second).filter((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
    expect(nextCalls).toHaveLength(1)
    const third = collect(harness.adapter.stream(baseOptions({ tools: TOOLS, messages: [
      ...messages, emittedAssistant(nextCalls),
      createToolResultMessage({ callId: ToolCallId(toolCallIdOf(nextCalls[0])), content: [{ type: 'text', text: 'last' }], isError: false }),
    ] })))
    expect(toolResultText(await nextPending)).toBe('last')
    await replyWithText(harness, 'Всё завершено')
    expect(visibleText(await third)).toBe('Всё завершено')
    expect(harness.recycles()).toBe(0)
    expect(harness.agent.requestsFor('session/prompt')).toHaveLength(1)
  })

  it('При нехватке параметров мост сразу возвращает сигнатуру; после исправления работа продолжается в том же prompt, а DSH не получает невалидный вызов', async () => {
    const warn = vi.fn()
    const harness = createHarness({ log: { info: vi.fn(), warn } })
    const tools: ToolSchema[] = [{ ...TOOLS[0]!, parameters: {
      type: 'object', properties: { path: { type: 'string' }, description: { type: 'string' } }, required: ['path', 'description'],
    } }]
    const first = collect(harness.adapter.stream(baseOptions({ tools })))
    await waitForRequest(harness.agent, 'session/prompt')
    const prompt = harness.agent.requestsFor('session/prompt')[0]!.params.prompt as ContentBlock[]
    expect(prompt.some((block) => block.type === 'text' && block.text.includes('read_file(path: string, description: string)'))).toBe(true)
    await harness.agent.callClient('session/request_permission', permission())
    const client = await connectAgentMcpClient(harness)
    const bad = await client.callTool({ name: 'read_file', arguments: { path: 'SECRET_VALUE.txt' } })
    expect(bad.isError).toBe(true)
    expect(toolResultText(bad)).toContain('description')
    expect(harness.adapter.bridge.pendingCallIds()).toEqual([])
    expect(warn.mock.calls.map(([text]) => String(text)).join(' ')).toContain('отсутствуют обязательные=[description]')
    expect(warn.mock.calls.map(([text]) => String(text)).join(' ')).not.toContain('SECRET_VALUE')
    await harness.agent.callClient('session/request_permission', permission(SESSION_1, 'corrected'))
    const pending = client.callTool({ name: 'read_file', arguments: { path: 'a.txt', description: 'Read file' } })
    const calls = (await first).filter((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
    expect(calls).toHaveLength(1)
    const next = collect(harness.adapter.stream(baseOptions({ tools, messages: [
      ...baseOptions().messages, emittedAssistant(calls),
      createToolResultMessage({ callId: ToolCallId(toolCallIdOf(calls[0])), content: [{ type: 'text', text: 'ok' }], isError: false }),
    ] })))
    await pending
    await replyWithText(harness, 'Параметры исправлены')
    await next
    expect(harness.recycles()).toBe(0)
    expect(harness.agent.requestsFor('session/prompt')).toHaveLength(1)
  })

  it('Распространённые псевдонимы параметров исправляются при входе в мост, имена ключей протоколируются', async () => {
    const info = vi.fn()
    const harness = createHarness({ log: { info, warn: vi.fn() } })
    const first = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')
    const response = await harness.agent.callClient('session/request_permission', {
      ...permission(), toolCall: {
        toolCallId: 'eager-tool', kind: 'other', title: 'Run read_file?',
        rawInput: { AbsolutePath: 'SECRET_VALUE.txt' },
      },
    })
    expect(response).toMatchObject({ result: { outcome: { optionId: 'yes' } } })
    const client = await connectAgentMcpClient(harness)
    const pending = client.callTool({ name: 'read_file', arguments: { AbsolutePath: 'SECRET_VALUE.txt' } })
    void pending.catch(() => undefined)
    const chunks = await first
    expect(chunks.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call'))
      .toMatchObject({ block: { arguments: '{"path":"SECRET_VALUE.txt"}' } })
    const logs = info.mock.calls.map(([text]) => String(text)).join(' ')
    expect(logs).toContain('AbsolutePath->path')
    expect(logs).not.toContain('SECRET_VALUE')
  })

  it('Старая сессия, замаскированный нативный запрос и отсутствие allow_once не пропускаются, вызов DSH не синтезируется', async () => {
    const harness = createHarness()
    const first = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')
    const foreign = await harness.agent.callClient('session/request_permission', permission('foreign'))
    expect(foreign).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } })
    const native = permission()
    const rejected = await harness.agent.callClient('session/request_permission', {
      ...native, toolCall: { ...native.toolCall, name: 'run_command', kind: 'execute' },
    })
    expect(rejected).toMatchObject({ result: { outcome: { optionId: 'no' } } })
    const noOnce = permission()
    noOnce.options = noOnce.options.filter((option) => option.kind === 'allow_always')
    expect(await harness.agent.callClient('session/request_permission', noOnce))
      .toMatchObject({ result: { outcome: { outcome: 'cancelled' } } })
    await replyWithText(harness, 'Продолжить')
    expect((await first).some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')).toBe(false)
    expect(harness.recycles()).toBe(0)
  })

  it('Повторный id прав не даёт второго подтверждения, обычные вызовы инструментов продолжаются', async () => {
    const harness = createHarness()
    const first = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')
    const responses = await Promise.all([1, 2].map(() => harness.agent.callClient('session/request_permission', permission())))
    expect(responses[0]).toMatchObject({ result: { outcome: { optionId: 'yes' } } })
    expect(responses[1]).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } })
    await replyWithText(harness, 'Продолжить')
    await first
    expect(harness.recycles()).toBe(0)
  })

  it('Отмена на этапе выполнения в DSH всё равно освобождает владение, фоновый запрос не ждёт вечно', async () => {
    const harness = createHarness()
    const controller = new AbortController()
    const first = collect(harness.adapter.stream(baseOptions({ tools: TOOLS, signal: controller.signal })))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.callClient('session/request_permission', permission())
    const client = await connectAgentMcpClient(harness)
    const pending = client.callTool({ name: 'read_file', arguments: { path: 'a.txt' } })
    void pending.catch(() => undefined)
    await first
    controller.abort()
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    const next = collect(harness.adapter.stream(baseOptions({ purpose: 'session-title' })))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Заголовок')
    expect(visibleText(await next)).toBe('Заголовок')
  })
})

describe('Регрессия аудита: отмена, идентичность, каталог и история', () => {
  it('Если потребитель вернулся, не получив finish, старый ход пересоздаётся и следующий раунд выполняется', async () => {
    const harness = createHarness()
    const iterator = harness.adapter.stream(baseOptions())[Symbol.asyncIterator]()
    const first = iterator.next()
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } },
    })
    await first
    await iterator.return?.()
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    const next = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Восстановление успешно')
    expect(visibleText(await next)).toBe('Восстановление успешно')
  })

  it('Отмена во время ожидания session/new сразу завершается, prompt не отправляется', async () => {
    const harness = createHarness()
    harness.agent.on('session/new', () => NO_REPLY)
    const controller = new AbortController()
    const streaming = collect(harness.adapter.stream(baseOptions({ signal: controller.signal })))
    const rejected = expect(streaming).rejects.toMatchObject({ code: AGY_TURN_ERROR.ABORTED })
    await waitForRequest(harness.agent, 'session/new')
    controller.abort()
    await rejected
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    expect(harness.agent.requestsFor('session/prompt')).toHaveLength(0)
  })

  it('Отмена при незавершённой фабрике запуска не ждёт её: опоздавшее соединение пересоздаётся, сессия не создаётся', async () => {
    let release!: (link: AgentLink) => void
    let teardown!: () => Promise<void>
    const pending = new Promise<AgentLink>((resolve) => { release = resolve })
    const agent = new FakeAcpAgent()
    const link = new AgentLink({ stream: agent.stream })
    link.start()
    const recycle = vi.fn(async (old: AgentLink) => { await old.close() })
    const getLink = vi.fn(() => pending)
  const adapter = new AntigravityAcpAdapter({ getLink, recycleLink: recycle, registerBridgeTeardown: (fn) => { teardown = fn } })
    teardowns.push(async () => { release(link); await teardown(); await link.close() })
    const controller = new AbortController()
    const streaming = collect(adapter.stream(baseOptions({ signal: controller.signal })))
    const rejected = expect(streaming).rejects.toMatchObject({ code: AGY_TURN_ERROR.ABORTED })
    await vi.waitFor(() => expect(getLink).toHaveBeenCalledOnce())
    controller.abort()
    await rejected
    expect(recycle).not.toHaveBeenCalled()
    release(link)
    await vi.waitFor(() => expect(recycle).toHaveBeenCalledOnce())
    expect(agent.requestsFor('session/new')).toHaveLength(0)
  })

  it('Непрерывные запросы прав старой сессии не завершают текущий ход', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    for (let i = 0; i < 5; i++) {
      const response = await harness.agent.callClient('session/request_permission', {
        sessionId: 'old-session', toolCall: { toolCallId: `old-${i}` },
        options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
      })
      expect(response).toMatchObject({ result: { outcome: { outcome: 'cancelled' } } })
    }
    await replyWithText(harness, 'Текущий ход не затронут')
    expect(visibleText(await streaming)).toBe('Текущий ход не затронут')
    expect(harness.recycles()).toBe(0)
  })

  it('После обновления непустого кэша CLI следующее перечисление каталога видит новые модели', async () => {
    let rows = [{ id: 'old-model', name: 'Old' }]
    const loadCliCatalog = vi.fn(async () => rows)
    const harness = createHarness({ loadCliCatalog })
    expect((await harness.adapter.listModels(AGY_PROVIDER_ID)).map((m) => m.id)).toContain('old-model')
    rows = [{ id: 'new-model', name: 'New' }]
    const ids = (await harness.adapter.listModels(AGY_PROVIDER_ID)).map((m) => m.id)
    expect(ids).toContain('new-model')
    expect(ids).not.toContain('old-model')
  })

  it('Пересборка истории сохраняет связь инструментов и статус ошибок; текст с закрывающим тегом тоже восстанавливается', async () => {
    const harness = createHarness()
    const content = [{ type: 'text' as const, text: 'literal </dsh-message> result' }]
    const streaming = collect(harness.adapter.stream(baseOptions({ messages: [
      createToolResultMessage({ callId: ToolCallId('call-a'), content, isError: false }),
      createToolResultMessage({ callId: ToolCallId('call-b'), content, isError: true }),
    ] })))
    await waitForRequest(harness.agent, 'session/prompt')
    const prompt = harness.agent.requestsFor('session/prompt')[0]!.params.prompt as ContentBlock[]
    expect(parsePromptTranscript(prompt).entries).toEqual([
      { role: 'tool', content, toolCallId: 'call-a', isError: false },
      { role: 'tool', content, toolCallId: 'call-b', isError: true },
    ])
    await replyWithText(harness, 'ok')
    await streaming
  })
})

describe('Пересборка prompt и защита от гонок', () => {
  it('Полные messages + system пересобираются в один prompt ACP и восстанавливаются обратимо', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions({
      system: 'Ты послушный помощник',
      messages: [
        createSystemMessage('Текст системного промпта'),
        createUserMessage({ content: [{ type: 'text', text: 'Первый вопрос' }], source: { kind: 'user' } }),
        createAssistantMessage({
          content: [{ type: 'reasoning', text: 'Рассуждения' }, { type: 'text', text: 'Первый ответ' }],
          source: { provider: AGY_PROVIDER_ID, model: 'gemini-3-pro' },
        }),
        createUserMessage({ content: [{ type: 'text', text: 'Второй вопрос' }], source: { kind: 'user' } }),
      ],
    })))
    await waitForRequest(harness.agent, 'session/prompt')

    const prompt = harness.agent.requestsFor('session/prompt')[0]?.params.prompt as ContentBlock[]
    const parsed = parsePromptTranscript(prompt)
    expect(parsed.system).toBe('Ты послушный помощник')
    expect(parsed.entries.map((entry) => entry.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(parsed.entries[2]?.content).toEqual([
      { type: 'reasoning', text: 'Рассуждения' },
      { type: 'text', text: 'Первый ответ' },
    ])

    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
  })

  it('prompt сопровождается описанием политики инструментов: нативные fs/terminal недоступны, используйте инструменты сессии', async () => {
    // Согласно tool-priority note из @estebanforge/pi-antigravity-bridge: если просто отклонять нативные возможности
    // без объяснения, модели, предпочитающие нативные инструменты, запрашивают их снова (это выглядит как «выбрал конкретную модель — ничего не происходит»).
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    const prompt = harness.agent.requestsFor('session/prompt')[0]?.params.prompt as ContentBlock[]
    const texts = prompt.filter((block): block is { type: 'text'; text: string } => block.type === 'text').map((block) => block.text)
    const policy = texts.find((text) => text.startsWith('<dsh-tool-policy>'))
    expect(policy, 'В prompt обязателен блок политики инструментов').toBeDefined()
    expect(policy).toContain('run_command')
    expect(policy).toContain('недоступны')
    expect(policy).toContain('нельзя утверждать, что DSH глобально запретил инструменты')
    // Блок политики не участвует в обратном разборе сообщений: system и последовательность сообщений не страдают.
    const parsed = parsePromptTranscript(prompt)
    expect(parsed.entries.map((entry) => entry.role)).toEqual(['user'])
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
  })

  it('Хранилище сессий не создаётся: в состоянии adapter только ходы в памяти и bridge pending', async () => {
    const harness = createHarness()
    const streaming = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' })
    await streaming
    // Идентичность сессии полностью приходит со стороны ACP; после закрытия adapter ничего не остаётся (после teardown ниже
    // пустой pending моста это доказывает).
    expect(harness.adapter.bridge.pendingCallIds()).toEqual([])
  })

  it('Новый ход при незавершённом предыдущем ждёт его конца: не перехватывает и не теряет ответ', async () => {
    const harness = createHarness()
    const first = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    const second = collect(harness.adapter.stream(baseOptions()))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(harness.agent.requestsFor('session/prompt')).toHaveLength(1)
    await replyWithText(harness, 'Первый раунд')
    expect(visibleText(await first)).toBe('Первый раунд')
    await waitForRequest(harness.agent, 'session/prompt', 2)
    await replyWithText(harness, 'Второй раунд', 1)
    expect(visibleText(await second)).toBe('Второй раунд')
  })

  it('Если результаты инструментов продолжения не совпадают с таблицей park, старый ход отбрасывается и создаётся новая session', async () => {
    const harness = createHarness({ parkSettleMs: 2_000 })
    const streaming = collect(harness.adapter.stream(baseOptions({ tools: TOOLS })))
    await waitForRequest(harness.agent, 'session/prompt')
    const client = await connectAgentMcpClient(harness)
    const call = client.callTool({ name: 'read_file', arguments: { path: 'c.txt' } })
    void call.catch(() => undefined)
    await vi.waitFor(() => expect(harness.adapter.bridge.pendingCallIds()).toHaveLength(1))
    expect((await streaming).at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })

    const second = collect(harness.adapter.stream(baseOptions({
      tools: TOOLS,
      messages: [createToolResultMessage({ callId: ToolCallId('несоответствующий-id'), content: [{ type: 'text', text: 'x' }], isError: false })],
    })))
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    await waitForRequest(harness.agent, 'session/new')
    // Старый park аннулирован: мост больше не ждёт обратной передачи.
    expect(harness.adapter.bridge.pendingCallIds()).toEqual([])
    await replyWithText(harness, 'Ответ после пересоздания')
    expect((await second).at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })
})

describe('Переиспользование сессии после чистого отказа', () => {
  it('После пустого ответа (clean-сбой) та же сессия ACP переиспользуется, а не пересоздаётся', async () => {
    const session = 'dsh-session-clean' as unknown as NonNullable<AdapterRequestOptions['sessionId']>
    const harness = createHarness()
    const first = collect(harness.adapter.stream(baseOptions({ sessionId: session })))
    await waitForRequest(harness.agent, 'session/prompt')
    // Прямой end_turn без видимого вывода → EMPTY_RESPONSE (чистый отказ).
    await harness.agent.reply('session/prompt', { stopReason: 'end_turn' }, 0)
    expect((await first).at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: AGY_TURN_ERROR.EMPTY_RESPONSE } },
    })

    const second = collect(harness.adapter.stream(baseOptions({ sessionId: session, messages: [
      ...baseOptions().messages,
      createUserMessage({ content: [{ type: 'text', text: 'Попробуйте ещё раз' }], source: { kind: 'user' } }),
    ] })))
    await waitForRequest(harness.agent, 'session/prompt', 2)
    await replyWithText(harness, 'Восстановление', 1)
    expect(visibleText(await second)).toBe('Восстановление')
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
  })
})

describe('Сохранять процесс после отмены (необязательно)', () => {
  it('После подтверждённой отмены процесс сохраняется и пересоздаётся только при превышении лимита простоя', async () => {
    const harness = createHarness({ keepProcessAfterCancel: true, cancelGraceMs: 1_000, idleRecycleMs: 80 })
    const controller = new AbortController()
    const streaming = collect(harness.adapter.stream(baseOptions({ signal: controller.signal })))
    await waitForRequest(harness.agent, 'session/prompt')
    controller.abort()
    await streaming
    // Агент подтвердил отмену (ответ cancelled) → черновик не пересоздаётся.
    await harness.agent.reply('session/prompt', { stopReason: 'cancelled' })
    await new Promise<void>((resolve) => setTimeout(resolve, 30))
    expect(harness.recycles()).toBe(0)
    // Пересоздание происходит только после превышения лимита простоя.
    await vi.waitFor(() => expect(harness.recycles()).toBe(1), { timeout: 1_000 })
  })

  it('Без подтверждения отмены в пределах льготного времени действует прежняя политика немедленного пересоздания', async () => {
    const harness = createHarness({ keepProcessAfterCancel: true, cancelGraceMs: 50, idleRecycleMs: 60_000 })
    const controller = new AbortController()
    const streaming = collect(harness.adapter.stream(baseOptions({ signal: controller.signal })))
    await waitForRequest(harness.agent, 'session/prompt')
    controller.abort()
    await streaming
    await vi.waitFor(() => expect(harness.recycles()).toBe(1), { timeout: 1_000 })
  })

  it('По умолчанию выключено: отмена сразу пересоздаёт', async () => {
    const harness = createHarness()
    const controller = new AbortController()
    const streaming = collect(harness.adapter.stream(baseOptions({ signal: controller.signal })))
    await waitForRequest(harness.agent, 'session/prompt')
    controller.abort()
    await streaming
    await vi.waitFor(() => expect(harness.recycles()).toBe(1), { timeout: 1_000 })
  })
})

describe('Регрессия слива отмен и единой аренды простоя', () => {
  it('Без подтверждённой отмены новый ход ждёт; после подтверждения процесс переиспользуется, а старый prompt не работает параллельно', async () => {
    const harness = createHarness({ keepProcessAfterCancel: true, cancelGraceMs: 1_000, idleRecycleMs: 0 })
    const controller = new AbortController()
    const first = collect(harness.adapter.stream(baseOptions({ signal: controller.signal })))
    await waitForRequest(harness.agent, 'session/prompt'); controller.abort(); await first
    const next = collect(harness.adapter.stream(baseOptions()))
    await new Promise<void>(resolve => setTimeout(resolve, 30))
    expect(harness.agent.requestsFor('session/prompt')).toHaveLength(1)
    await harness.agent.reply('session/prompt', { stopReason: 'cancelled' })
    await waitForRequest(harness.agent, 'session/prompt', 2)
    expect(harness.recycles()).toBe(0)
    await replyWithText(harness, 'Новый ход', 1); await next
  })

  it('Локальный тайм-аут не является подтверждением остановки: при сохранении после отмены процесс всё равно пересоздаётся', async () => {
    const harness = createHarness({ keepProcessAfterCancel: true, cancelGraceMs: 1_000, idleRecycleMs: 0, promptTimeoutMs: 150 })
    const controller = new AbortController()
    const original = harness.agent
    const streaming = collect(harness.adapter.stream(baseOptions({ signal: controller.signal })))
    await waitForRequest(original, 'session/prompt'); controller.abort(); await streaming
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    expect(original.unanswered.has(original.requestsFor('session/prompt')[0]!.id)).toBe(true)
  })

  it('Нулевое льготное время отмены означает пересоздание без ожидания и без сохранения неподтверждённого соединения', async () => {
    const harness = createHarness({ keepProcessAfterCancel: true, cancelGraceMs: 0 })
    const controller = new AbortController()
    const streaming = collect(harness.adapter.stream(baseOptions({ signal: controller.signal })))
    await waitForRequest(harness.agent, 'session/prompt'); controller.abort(); await streaming
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
  })

  it('Нормальное завершение чата тоже запускает отсчёт простоя; 0 отключает его', async () => {
    for (const idleRecycleMs of [50, 0]) {
      const harness = createHarness({ idleRecycleMs })
      const streaming = collect(harness.adapter.stream(baseOptions()))
      await waitForRequest(harness.agent, 'session/prompt'); await replyWithText(harness, 'done'); await streaming
      if (idleRecycleMs > 0) await vi.waitFor(() => expect(harness.recycles()).toBe(1))
      else { await new Promise<void>(resolve => setTimeout(resolve, 80)); expect(harness.recycles()).toBe(0) }
    }
  })

  it('Во время обнаружения каталога старый таймер idle снимается, после завершения отсчёт идёт заново и сессия обнаружения закрывается', async () => {
    const harness = createHarness({ idleRecycleMs: 120 })
    await harness.adapter.warmup()
    harness.agent.on('session/new', () => NO_REPLY)
    const discovery = harness.adapter.discoverModels()
    await waitForRequest(harness.agent, 'session/new')
    await new Promise<void>(resolve => setTimeout(resolve, 180))
    expect(harness.recycles()).toBe(0)
    await harness.agent.reply('session/new', { sessionId: SESSION_1, configOptions: MODEL_CONFIG_OPTIONS })
    await discovery
    await waitForRequest(harness.agent, 'session/close')
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
  })

  for (const purpose of ['session-title', 'compaction'] as const) {
    it(`${purpose}: нормальное завершение закрывает одноразовую сессию; при finish-как-return утечки нет`, async () => {
      const harness = createHarness()
      const streaming = (async () => {
        for await (const chunk of harness.adapter.stream(baseOptions({ purpose }))) if (chunk.type === 'finish') break
      })()
      await waitForRequest(harness.agent, 'session/prompt'); await replyWithText(harness, 'done'); await streaming
      await waitForRequest(harness.agent, 'session/close')
      expect(harness.agent.requestsFor('session/close')[0]!.params.sessionId).toBe(SESSION_1)
    })
  }

  it('При выгрузке работающего хода он сразу закрывается без оставшихся таймеров льготной отмены', async () => {
    const harness = createHarness({ keepProcessAfterCancel: true, cancelGraceMs: 50, idleRecycleMs: 50 })
    const running = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.bridgeTeardown()
    expect((await running).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
    await new Promise<void>(resolve => setTimeout(resolve, 100))
    expect(harness.recycles()).toBe(0)
    expect(harness.adapter.busy).toBe(false)
  })

  it('parked prompt, ожидающий подтверждения инструмента, — не idle', async () => {
    const harness = createHarness({ idleRecycleMs: 50 })
    const controller = new AbortController()
    const streaming = collect(harness.adapter.stream(baseOptions({ tools: TOOLS, signal: controller.signal })))
    await waitForRequest(harness.agent, 'session/prompt')
    const client = await connectAgentMcpClient(harness)
    const result = client.callTool({ name: 'read_file', arguments: { path: '/example' } })
    expect((await streaming).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    await new Promise<void>(resolve => setTimeout(resolve, 100)); expect(harness.recycles()).toBe(0)
    controller.abort(); await result
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
  })
})

describe('Переиспользование сессии ACP и межпроцессное восстановление', () => {
  // dsh-llm экспортирует только branded-тип и не экспортирует конструктор SessionId: в тесте проверяется напрямую.
  const DSH_SESSION = 'dsh-session-reuse' as unknown as NonNullable<AdapterRequestOptions['sessionId']>

  function secondRoundMessages(): RequestMessage[] {
    return [
      ...baseOptions().messages,
      createAssistantMessage({
        content: [{ type: 'text', text: 'Первый ответ' }],
        source: { provider: AGY_PROVIDER_ID, model: 'gemini-3-pro' },
      }),
      createUserMessage({ content: [{ type: 'text', text: 'Второй вопрос' }], source: { kind: 'user' } }),
    ]
  }

  function promptTexts(harness: Harness, index: number): string {
    const prompt = harness.agent.requestsFor('session/prompt')[index]!.params.prompt as ContentBlock[]
    return prompt.filter((block): block is { type: 'text'; text: string } => block.type === 'text').map((block) => block.text).join('\n')
  }

  it('Второй раунд того же диалога DSH переиспользует сессию ACP и отправляет только новые сообщения', async () => {
    const harness = createHarness()
    const first = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Первый ответ')
    await first
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)

    const second = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })))
    await waitForRequest(harness.agent, 'session/prompt', 2)
    const texts = promptTexts(harness, 1)
    // Инкремент: system/политика инструментов/описание истории не повторяются, сообщения первого раунда не воспроизводятся.
    expect(texts).not.toContain('<dsh-tool-policy>')
    expect(texts).not.toContain('<dsh-conversation-history>')
    expect(texts).not.toContain('Привет')
    // Ответ прошлого раунда, созданный самим агентом, уже есть в его сессии и в инкременте не переотправляется.
    expect(texts).not.toContain('Первый ответ')
    expect(texts).toContain('Второй вопрос')
    await replyWithText(harness, 'Второй ответ', 1)
    expect(visibleText(await second)).toBe('Второй ответ')
    // На протяжении всего теста одна ACP-сессия.
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
  })

  it.each([
    { kind: 'target' as const, before: { target: 'gemini-3-pro' }, after: { target: 'gemini-3-flash' }, expected: 'gemini-3-flash' },
    { kind: 'effort' as const, before: { effort: 'low' as const }, after: { effort: 'high' as const }, expected: 'gemini-3-pro-high' },
  ])('При переиспользовании изменение $kind ведёт к пересозданию и новому официальному маршруту', async ({ before, after, expected }) => {
    let modelOverrides: Record<string, ModelOverride> = { 'gemini-3-pro': before }
    const configOptions = MODEL_CONFIG_OPTIONS.map(option => option.id === 'model' && option.type === 'select'
      ? { ...option, options: [...option.options.flatMap(item => 'value' in item ? [item] : []), { value: 'gemini-3-pro-low', name: 'Pro Low' }, { value: 'gemini-3-pro-high', name: 'Pro High' }] }
      : option)
    const harness = createHarness({ readSettings: () => ({ modelOverrides }), configOptions })
    const first = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Первый ответ')
    await first

    modelOverrides = { 'gemini-3-pro': after }
    const second = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })))
    await waitForRequest(harness.agent, 'session/new', 2)
    await replyWithText(harness, 'Второй ответ', 1)
    await second
    expect(harness.agent.requestsFor('session/new')).toHaveLength(2)
    expect(harness.agent.requestsFor('session/set_config_option').at(-1)?.params.value).toBe(expected)
  })

  it('Смена модели в том же диалоге ведёт к пересозданию без переиспользования старой сессии', async () => {
    const harness = createHarness()
    const first = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Первый ответ')
    await first
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)

    const second = collect(harness.adapter.stream(baseOptions({
      sessionId: DSH_SESSION, model: 'gemini-3-flash', messages: secondRoundMessages(),
    })))
    await waitForRequest(harness.agent, 'session/new', 2)
    await replyWithText(harness, 'Ответ после пересоздания', 1)
    expect(visibleText(await second)).toBe('Ответ после пересоздания')
    // Пересоздание идёт полным повтором: в prompt по-прежнему есть политика инструментов и полная история.
    const rebuilt = promptTexts(harness, 1)
    expect(rebuilt).toContain('<dsh-tool-policy>')
    expect(rebuilt).toContain('Привет')
  })

  it('После сжатия или перезаписи истории сессия пересоздаётся', async () => {
    const harness = createHarness()
    const first = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Первый ответ')
    await first

    const rewritten: RequestMessage[] = [
      createUserMessage({ content: [{ type: 'text', text: 'Это сжатая сводка' }], source: { kind: 'user' } }),
      createUserMessage({ content: [{ type: 'text', text: 'Продолжаю спрашивать' }], source: { kind: 'user' } }),
    ]
    const second = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: rewritten })))
    await waitForRequest(harness.agent, 'session/new', 2)
    await replyWithText(harness, 'Ответ после пересоздания', 1)
    expect(visibleText(await second)).toBe('Ответ после пересоздания')
  })

  it('Разовые запросы вроде заголовка не участвуют в переиспользовании сессии', async () => {
    const harness = createHarness()
    const title = { provider: AGY_PROVIDER_ID, model: 'gemini-3-pro', purpose: 'session-title' as const }
    const first = collect(harness.adapter.stream(baseOptions({ ...title, sessionId: DSH_SESSION })))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Заголовок')
    await first

    const second = collect(harness.adapter.stream(baseOptions({
      ...title, sessionId: DSH_SESSION, messages: secondRoundMessages(),
    })))
    await waitForRequest(harness.agent, 'session/prompt', 2)
    await replyWithText(harness, 'Заголовок два', 1)
    await second
    // Каждый раз отдельная ACP-сессия.
    expect(harness.agent.requestsFor('session/new')).toHaveLength(2)
  })

  it('Изменение настроек переиспользования во время работы не прерывает текущий ход, новое значение применяется со следующего раунда', async () => {
    let reuseSessions = true
    const harness = createHarness({ readSettings: () => ({ reuseSessions }) })
    const first = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
    await waitForRequest(harness.agent, 'session/prompt')
    reuseSessions = false
    // Фоновые чтения каталога не должны заменять настройки, снятые текущим ходом.
    await harness.adapter.listModels(AGY_PROVIDER_ID)
    await replyWithText(harness, 'Первый ответ')
    expect(visibleText(await first)).toBe('Первый ответ')
    expect(harness.recycles()).toBe(0)
    const second = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })))
    await waitForRequest(harness.agent, 'session/prompt', 2)
    expect(harness.agent.requestsFor('session/new')).toHaveLength(2)
    expect(promptTexts(harness, 1)).toContain('Привет')
    await replyWithText(harness, 'Второй ответ', 1)
    expect(visibleText(await second)).toBe('Второй ответ')
  })

  it('При выключенном переключателе переиспользования каждый раунд получает новую сессию', async () => {
    const harness = createHarness({ reuseSessions: false })
    const first = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Первый ответ')
    await first

    const second = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })))
    await waitForRequest(harness.agent, 'session/prompt', 2)
    await replyWithText(harness, 'Второй ответ', 1)
    await second
    expect(harness.agent.requestsFor('session/new')).toHaveLength(2)
  })

  it('При включённом resume сессия восстанавливается через session/load и отправляется только инкремент', async () => {
    const map: Record<string, SessionMapEntry> = {}
    const shared = {
      loadSessionMap: async () => ({ ...map }),
      saveSessionMap: (entries: Record<string, SessionMapEntry>) => {
        for (const key of Object.keys(map)) delete map[key]
        Object.assign(map, entries)
      },
    }
    const firstHarness = createHarness({ resumeSessions: true, loadSessionCapability: true, ...shared })
    const first = collect(firstHarness.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
    await waitForRequest(firstHarness.agent, 'session/prompt')
    await replyWithText(firstHarness, 'Первый ответ')
    await first
    await vi.waitFor(() => expect(Object.keys(map)).toContain(`${DSH_SESSION}::chat`))
    await firstHarness.bridgeTeardown()

    const harness = createHarness({ resumeSessions: true, loadSessionCapability: true, ...shared })
    const resumed = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })))
    await waitForRequest(harness.agent, 'session/load')
    await waitForRequest(harness.agent, 'session/prompt')
    expect(harness.agent.requestsFor('session/new')).toHaveLength(0)
    const texts = promptTexts(harness, 0)
    expect(texts).not.toContain('Привет')
    expect(texts).toContain('Второй вопрос')
    await replyWithText(harness, 'Ответ после восстановления')
    expect(visibleText(await resumed)).toBe('Ответ после восстановления')
  })

  it('При превышении 64 записей в таблице сессий LRU вытесняет самую старую сессию', async () => {
    const map: Record<string, SessionMapEntry> = {}
    const shared = {
      loadSessionMap: async () => ({ ...map }),
      saveSessionMap: (entries: Record<string, SessionMapEntry>) => {
        for (const key of Object.keys(map)) delete map[key]
        Object.assign(map, entries)
      },
    }
    const info = vi.fn()
    const harness = createHarness({ resumeSessions: true, ...shared, log: { info, warn: vi.fn() } })
    const sid = (value: string) => value as unknown as NonNullable<AdapterRequestOptions['sessionId']>
    for (let index = 0; index < 65; index += 1) {
      const round = collect(harness.adapter.stream(baseOptions({ sessionId: sid(`conv-${index}`) })))
      await waitForRequest(harness.agent, 'session/prompt', index + 1)
      await replyWithText(harness, 'Первый ответ', index)
      await round
    }
    expect(info.mock.calls.some(([line]) => String(line).includes('вытеснение сессии из памяти по LRU'))).toBe(true)
    await vi.waitFor(() => expect(Object.keys(map)).toHaveLength(64))
    expect(Object.keys(map)).not.toContain('conv-0::chat')
  }, 30_000)

  it('usage передаётся по протоколу как есть, без пересчёта накопления (официальная 1.4.0 на практике его не возвращает)', async () => {
    const harness = createHarness()
    const first = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
    await waitForRequest(harness.agent, 'session/prompt')
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Первый ответ' } },
    })
    await harness.agent.reply('session/prompt', {
      stopReason: 'end_turn',
      usage: { totalTokens: 110, inputTokens: 100, outputTokens: 10 },
    }, 0)
    const firstChunks = await first
    expect(firstChunks.find((chunk) => chunk.type === 'usage')).toMatchObject({
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
    })

    const second = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })))
    await waitForRequest(harness.agent, 'session/prompt', 2)
    await harness.agent.notify('session/update', {
      sessionId: SESSION_1,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Второй ответ' } },
    })
    await harness.agent.reply('session/prompt', {
      stopReason: 'end_turn',
      usage: { totalTokens: 175, inputTokens: 150, outputTokens: 25 },
    }, 1)
    const secondChunks = await second
    // Протокол помечает PromptResponse.usage как «расход этого хода»: передаётся как есть, разница из накопленных значений не вычисляется.
    expect(secondChunks.find((chunk) => chunk.type === 'usage')).toMatchObject({
      usage: { inputTokens: 150, outputTokens: 25, totalTokens: 175 },
    })
  })

  it('Инкрементальный ход сохраняет первое появление снимка и notice, а последнее сообщение пользователя ставит в конец', async () => {
    const harness = createHarness()
    const first = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'Первый ответ')
    await first

    const injected = (text: string, kind: string, form?: string): RequestMessage => ({
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind, ...(form === undefined ? {} : { form }) },
    } as unknown as RequestMessage)

    const second = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: [
      ...baseOptions().messages,
      createAssistantMessage({ content: [{ type: 'text', text: 'Первый ответ' }], source: { provider: AGY_PROVIDER_ID, model: 'gemini-3-pro' } }),
      injected('Снимок времени', 'time-context', 'snapshot'),
      createUserMessage({ content: [{ type: 'text', text: 'Новый вопрос' }], source: { kind: 'user' } }),
      injected('Обновление цели', 'goal', 'notice'),
    ] })))
    await waitForRequest(harness.agent, 'session/prompt', 2)
    const texts = promptTexts(harness, 1)
    expect(texts).toContain('Снимок времени')
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
    expect(texts).toContain('Обновление цели')
    expect(texts).toContain('Новый вопрос')
    await replyWithText(harness, 'ok', 1)
    await second
  })

  for (const stopReason of ['end_turn', 'max_tokens', 'refusal'] as const) {
    it(`При finish с ${stopReason} результат сразу возвращается, третий раунд не повторяет ввод второго`, async () => {
      const harness = createHarness()
      const history = [...baseOptions().messages]
      const readUntilFinish = async (messages: RequestMessage[]) => {
        const chunks: StreamChunk[] = []
        for await (const chunk of harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages }))) {
          chunks.push(chunk)
          if (chunk.type === 'finish') break
        }
        return chunks
      }
      for (let index = 0; index < 2; index++) {
        const running = readUntilFinish([...history])
        await waitForRequest(harness.agent, 'session/prompt', index + 1)
        const sessionId = harness.agent.requestsFor('session/prompt')[index]!.params.sessionId
        await harness.agent.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `A${index}` } } })
        await harness.agent.reply('session/prompt', { stopReason }, index)
        const chunks = await running
        history.push(emittedAssistant(chunks), createUserMessage({ content: [{ type: 'text', text: `Q${index + 2}` }], source: { kind: 'user' } }))
      }
      const third = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: history })))
      await waitForRequest(harness.agent, 'session/prompt', 3)
      expect(promptTexts(harness, 2)).not.toContain('Q2')
      expect(promptTexts(harness, 2)).toContain('Q3')
      expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
      await replyWithText(harness, 'A3', 2); await third
    })
  }

  for (const external of [false, true]) {
    it(`${external ? 'Дополнительный ответ другого provider' : 'Перезапись ответа прошлого раунда'} вызывает полную пересборку`, async () => {
      const harness = createHarness()
      const first = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
      await waitForRequest(harness.agent, 'session/prompt'); await replyWithText(harness, 'Первый ответ'); await first
      const messages = secondRoundMessages()
      if (external) messages.splice(2, 0,
        createUserMessage({ content: [{ type: 'text', text: 'Внешний вопрос' }], source: { kind: 'user' } }),
        createAssistantMessage({ content: [{ type: 'text', text: 'Внешний ответ' }], source: { provider: 'other', model: 'other' } }))
      else messages[1] = createAssistantMessage({ content: [{ type: 'text', text: 'Отредактированный ответ' }], source: { provider: AGY_PROVIDER_ID, model: 'gemini-3-pro' } })
      const next = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages })))
      await waitForRequest(harness.agent, 'session/prompt', 2)
      expect(harness.agent.requestsFor('session/new')).toHaveLength(2)
      expect(promptTexts(harness, 1)).toContain(external ? 'Внешний ответ' : 'Отредактированный ответ')
      await replyWithText(harness, 'Пересоздание', 1); await next
    })
  }

  function savedEntry(options = baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })): SessionMapEntry {
    return { sessionId: 'saved-acp', cwd: process.cwd(), sentCount: 1, sentHash: prefixHash(options.messages, 1), outputHash: outputHash([{ type: 'text', text: 'Первый ответ' }]), route: routeFingerprint(options), updatedAt: Date.now() }
  }

  it('Сбой запуска на этапе восстановления возвращает дисковый claim, другой worker всё ещё может перехватить запись', async () => {
    const sessionStore = new SessionMapStore({ load: async () => ({}), save: () => undefined })
    const entry = savedEntry()
    const owner = Symbol()
    await sessionStore.claim(`${DSH_SESSION}::chat`, owner)
    sessionStore.set(`${DSH_SESSION}::chat`, owner, entry)
    sessionStore.unclaim(`${DSH_SESSION}::chat`, owner)
    // getLink этого хода один раз падает: прерывание до session/load — это «claim взят, процесс не запущен».
    let failed = false
    const harness = createHarness({
      resumeSessions: true, sessionStore,
      failGetLinkOnce: () => { if (failed) return false; failed = true; return true },
    })
    await expect(collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() }))))
      .rejects.toThrow()
    // claim должен быть уже возвращён: другой owner сразу перехватывает ту же запись.
    expect(await sessionStore.claim(`${DSH_SESSION}::chat`, Symbol())).toEqual(entry)
  })

  for (const restored of [false, true]) {
    it(`${restored ? 'Восстановление с диска' : 'Переиспользование из памяти'}: без инкремента для отправки выполняется полная пересборка, пустой prompt не отправляется`, async () => {
      const harness = createHarness(restored ? {
        resumeSessions: true, loadSessionCapability: true,
        loadSessionMap: async () => ({ [`${DSH_SESSION}::chat`]: savedEntry() }), saveSessionMap: () => undefined,
      } : {})
      if (!restored) {
        const first = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
        await waitForRequest(harness.agent, 'session/prompt'); await replyWithText(harness, 'Первый ответ'); await first
      }
      const index = restored ? 0 : 1
      const running = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages().slice(0, -1) })))
      await waitForRequest(harness.agent, 'session/prompt', index + 1)
      expect(harness.agent.requestsFor('session/new')).toHaveLength(index + 1)
      expect(harness.agent.requestsFor('session/load')).toHaveLength(0)
      expect(promptTexts(harness, index)).toContain('<dsh-conversation-history>')
      expect(promptTexts(harness, index)).toContain('Привет')
      await replyWithText(harness, 'Пересоздание', index); await running
    })
  }

  it('Отказ load RPC при валидном отображении: сначала пересоздаётся соединение, затем полная пересборка', async () => {
    const harness = createHarness({ resumeSessions: true, loadSessionCapability: true,
      loadSessionMap: async () => ({ [`${DSH_SESSION}::chat`]: savedEntry() }), saveSessionMap: () => undefined })
    const original = harness.agent
    original.on('session/load', () => { throw new Error('session removed') })
    const running = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })))
    await waitForRequest(original, 'session/load')
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    await waitForRequest(harness.agent, 'session/prompt')
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
    expect(promptTexts(harness, 0)).toContain('Первый ответ')
    await replyWithText(harness, 'fallback'); await running
  })

  it('Повтор load отбрасывается, при расхождении конфигурации восстановления фактическая модель корректируется', async () => {
    const harness = createHarness({ resumeSessions: true, loadSessionCapability: true,
      loadSessionMap: async () => ({ [`${DSH_SESSION}::chat`]: savedEntry() }), saveSessionMap: () => undefined })
    harness.agent.on('session/load', async () => {
      await harness.agent.notify('session/update', { sessionId: 'saved-acp', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Это старый повтор' } } })
      return { configOptions: MODEL_CONFIG_OPTIONS.map(option => option.id === 'model' && option.type === 'select' ? { ...option, currentValue: 'gemini-3-flash' } : option) }
    })
    const running = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })))
    await waitForRequest(harness.agent, 'session/prompt')
    expect(harness.agent.requestsFor('session/set_config_option')[0]?.params.value).toBe('gemini-3-pro')
    await replyWithText(harness, 'Новый ответ')
    expect(visibleText(await running)).toBe('Новый ответ')
    expect(harness.agent.requestsFor('session/new')).toHaveLength(0)
  })

  it('Если после восстановления agent отклонил RPC выбора модели, соединение пересоздаётся и сессия строится заново', async () => {
    const harness = createHarness({ resumeSessions: true, loadSessionCapability: true,
      loadSessionMap: async () => ({ [`${DSH_SESSION}::chat`]: savedEntry() }), saveSessionMap: () => undefined })
    const original = harness.agent
    const drifted = MODEL_CONFIG_OPTIONS.map(option => option.id === 'model' && option.type === 'select' ? { ...option, currentValue: 'gemini-3-flash' } : option)
    original.on('session/load', () => ({ configOptions: drifted }))
    original.on('session/set_config_option', () => { throw new Error('model selection rejected') })
    const running = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })))
    await waitForRequest(original, 'session/set_config_option')
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    await waitForRequest(harness.agent, 'session/prompt')
    expect(original.requestsFor('session/prompt')).toHaveLength(0)
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
    await replyWithText(harness, 'correct model'); await running
  })

  it('Инструменты восстановленной сессии по-прежнему уходят в park и возвращаются через настоящий мост MCP с новым token', async () => {
    const request = baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages(), tools: TOOLS })
    const harness = createHarness({ resumeSessions: true, loadSessionCapability: true,
      loadSessionMap: async () => ({ [`${DSH_SESSION}::chat`]: savedEntry(request) }), saveSessionMap: () => undefined })
    const running = collect(harness.adapter.stream(request))
    await waitForRequest(harness.agent, 'session/prompt')
    const servers = harness.agent.requestsFor('session/load')[0]!.params.mcpServers as McpRegistration[]
    const registration = servers[0]!
    const client = new Client({ name: 'load-regression', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(registration.url), { requestInit: { headers: Object.fromEntries(registration.headers.map(header => [header.name, header.value])) } }))
    teardowns.push(() => client.close().catch(() => undefined))
    const result = client.callTool({ name: 'read_file', arguments: { path: '/example' } })
    const chunks = await running
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    const call = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')!
    const continuation = collect(harness.adapter.stream({ ...request, messages: [...request.messages, emittedAssistant(chunks), createToolResultMessage({ callId: ToolCallId(toolCallIdOf(call)), content: [{ type: 'text', text: 'tool payload' }], isError: false })] }))
    expect(toolResultText(await result)).toBe('tool payload')
    await replyWithText(harness, 'done'); expect(visibleText(await continuation)).toBe('done')
  })

  it('При перехвате того же диалога DSH worker создаёт новую сессию ACP, а запись старого worker под другим ключом не откатывает курсор', async () => {
    let disk: Record<string, SessionMapEntry> = {}
    const sessionStore = new SessionMapStore({ load: async () => ({}), save: rows => { disk = rows } })
    const firstHarness = createHarness({ resumeSessions: true, loadSessionCapability: true, sessionStore })
    const first = collect(firstHarness.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
    await waitForRequest(firstHarness.agent, 'session/prompt'); await replyWithText(firstHarness, 'Первый ответ'); await first
    const nextHarness = createHarness({ resumeSessions: true, loadSessionCapability: true, sessionStore })
    const next = collect(nextHarness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })))
    await waitForRequest(nextHarness.agent, 'session/prompt')
    expect(nextHarness.agent.requestsFor('session/load')).toHaveLength(0)
    await replyWithText(nextHarness, 'second'); await next
    const other = collect(firstHarness.adapter.stream(baseOptions({ sessionId: 'other-chat' as typeof DSH_SESSION })))
    await waitForRequest(firstHarness.agent, 'session/prompt', 2); await replyWithText(firstHarness, 'other', 1); await other
    await sessionStore.flush()
    expect(disk[`${DSH_SESSION}::chat`]?.sentCount).toBe(3)
  })

  it('При возврате к старому worker по тому же ключу сначала проверяется прежнее владение: перехваченная сессия в памяти не оживает', async () => {
    const sessionStore = new SessionMapStore({ load: async () => ({}), save: () => undefined })
    const a = createHarness({ resumeSessions: true, sessionStore }), b = createHarness({ resumeSessions: true, sessionStore })
    const first = collect(a.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
    await waitForRequest(a.agent, 'session/prompt'); await replyWithText(a, 'Первый ответ'); await first
    const moved = collect(b.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })))
    await waitForRequest(b.agent, 'session/prompt'); await replyWithText(b, 'Второй ответ'); await moved
    // Возврат к старому worker с повтором/откатом к Q2; даже если текст совпадает со старым выводом, старая запись уже потеряла владение.
    const returned = collect(a.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })))
    await waitForRequest(a.agent, 'session/prompt', 2)
    expect(a.agent.requestsFor('session/new')).toHaveLength(2)
    await replyWithText(a, 'Ответ после пересоздания', 1); await returned
  })

  it('После тайм-аута load соединение пересоздаётся и сессия строится заново: старое соединение, способное отправить повтор, не переиспользуется', async () => {
    const harness = createHarness({ resumeSessions: true, loadSessionCapability: true, promptTimeoutMs: 300,
      loadSessionMap: async () => ({ [`${DSH_SESSION}::chat`]: savedEntry() }), saveSessionMap: () => undefined })
    const original = harness.agent
    original.on('session/load', () => NO_REPLY)
    const running = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })))
    await waitForRequest(original, 'session/load')
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'timeout fallback'); await running
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
  })

  it('Отмена во время load пересоздаёт соединение и prompt больше не отправляется', async () => {
    const harness = createHarness({ resumeSessions: true, loadSessionCapability: true,
      loadSessionMap: async () => ({ [`${DSH_SESSION}::chat`]: savedEntry() }), saveSessionMap: () => undefined })
    const controller = new AbortController(), original = harness.agent
    original.on('session/load', () => NO_REPLY)
    const running = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages(), signal: controller.signal })))
      .then(() => 'success', () => 'cancelled')
    await waitForRequest(original, 'session/load'); controller.abort()
    expect(await running).toBe('cancelled')
    expect(harness.recycles()).toBe(1)
    expect(original.requestsFor('session/prompt')).toHaveLength(0)
    expect(harness.agent.requestsFor('session/prompt')).toHaveLength(0)
  })

  it('Обычное пересоздание по простою сохраняет валидное отображение: следующий раунд делает load в новом соединении, а не полный повтор', async () => {
    const map: Record<string, SessionMapEntry> = {}
    const harness = createHarness({ resumeSessions: true, loadSessionCapability: true, idleRecycleMs: 80,
      loadSessionMap: async () => ({ ...map }), saveSessionMap: rows => { for (const key of Object.keys(map)) delete map[key]; Object.assign(map, rows) } })
    const first = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
    await waitForRequest(harness.agent, 'session/prompt'); await replyWithText(harness, 'Первый ответ'); await first
    await vi.waitFor(() => expect(harness.recycles()).toBe(1))
    expect(map[`${DSH_SESSION}::chat`]).toBeDefined()
    const next = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION, messages: secondRoundMessages() })))
    await waitForRequest(harness.agent, 'session/prompt')
    expect(harness.agent.requestsFor('session/load')).toHaveLength(1)
    expect(harness.agent.requestsFor('session/new')).toHaveLength(0)
    await replyWithText(harness, 'resumed'); await next
  })

  it('finish-как-return в tool-calls и продолжении всё равно фиксирует курсор: следующий ход пользователя переиспользует сессию и не переотправляет трассу инструментов', async () => {
    const harness = createHarness()
    const request = baseOptions({ sessionId: DSH_SESSION, tools: TOOLS })
    const untilFinish = async (options: AdapterRequestOptions) => {
      const chunks: StreamChunk[] = []
      for await (const chunk of harness.adapter.stream(options)) { chunks.push(chunk); if (chunk.type === 'finish') break }
      return chunks
    }
    const first = untilFinish(request)
    await waitForRequest(harness.agent, 'session/prompt')
    const client = await connectAgentMcpClient(harness)
    const result = client.callTool({ name: 'read_file', arguments: { path: '/example' } })
    const firstChunks = await first
    const call = firstChunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')!
    const messages = [...request.messages, emittedAssistant(firstChunks), createToolResultMessage({ callId: ToolCallId(toolCallIdOf(call)), content: [{ type: 'text', text: 'tool data' }], isError: false })]
    const continuation = untilFinish({ ...request, messages })
    await result; await replyWithText(harness, 'Итоговый ответ'); const finalChunks = await continuation
    const next = collect(harness.adapter.stream({ ...request, messages: [...messages, emittedAssistant(finalChunks), createUserMessage({ content: [{ type: 'text', text: 'Следующий вопрос' }], source: { kind: 'user' } })] }))
    await waitForRequest(harness.agent, 'session/prompt', 2)
    expect(harness.agent.requestsFor('session/new')).toHaveLength(1)
    expect(promptTexts(harness, 1)).not.toContain('tool data')
    expect(promptTexts(harness, 1)).not.toContain('Итоговый ответ')
    await replyWithText(harness, 'next', 1); await next
  })

  it('Если в последующей сессии конфигурация модели опущена, известный каталог и селектор сохраняются', async () => {
    const harness = createHarness({ reuseSessions: false })
    let calls = 0
    harness.agent.on('session/new', () => ({
      sessionId: `partial-${++calls}`,
      configOptions: calls === 1 ? MODEL_CONFIG_OPTIONS : null,
    }))
    const first = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt')
    await replyWithText(harness, 'first')
    await first
    expect((await harness.adapter.listModels(AGY_PROVIDER_ID)).length).toBeGreaterThan(0)
    const second = collect(harness.adapter.stream(baseOptions()))
    await waitForRequest(harness.agent, 'session/prompt', 2)
    await replyWithText(harness, 'second', 1)
    expect(visibleText(await second)).toBe('second')
    expect((await harness.adapter.listModels(AGY_PROVIDER_ID)).map(model => model.id)).toContain('gemini-3-pro')
  })

  it('Таблица сессий в памяти ограничена: свыше 64 сессий самая старая закрывается', async () => {
    const harness = createHarness()
    let sequence = 0
    harness.agent.on('session/new', () => ({ sessionId: `unique-${++sequence}`, configOptions: MODEL_CONFIG_OPTIONS }))
    for (let index = 0; index < 65; index++) {
      const running = collect(harness.adapter.stream(baseOptions({ sessionId: `chat-${index}` as typeof DSH_SESSION })))
      await waitForRequest(harness.agent, 'session/prompt', index + 1); await replyWithText(harness, 'A', index); await running
    }
    await waitForRequest(harness.agent, 'session/close')
    expect(harness.agent.requestsFor('session/close')).toHaveLength(1)
    expect(harness.agent.requestsFor('session/close')[0]!.params.sessionId).toBe('unique-1')
  })

  it('Невалидное локальное отображение отбрасывается до load, и сессия строится заново', async () => {
    const harness = createHarness({
      resumeSessions: true,
      loadSessionCapability: true,
      loadSessionMap: async () => ({
        [`${DSH_SESSION}::chat`]: {
          sessionId: 'gone-session',
          cwd: process.cwd(),
          sentCount: 1,
          sentHash: 'bogus',
          outputHash: outputHash([]),
          route: 'bogus',
          updatedAt: Date.now(),
        },
      }),
      saveSessionMap: () => undefined,
    })
    const streaming = collect(harness.adapter.stream(baseOptions({ sessionId: DSH_SESSION })))
    await waitForRequest(harness.agent, 'session/new')
    await replyWithText(harness, 'Ответ после пересоздания')
    expect(visibleText(await streaming)).toBe('Ответ после пересоздания')
  })
})
