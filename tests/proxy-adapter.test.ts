import { describe, expect, it, vi } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AdapterRequestOptions } from '../src/adapter/request-options.js'
import Llm, { createAssistantMessage, createToolResultMessage, ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { AntigravityProxyAdapter, PROXY_PROVIDER_ID } from '../src/proxy/adapter.js'
import { ProxyTransportError } from '../src/proxy/transport.js'
import { buildProxyGeneratePayload, createProxySessionStore } from '../src/proxy/payload.js'
import type { AntigravityHostConfig } from '../src/settings.js'
import type { ProxyAttachmentReader } from '../src/proxy/image.js'

const model = 'antigravity-gemini-3.8-flash'
const options: AdapterRequestOptions = { provider: PROXY_PROVIDER_ID, model, messages: [] }
const event = (parts: unknown[], finishReason?: string) => ({ response: { candidates: [{ content: { parts }, finishReason }] } })
function adapter(events: unknown[]) {
  return new AntigravityProxyAdapter({
    credential: { credential: async () => ({ accessToken: 'synthetic', source: 'login', updatedAt: 'x' }) },
    transport: { request: async () => new Response(events.map(value => `data: ${JSON.stringify(value)}\n\n`).join('')) },
  })
}
async function collect(stream: AsyncIterable<StreamChunk>) {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

describe('Потоковые инструменты и подписи режима прокси', () => {
  it('Принудительное обновление страницы настроек обходит кэш каталога прокси, а сбой обнаружения сообщается странице', async () => {
    const request = vi.fn(async () => new Response(JSON.stringify({ models: { 'gemini-3.8-flash': {} } })))
    const instance = new AntigravityProxyAdapter({
      credential: { credential: async () => ({ accessToken: 'synthetic', source: 'login', updatedAt: 'x' }) },
      transport: { request },
    })
    expect((await instance.discoverModels()).some(row => row.id === model)).toBe(true)
    await instance.discoverModels()
    expect(request).toHaveBeenCalledTimes(1)
    await instance.discoverModels(true)
    expect(request).toHaveBeenCalledTimes(2)
    request.mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
    await expect(instance.discoverModels(true)).rejects.toMatchObject({ code: 'UPSTREAM' })
  })
  it.each([false, true])('Параллельные вызовы без id остаются независимыми, по разным кадрам SSE=%s', async (separateFrames) => {
    const parts = ['Paris', 'London'].map(city => ({ functionCall: { name: 'weather', args: { city } } }))
    const events = separateFrames ? parts.map(part => event([part], 'STOP')) : [event(parts, 'STOP')]
    const chunks = await collect(adapter(events).stream(options))
    const calls = chunks.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    expect(calls.map(call => JSON.parse(call.arguments))).toEqual([{ city: 'Paris' }, { city: 'London' }])
    expect(new Set(calls.map(call => call.id)).size).toBe(2)
  })

  it('Собираются и полные вызовы с разными id, и фрагменты строковых параметров с одним id', async () => {
    const chunks = await collect(adapter([
      event([{ functionCall: { id: 'one', name: 'weather', args: '{"city":' } }]),
      event([{ functionCall: { id: 'one', args: '"Paris"}' } }]),
      event([{ functionCall: { id: 'two', name: 'weather', args: { city: 'London' } } }], 'STOP'),
    ]).stream(options))
    const calls = chunks.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    expect(calls.map(call => [call.id, JSON.parse(call.arguments)])).toEqual([
      ['one', { city: 'Paris' }], ['two', { city: 'London' }],
    ])
  })

  it('Параллельные вызовы без аргументов с опущенным args независимы, автоматический id не переиспользуется между ходами', async () => {
    const instance = adapter([event([{ functionCall: { name: 'ping' } }, { functionCall: { name: 'pong' } }], 'STOP')])
    const ids: string[] = []
    for (let round = 0; round < 2; round++) {
      const chunks = await collect(instance.stream(options))
      const calls = chunks.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
      expect(calls.map(call => [call.name, JSON.parse(call.arguments)])).toEqual([['ping', {}], ['pong', {}]])
      ids.push(...calls.map(call => call.id))
    }
    expect(new Set(ids).size).toBe(4)
  })

  it.each(['reasoning', 'text'] as const)('Запоздалая подпись блока %s попадает в метаданные повтора истории', async (kind) => {
    const thought = kind === 'reasoning'
    const chunks = await collect(adapter([
      event([{ text: 'first', thought }]),
      event([{ text: '', thought, thoughtSignature: 'late-signature' }], 'STOP'),
    ]).stream(options))
    const finish = chunks.find(chunk => chunk.type === 'finish')
    expect(finish?.replayState?.blocks).toEqual([{ kind, signature: 'late-signature' }])
  })

  it('Остановка инструмента STOP завершается как tool-calls, реальный результат хоста можно передать обратно в продолжение', async () => {
    const chunks = await collect(adapter([event([
      { functionCall: { name: 'read', args: { path: 'a' } }, thoughtSignature: 'tool-signature' },
      { functionCall: { name: 'read', args: { path: 'b' } } },
    ], 'STOP')]).stream(options))
    const calls = chunks.flatMap(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' ? [chunk.block] : [])
    const finish = chunks.find(chunk => chunk.type === 'finish')
    expect(finish?.reason.kind).toBe('tool-calls')
    const assistant = createAssistantMessage({ content: calls, source: { provider: PROXY_PROVIDER_ID, model, replayState: finish?.replayState } })
    const results = calls.map((call, index) => createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: index === 0 ? 'found' : 'missing' }], isError: index === 1 }))
    const payload = await buildProxyGeneratePayload({ ...options, messages: [assistant, ...results] }, {}, createProxySessionStore(), 1)
    expect(payload.request.contents).toEqual([
      { role: 'model', parts: [
        { functionCall: { name: 'read', args: { path: 'a' } }, thoughtSignature: 'tool-signature' },
        { functionCall: { name: 'read', args: { path: 'b' } }, thoughtSignature: 'skip_thought_signature_validator' },
      ] },
      { role: 'user', parts: [{ functionResponse: { name: 'read', response: { content: 'found' } } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'read', response: { error: 'missing' } } }] },
    ])
  })

  it('Запоздалая подпись 8 КБ без метки thought всё равно относится к исходному блоку thinking', async () => {
    const signature = 's'.repeat(8192)
    const chunks = await collect(adapter([
      event([{ text: 'thinking', thought: true }]),
      event([{ thoughtSignature: signature }]),
      event([{ text: 'answer' }], 'STOP'),
    ]).stream({ ...options, model: 'antigravity-claude-sonnet-5-5' }))
    const finish = chunks.find(chunk => chunk.type === 'finish')
    expect(finish?.replayState?.blocks).toEqual([{ kind: 'reasoning', signature }, { kind: 'text' }])
  })

  it.each([
    { status: 401, code: 'UNAUTHENTICATED' },
    { code: 401, status: 'UNAUTHENTICATED' },
    { code: 403, status: 'PERMISSION_DENIED' },
  ])('Ошибка аутентификации SSE: одно обновление и повтор: %j', async error => {
    const credential = vi.fn(async (_signal?: AbortSignal, _refresh?: { forceRefresh?: boolean }) => ({ accessToken: 'synthetic', source: 'login' as const, updatedAt: 'x' }))
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(`data: ${JSON.stringify({ error })}\n\n`))
      .mockResolvedValueOnce(new Response(`data: ${JSON.stringify(event([{ text: 'ok' }], 'STOP'))}\n\n`))
    const instance = new AntigravityProxyAdapter({ credential: { credential }, transport: { request } })
    const chunks = await collect(instance.stream(options))
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(request).toHaveBeenCalledTimes(2)
    expect(credential.mock.calls.map(call => call[1])).toEqual([undefined, { forceRefresh: true }])
  })

  it('Сбой аутентификации после начавшегося текста не запускает генерацию заново', async () => {
    const request = vi.fn(async () => new Response([
      `data: ${JSON.stringify(event([{ text: 'partial' }]))}\n\n`,
      'data: {"error":{"code":401,"status":"UNAUTHENTICATED"}}\n\n',
    ].join('')))
    const instance = new AntigravityProxyAdapter({ credential: { credential: async () => ({ accessToken: 'synthetic', source: 'login', updatedAt: 'x' }) }, transport: { request } })
    await expect(collect(instance.stream(options))).rejects.toMatchObject({ code: 'AUTH' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('Ограничение SSE сохраняет HTTP-статус и категорию RATE_LIMIT', async () => {
    const chunks = await collect(adapter([{ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }]).stream(options))
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429 } } })
  })

  it('HTTP 429 различает исчерпание квоты и обычное ограничение и обезличивает слова вышестоящего API', async () => {
    const respond = (body: string) => new AntigravityProxyAdapter({
      credential: { credential: async () => ({ accessToken: 'synthetic', source: 'login', updatedAt: 'x' }) },
      transport: { request: async () => new Response(body, { status: 429 }) },
    })
    await expect(collect(respond('Resource has been exhausted for this project').stream(options))).rejects.toMatchObject({
      code: 'RATE_LIMIT', failure: { status: 429 }, message: expect.stringContaining('квота или ёмкость исчерпаны'),
    })
    await expect(collect(respond('You have exhausted your capacity for today').stream(options))).rejects.toMatchObject({
      code: 'RATE_LIMIT', message: expect.stringContaining('квота или ёмкость исчерпаны'),
    })
    const ordinary = await collect(respond('Slow down: too many requests. Bearer abcdefgh12345678').stream(options)).catch((error: unknown) => error)
    expect(ordinary).toMatchObject({ code: 'RATE_LIMIT', failure: { status: 429 } })
    expect((ordinary as Error).message).toContain('Запрос режима прокси отклонён вышестоящим API (429)')
    expect((ordinary as Error).message).toContain('Slow down')
    expect((ordinary as Error).message).not.toContain('квота или ёмкость исчерпаны')
    expect((ordinary as Error).message).not.toContain('abcdefgh12345678')
  })

  it('Если текст пришёл без метки завершения, успех не подделывается; DONE может завершить открытый SSE', async () => {
    await expect(collect(adapter([event([{ text: 'partial' }])]).stream(options))).rejects.toMatchObject({ code: 'TRANSPORT' })
    const cancel = vi.fn()
    const instance = new AntigravityProxyAdapter({
      credential: { credential: async () => ({ accessToken: 'synthetic', source: 'login', updatedAt: 'x' }) },
      transport: { request: async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event([{ text: 'ok' }]))}\n\ndata: [DONE]\n\n`)) },
        cancel,
      })) },
    })
    expect((await collect(instance.stream(options))).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(cancel).toHaveBeenCalled()
  })

  it.each([0, 1])('Прерванный пакет инструментов Claude сохраняет %i известных результатов, остальные помечаются без результата', async (resultCount) => {
    const claudeModel = 'antigravity-claude-sonnet-5-5'
    const assistant = createAssistantMessage({ content: [
      { type: 'tool-call', id: ToolCallId('call-a'), name: 'lookup_a', arguments: '{}' },
      { type: 'tool-call', id: ToolCallId('call-b'), name: 'lookup_b', arguments: '{}' },
    ], source: { provider: PROXY_PROVIDER_ID, model: claudeModel } })
    const result = createToolResultMessage({ callId: ToolCallId('call-a'), isError: false, content: [{ type: 'text', text: 'known result' }] })
    const historicalMessages: AdapterRequestOptions['messages'] = [assistant, ...(resultCount ? [result] : [])]
    const claude = { ...options, model: claudeModel, messages: historicalMessages }
    await expect(buildProxyGeneratePayload(claude, {}, createProxySessionStore(), 1))
      .rejects.toMatchObject({ code: 'INVALID_ARGS', message: expect.stringContaining('пакета инструментов Claude неполны') })
    const messages: AdapterRequestOptions['messages'] = [...historicalMessages, { role: 'user', content: [{ type: 'text', text: 'next' }] }]
    const wire = await buildProxyGeneratePayload({ ...claude, messages }, {}, createProxySessionStore(), 1)
    expect(wire.request.contents).toMatchObject([
      { role: 'model', parts: [{ functionCall: { id: 'call-a' } }, { functionCall: { id: 'call-b' } }] },
      { role: 'user', parts: [
        { functionResponse: { id: 'call-a', name: 'lookup_a', response: resultCount
          ? { content: 'known result' } : { error: expect.stringContaining('may have executed') } } },
        { functionResponse: { id: 'call-b', name: 'lookup_b', response: { error: expect.stringContaining('may have executed') } } },
      ] },
      { role: 'user', parts: [{ text: 'next' }] },
    ])
  })

  it('HTTP-отказ показывает статус, но не передаёт исходное тело ответа', async () => {
    const request = vi.fn(async () => Response.json({ error: { message: 'private synthetic upstream data' } }, { status: 400 }))
    const instance = new AntigravityProxyAdapter({ credential: { credential: async () => ({ accessToken: 'synthetic', source: 'login', updatedAt: 'x' }) }, transport: { request } })
    await expect(collect(instance.stream(options))).rejects.toMatchObject({ code: 'PROTOCOL_DRIFT', message: 'Вышестоящий API вернул неожиданный статус (HTTP 400)' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('Ошибка контекста SSE с HTTP 400 попадает в категорию сжатия', async () => {
    const instance = new AntigravityProxyAdapter({
      credential: { credential: async () => ({ accessToken: 'synthetic', source: 'login', updatedAt: 'x' }) },
      transport: { request: async () => new Response('data: {"error":{"code":400,"status":"INVALID_ARGUMENT","details":[{"message":"too many tokens"}]}}\n\n', { status: 400 }) },
    })
    await expect(collect(instance.stream(options))).rejects.toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED' })
  })

  it('Неисправимая ошибка конфигурации прокси не проходит три сетевых повтора', async () => {
    const request = vi.fn(async () => { throw new ProxyTransportError('proxy-unsupported', 'synthetic') })
    const instance = new AntigravityProxyAdapter({ credential: { credential: async () => ({ accessToken: 'synthetic', source: 'login', updatedAt: 'x' }) }, transport: { request } })
    await expect(collect(instance.stream(options))).rejects.toMatchObject({ code: 'AGY_INVALID_PROXY' })
    expect(request).toHaveBeenCalledTimes(1)
  })
})

describe('Отмена учётных данных прокси', () => {
  it('Отмена при получении учётных данных не выдаётся за AUTH и не ждёт неотвечающий бэкенд', async () => {
    const controller = new AbortController()
    const credential = vi.fn(async () => new Promise<never>(() => {}))
    const request = vi.fn()
    const instance = new AntigravityProxyAdapter({ credential: { credential }, transport: { request } })
    const pending = collect(instance.stream({ ...options, signal: controller.signal }))
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(request).not.toHaveBeenCalled()
  })
})

describe('Настройки моделей прокси и подготовка вызова', () => {
  it('DSH Core сохраняет изображения для семейств со смешанными уровнями, затем они проверяются по фактическому маршруту', async () => {
    const image = { attachmentId: 'test-image', mediaType: 'image/png', width: 1, height: 1, bytes: 3 } as ImageAttachmentRef
    const reader: ProxyAttachmentReader = { readImage: vi.fn(), readImageRequest: vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' })) }
    let attachments: ProxyAttachmentReader | undefined = reader
    const request = vi.fn(async ({ url }: { url: string; body: string | Uint8Array }) => url.includes('fetchAvailableModels')
      ? Response.json({ models: {
        'gemini-4-hydrogen-medium': { supportsImages: true }, 'gemini-4-hydrogen-xhigh': { supportsImages: true },
        'gemini-4-neon-medium': { supportsImages: true, maxTokens: 1048576, maxOutputTokens: 262144 },
        'gemini-4-neon-xhigh': { supportsImages: false, maxTokens: 524288, maxOutputTokens: 131072 },
      } }) : new Response(`data: ${JSON.stringify(event([{ text: 'ok' }], 'STOP'))}\n\n`))
    const instance = new AntigravityProxyAdapter({ attachments: () => attachments,
      credential: { credential: async () => ({ accessToken: 'fixture', source: 'login', updatedAt: 'x' }) }, transport: { request } })
    const hydrogen = 'antigravity-gemini-4-hydrogen', neon = 'antigravity-gemini-4-neon'
    const messages: AdapterRequestOptions['messages'] = [{ role: 'user', content: [{ type: 'image', attachment: image }] }]
    expect(await instance.discoverModels()).toEqual([
      expect.objectContaining({ id: hydrogen, inputModalities: ['text', 'image'] }),
      expect.objectContaining({ id: neon, inputModalities: ['text', 'image'], contextWindow: 524288, maxOutputTokens: 131072 }),
    ])
    const ctx = new Context()
    const fiber = ctx.plugin(Llm)
    try {
      await fiber.inertia
      ctx.llm.registerAdapter([PROXY_PROVIDER_ID], instance)
      const ready = await ctx.llm.prepareCall({ provider: PROXY_PROVIDER_ID, model: neon, reasoningEffort: ReasoningEffortId('medium') })
      expect(ready).toMatchObject({ context: { contextWindow: 524288 }, inputModalities: ['text', 'image'] })
      expect(ready.config.maxTokens).toBeUndefined() // максимум вывода — не значение запроса по умолчанию
      await collect(ready.stream({ ...ready.config, messages }))
      expect(String(request.mock.lastCall?.[0].body)).toContain('"inlineData":{"mimeType":"image/png","data":"AQID"}')
      const rejected = await collect(ctx.llm.stream({ provider: PROXY_PROVIDER_ID, model: neon, messages, reasoningEffort: ReasoningEffortId('xhigh') }))
      expect(rejected.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'UNSUPPORTED_MODALITY', message: expect.stringContaining('не поддерживают ввод изображений') } } })
    } finally { await fiber.dispose() }
    attachments = undefined
    expect((await instance.resolveModel(PROXY_PROVIDER_ID, hydrogen)).inputModalities).toEqual(['text'])
    expect(reader.readImageRequest).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('Каталог настроек объявляет наблюдённые Hydrogen и Neon и передаёт точный ID уровня', async () => {
    const request = vi.fn(async ({ url }: { url: string; body: string | Uint8Array }) => url.includes('fetchAvailableModels')
      ? Response.json({ models: {
        'gemini-4-hydrogen-medium': {}, 'gemini-4-hydrogen-xhigh': {},
        'gemini-4-neon-low': {}, 'gemini-4-neon-high': { disabled: true },
        'gemini-4-hydrogen-sonar': {}, 'gemini-4-unrecognized-medium': {},
      } }) : new Response(`data: ${JSON.stringify(event([{ text: 'ok' }], 'STOP'))}\n\n`))
    const instance = new AntigravityProxyAdapter({
      credential: { credential: async () => ({ accessToken: 'fixture', source: 'login', updatedAt: 'x' }) },
      transport: { request },
    })
    const hydrogen = 'antigravity-gemini-4-hydrogen', neon = 'antigravity-gemini-4-neon'
    const prepared = await instance.prepareCall(PROXY_PROVIDER_ID, hydrogen)
    expect((await instance.discoverModels()).map(row => row.id)).toEqual([hydrogen, neon])
    expect(prepared.model.reasoning?.efforts.map(x => x.id)).toEqual(['medium', 'xhigh'])
    expect(prepared.model.context).toBeUndefined()
    expect((await instance.resolveModel(PROXY_PROVIDER_ID, neon)).reasoning?.efforts.map(x => x.id)).toEqual(['low'])
    await expect(collect(instance.stream({ ...options, model: neon, reasoningEffort: ReasoningEffortId('high') })))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_REASONING_EFFORT' })
    await collect(prepared.stream({ ...options, model: hydrogen, reasoningEffort: ReasoningEffortId('xhigh') }))
    const wire = JSON.parse(String(request.mock.lastCall?.[0].body))
    expect(wire.model).toBe('gemini-4-hydrogen-xhigh')
    expect(wire.request.generationConfig?.thinkingConfig).toEqual({ includeThoughts: true })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('Каталог больше не ограничен отдельно 256 КиБ; при превышении обычного бюджета ответа сообщается ошибка каталога', async () => {
    let metadataBytes = 300 * 1024
    const request = vi.fn(async () => Response.json({ models: {
      'gemini-3.8-flash-medium': { upstreamMetadata: 'x'.repeat(metadataBytes) },
    } }))
    const instance = new AntigravityProxyAdapter({
      credential: { credential: async () => ({ accessToken: 'fixture', source: 'login', updatedAt: 'x' }) },
      transport: { request },
    })
    expect((await instance.discoverModels()).map(row => row.id)).toEqual([model])
    metadataBytes = 8 * 1024 * 1024
    await expect(instance.discoverModels(true)).rejects.toMatchObject({
      code: 'REQUEST_LIMIT', message: 'Не удалось прочитать каталог моделей режима прокси: Ответ режима прокси превысил лимит байтов (8 MiB)',
    })
    expect((await instance.listModels(PROXY_PROVIDER_ID)).map(row => row.id)).toEqual([model])
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('Каталог исключает отключённые модели и уровни; подготовка и передача используют только наблюдённые уровни', async () => {
    const request = vi.fn(async ({ url }: { url: string }) => url.includes('fetchAvailableModels')
      ? Response.json({ models: {
        'publishers/google/models/gemini-3.8-flash-high': { disabled: true },
        'gemini-3.8-flash-medium': {},
        'claude-opus-5-5-low': { disabled: true, modelName: 'claude-opus-5-5-high' },
      } }) : new Response(`data: ${JSON.stringify(event([{ text: 'ok' }], 'STOP'))}\n\n`))
    const instance = new AntigravityProxyAdapter({
      readSettings: () => ({ modelOverrides: { [model]: { effort: 'high' } } }),
      credential: { credential: async () => ({ accessToken: 'fixture', source: 'login', updatedAt: 'x' }) },
      transport: { request },
    })
    expect((await instance.listModels(PROXY_PROVIDER_ID)).map(row => row.id)).toEqual([model])
    await expect(instance.resolveModel(PROXY_PROVIDER_ID, 'antigravity-claude-opus-5-5')).rejects.toMatchObject({ code: 'MODEL_UNSUPPORTED' })
    const prepared = await instance.prepareCall(PROXY_PROVIDER_ID, model)
    expect(prepared.model.reasoning).toEqual({ efforts: [{ id: 'medium', name: 'Medium' }], defaultEffort: 'medium' })
    await expect(collect(prepared.stream({ ...options, reasoningEffort: ReasoningEffortId('high') }))).rejects.toMatchObject({ code: 'UNSUPPORTED_REASONING_EFFORT' })
    expect(request).toHaveBeenCalledOnce()
    await collect(prepared.stream(options))
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ body: expect.stringContaining('"model":"gemini-3.8-flash-medium"') }))
  })

  it('Если наблюдён только ID семейства, уровни не выдумываются, и снимок этого аккаунта не используется для другого', async () => {
    let email = 'first@example.invalid'
    const request = vi.fn(async () => Response.json({ models: { 'gemini-3.8-flash-tiered': {} } }))
    const instance = new AntigravityProxyAdapter({
      credential: { credential: async () => ({ accessToken: 'fixture', email, source: 'login', updatedAt: 'x' }) },
      transport: { request },
    })
    expect(await instance.discoverModels()).toHaveLength(1)
    const prepared = await instance.prepareCall(PROXY_PROVIDER_ID, model)
    expect(prepared.model.reasoning).toBeUndefined()
    email = 'other@example.invalid'
    await expect(collect(prepared.stream(options))).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(request).toHaveBeenCalledOnce()
  })

  it('При сбое каталога сохраняются только наблюдённые результаты того же аккаунта, без отката к ненаблюдённому аудит-снимку', async () => {
    let account = 'a'
    const request = vi.fn(async () => new Response('unavailable', { status: 503 }))
    const instance = new AntigravityProxyAdapter({
      credential: { credential: async () => ({ accessToken: `synthetic-${account}`, email: `${account}@example.invalid`, source: 'login', updatedAt: 'x' }) },
      transport: { request },
    })
    await expect(instance.listModels(PROXY_PROVIDER_ID)).rejects.toMatchObject({ code: 'UPSTREAM' })
    request.mockResolvedValueOnce(new Response('{"models":{"gemini-3.8-flash-medium":{}}}'))
    expect(await instance.discoverModels(true)).toHaveLength(1)
    await expect(instance.discoverModels(true)).rejects.toMatchObject({ code: 'UPSTREAM' })
    expect((await instance.listModels(PROXY_PROVIDER_ID)).map(row => row.id)).toEqual([model])
    account = 'b'
    await expect(instance.listModels(PROXY_PROVIDER_ID)).rejects.toMatchObject({ code: 'UPSTREAM' })
  })

  it('Незавершённое чтение старого каталога после выхода не пишется в кэш и не возвращается вызывающей стороне', async () => {
    let release: ((response: Response) => void) | undefined
    const request = vi.fn(() => new Promise<Response>(resolve => { release = resolve }))
    const instance = new AntigravityProxyAdapter({
      credential: { credential: async () => ({ accessToken: 'synthetic', source: 'login', updatedAt: 'x' }) },
      transport: { request },
    })
    const pending = instance.discoverModels()
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
    instance.invalidateModelCatalog()
    release!(new Response('{"models":{"gemini-3.8-flash-medium":{}}}'))
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    request.mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
    await expect(instance.listModels(PROXY_PROVIDER_ID)).rejects.toMatchObject({ code: 'UPSTREAM' })
  })

  it('target читает возможности цели; неизвестное сопоставление консервативно объявляет только текст и опускает ёмкость', async () => {
    let target = 'claude-opus-5-5-low'
    const instance = new AntigravityProxyAdapter({
      readSettings: () => ({ modelOverrides: { [model]: { target } } }),
      attachments: () => ({ readImage: vi.fn() }),
      credential: { credential: async () => ({ accessToken: 'synthetic', source: 'login', updatedAt: 'x' }) },
      transport: { request: vi.fn() },
    })
    const mapped = await instance.resolveModel(PROXY_PROVIDER_ID, model)
    expect(mapped).toMatchObject({ context: { contextWindow: 1000000 }, defaultMaxTokens: 128000, inputModalities: ['text', 'image'] })
    expect(mapped.reasoning).toBeUndefined()
    target = 'unknown-text-target'
    const unknown = await instance.resolveModel(PROXY_PROVIDER_ID, model)
    expect(unknown.inputModalities).toEqual(['text'])
    expect(unknown.context).toBeUndefined()
    expect(unknown.defaultMaxTokens).toBeUndefined()
    expect(unknown.reasoning).toBeUndefined()
    target = 'gemini-3.1-flash-image'
    await expect(instance.resolveModel(PROXY_PROVIDER_ID, model)).rejects.toMatchObject({ code: 'INVALID_MODEL' })
  })

  it('Уровень по умолчанию Gemini 3.5 согласован со значением core по умолчанию medium', async () => {
    expect(await adapter([]).resolveModel(PROXY_PROVIDER_ID, 'antigravity-gemini-3.5-flash')).toMatchObject({ reasoning: { defaultEffort: 'medium' } })
  })
  it('Скрытие влияет только на каталог выбора: имя и уровень по умолчанию по-прежнему разрешаются, явный уровень приоритетен, а target — наивысший приоритет', async () => {
    let settings: Pick<AntigravityHostConfig, 'modelOverrides'> = { modelOverrides: { [model]: { enabled: false, name: 'My Flash', effort: 'high' } } }
    const bodies: Array<{ model: string }> = []
    const instance = new AntigravityProxyAdapter({
      readSettings: () => settings,
      credential: { credential: async () => ({ accessToken: 'synthetic', source: 'login', updatedAt: 'x' }) },
      transport: { request: async input => {
        if (input.url.includes('fetchAvailableModels')) return Response.json({ models: { 'gemini-3.8-flash-low': {}, 'gemini-3.8-flash-medium': {}, 'gemini-3.8-flash-high': {} } })
        bodies.push(JSON.parse(String(input.body)))
        return new Response(`data: ${JSON.stringify(event([{ text: 'ok' }], 'STOP'))}\n\n`)
      } },
    })
    expect(await instance.listModels(PROXY_PROVIDER_ID)).toEqual([])
    expect(await instance.discoverModels()).toContainEqual(expect.objectContaining({ id: model, name: 'My Flash' }))
    expect(await instance.resolveModel(PROXY_PROVIDER_ID, model)).toMatchObject({ name: 'My Flash', reasoning: { defaultEffort: 'high' }, inputModalities: ['text'] })
    await collect(instance.stream(options))
    await collect(instance.stream({ ...options, reasoningEffort: ReasoningEffortId('low') }))
    settings = { modelOverrides: { [model]: { target: 'claude-opus-5-5-low', effort: 'high' } } }
    await collect(instance.stream({ ...options, reasoningEffort: ReasoningEffortId('high') }))
    expect(bodies.map(body => body.model)).toEqual(['gemini-3.8-flash-high', 'gemini-3.8-flash-low', 'claude-opus-5-5-low'])
  })

  it('Подготовка и передача используют одни и те же поколения настроек и возможностей вложений, а следующая подготовка читает новые настройки', async () => {
    const image = { attachmentId: 'synthetic-image', mediaType: 'image/png', width: 4000, height: 4000, bytes: 3 } as ImageAttachmentRef
    let settings: Pick<AntigravityHostConfig, 'modelOverrides'> = { modelOverrides: { [model]: { effort: 'low', name: 'before' } } }
    const reader: ProxyAttachmentReader = { readImage: vi.fn(), readImageRequest: vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' })) }
    let attachments: ProxyAttachmentReader | undefined = reader
    const bodies: Array<{ model: string }> = []
    const instance = new AntigravityProxyAdapter({
      readSettings: () => settings, attachments: () => attachments,
      credential: { credential: async () => ({ accessToken: 'synthetic', source: 'login', updatedAt: 'x' }) },
      transport: { request: async input => {
        bodies.push(JSON.parse(String(input.body)))
        return new Response(`data: ${JSON.stringify(event([{ text: 'ok' }], 'STOP'))}\n\n`)
      } },
    })
    const prepared = await instance.prepareCall(PROXY_PROVIDER_ID, model)
    settings = { modelOverrides: { [model]: { effort: 'high', name: 'after' } } }
    attachments = undefined
    expect(prepared.model).toMatchObject({ name: 'before', inputModalities: ['text', 'image'], reasoning: { defaultEffort: 'low' } })
    await collect(prepared.stream({ ...options, messages: [{ role: 'user', content: [{ type: 'image', attachment: image }] }] }))
    expect(bodies[0]?.model).toBe('gemini-3.8-flash-low')
    expect(reader.readImageRequest).toHaveBeenCalledWith(image, instance.imageRequestTarget(PROXY_PROVIDER_ID, model, image), undefined)
    expect(instance.imageRequestTarget(PROXY_PROVIDER_ID, model, image)).toMatchObject({ maxBytes: 1024 * 1024 })
    expect((await instance.prepareCall(PROXY_PROVIDER_ID, model)).model).toMatchObject({ name: 'after', inputModalities: ['text'], reasoning: { defaultEffort: 'high' } })
  })
})
