/**
 * Сериализация истории запросов DSH → содержимого ACP `session/prompt` (собственная реализация).
 *
 * Предпосылка решения (жёсткое ограничение): **историей владеет DSH**. Этот файл не создаёт ни
 * хранилища сессий, ни базы данных, ни файлов — новый ход полностью кодирует
 * `GenerateOptions.messages` + `options.system` в prompt ACP, а продолжение после инструментов
 * возвращает результат прямо через MCP и не пересылает историю.
 *
 * Формат носителя: `PromptRequest.prompt` в ACP — это `ContentBlock[]`; наша реализация кодирует
 * каждое сообщение DSH в один конверт-блок `TextContent`:
 *
 *     <dsh-message role="user">{"content":[{"type":"text","text":"hi"}]}</dsh-message>
 *
 * Конверт использует угловые теги (JSON-телу они не мешают: сам тег не является корректным
 * JSON), атрибут role сохраняет границу роли, а тело — JSON-массив блоков content этого
 * сообщения. `parsePromptTranscript` восстанавливает role и content без потерь, поэтому
 * отображение **обратимо**; при создании нового хода tool-call / tool result из истории тоже
 * входят в prompt в конверте, и agent видит полный след работы с инструментами со стороны DSH.
 *
 * `options.system` кодируется отдельно как блок `<dsh-system>` и ставится первым.
 */
import type { ContentBlock, TextContent } from '@agentclientprotocol/sdk'
import type { RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import { llmError } from '../runtime/llm-error.js'
import { renderToolSignatures } from './tool-args.js'

/** Префикс открывающего тега конверта сообщения (далее `role="…"` и `>`). */
const MESSAGE_OPEN_PREFIX = '<dsh-message role="'
const MESSAGE_OPEN_SUFFIX = '">'
const MESSAGE_CLOSE = '</dsh-message>'
const SYSTEM_OPEN = '<dsh-system>'
const SYSTEM_CLOSE = '</dsh-system>'
/** Маркер блока описания политики инструментов (фиксированный текст, в обратном разборе сообщений не участвует). */
const POLICY_OPEN = '<dsh-tool-policy>'
const POLICY_CLOSE = '</dsh-tool-policy>'
/** Маркер блока сигнатур параметров инструментов (фиксированный текст, в обратном разборе не участвует). */
const SIGNATURES_OPEN = '<dsh-tool-signatures>'
const SIGNATURES_CLOSE = '</dsh-tool-signatures>'
/** Маркер блока пояснения о переигровке истории (фиксированный текст, в обратном разборе не участвует). */
export const HISTORY_OPEN = '<dsh-conversation-history>'
export const HISTORY_CLOSE = '</dsh-conversation-history>'
/** Маркер блока уведомления об усечении истории (фиксированный текст, в обратном разборе не участвует). */
export const HISTORY_TRUNCATED_OPEN = '<dsh-history-truncated>'
export const HISTORY_TRUNCATED_CLOSE = '</dsh-history-truncated>'
/** Маркер заголовочного якоря текущего запроса (чистый текст, в обратном разборе сообщений не участвует). */
export const CURRENT_REQUEST_ANCHOR_OPEN = '<dsh-current-request-anchor>'
export const CURRENT_REQUEST_ANCHOR_CLOSE = '</dsh-current-request-anchor>'
/** Маркер блока акцента текущего запроса (чистый текст, в обратном разборе сообщений не участвует). */
export const CURRENT_REQUEST_OPEN = '<dsh-current-request>'
export const CURRENT_REQUEST_CLOSE = '</dsh-current-request>'

/**
 * Жёсткий предел agy.exe для одного session/prompt — 192 001 байт UTF-8.
 * Около 16 KB оставлено запасом на переводы строк между блоками и накладные расходы передачи,
 * чтобы объём контролировался уже на этапе сборки и вышестоящая сторона молча не отрезала
 * свежие инструкции с конца.
 */
export const ACP_PROMPT_BYTE_BUDGET = 176_000
const HEAD_ANCHOR_MAX_CHARS = 2_000

/**
 * Пояснение о политике инструментов, прилагаемое к каждому prompt.
 *
 * Сессия одновременно закрывает встроенные инструменты AGY и ACP fs/terminal и загружает схему
 * MCP от DSH. Здесь описаны точка входа инструментов и семантика результатов, чтобы модель не
 * переносила привычки нативных инструментов и не понимала отказы DSH превратно.
 */
export const TOOL_POLICY_TEXT = [
  'Эта сессия работает в интеграции с DSH (DeepSeek Harness), инструменты согласованы с DSH:',
  '- Список инструментов этой сессии и есть ваш вход инструментов; для чтения и записи файлов, исполнения команд и поиска по коду используйте только их: права и аудит у них те же, что в DSH.',
  '- Нативные инструменты agy (read_file / write_file / edit_file / run_command / view_file / list_dir / grep_search / find_by_name и т.п.) в этой интеграции недоступны: сессия закрыла встроенные инструменты и клиентские возможности fs/terminal.',
  '- Не запрашивайте нативные возможности повторно; сразу выполняйте задачу эквивалентными инструментами этой сессии.',
  '- Инструменты MCP этой сессии подтверждает и исполняет DSH, результат возвращается внутри текущего prompt ACP; отказ или сбой с isError=true — окончательный результат, не обходите подтверждение и не повторяйте исполнение.',
  '- Отказ в правах ACP может произойти ещё до передачи плагину DSH. По тексту Denied by user или pre-tool hook нельзя утверждать, что DSH глобально запретил инструменты, и нельзя предлагать отключить песочницу или подтверждение. Явно сообщайте, что источник отказа не проверен.',
].join('\n')

/**
 * Пояснение о переигровке истории. Новый ход кодирует всю историю DSH (с обширным следом работы
 * инструментов) в один prompt ACP; официальный agent каждый ход создаёт сессию заново,
 * собственной истории диалога у него нет, и «что делать сейчас» он определяет только по этому
 * тексту. Без явной границы он продолжает незавершённую задачу из истории, и это выглядит как
 * «следующие слова пользователя не передались».
 */
export const HISTORY_NOTICE_TEXT = [
  'Ниже — диалог и след работы инструментов, имевшие место до этого запроса; они переигрываются как справочный материал и не являются новым заданием.',
  'Не продолжайте незавершённые шаги только потому, что они есть в истории.',
].join('\n')

/** Пояснение к текущему запросу: последнее настоящее сообщение пользователя выделяется из истории отдельно. */
export const CURRENT_REQUEST_NOTICE_TEXT = [
  'Ниже — самое свежее сообщение пользователя, на которое нужно ответить (ориентируйтесь на него, приоритет выше истории выше).',
  'Отвечайте прямо на него; продолжать незавершённую работу из истории можно, только если оно явно просит продолжить.',
].join('\n')

/** Разобранный конверт одного сообщения. */
export interface TranscriptEntry {
  /** Роль сообщения DSH. */
  role: string
  /** Блоки content этого сообщения (восстановлены из JSON, форма совпадает с DSH ContentBlock). */
  content: unknown[]
  toolCallId?: string
  isError?: boolean
}

function textBlock(text: string): TextContent & { type: 'text' } {
  return { type: 'text', text }
}

/** Кодирует одно сообщение запроса DSH в текст конверта. */
export function encodeMessage(message: RequestMessage): string {
  const payload = JSON.stringify(message.role === 'tool'
    ? { content: message.content, toolCallId: message.toolCallId, isError: message.isError === true }
    : message.content).replaceAll('<', '\\u003c')
  return `${MESSAGE_OPEN_PREFIX}${message.role}${MESSAGE_OPEN_SUFFIX}${payload}${MESSAGE_CLOSE}`
}

export interface BudgetedMessages {
  messages: readonly RequestMessage[]
  omittedCount: number
  omittedBytes: number
}

/** Считает суммарный объём UTF-8 всех текстовых блоков набора ACP ContentBlock. */
export function promptContentUtf8Bytes(blocks: readonly ContentBlock[]): number {
  let bytes = 0
  for (const block of blocks) {
    if (block.type === 'text') bytes += Buffer.byteLength(block.text, 'utf8')
  }
  return bytes
}

/** Если собранный prompt всё равно превышает предел байт ACP, выдаёт явную ошибку, а не позволяет вышестоящей стороне молча усечь его. */
export function assertPromptWithinBudget(blocks: readonly ContentBlock[], maxBytes = ACP_PROMPT_BYTE_BUDGET): void {
  const bytes = promptContentUtf8Bytes(blocks)
  if (bytes <= maxBytes) return
  throw llmError(
    `Объём одного prompt ACP (${bytes} байт UTF-8) превышает безопасный предел agy (${maxBytes} байт / жёсткий предел 192 001 байт), отправка заблокирована, чтобы избежать молчаливого усечения; сократите текущий ввод, начните новый диалог или включите компактификацию`,
    'AGY_PROMPT_TOO_LARGE',
  )
}

/**
 * Сохраняет историю с конца по бюджету байт: в первую очередь целиком доставляются фиксированные
 * блоки (system / политика инструментов / сигнатуры / якорь текущего запроса) и недавний диалог,
 * отсекается только самый старый след истории.
 */
export function fitMessagesToPromptBudget(
  messages: readonly RequestMessage[],
  fixedBytes: number,
  maxBytes = ACP_PROMPT_BYTE_BUDGET,
): BudgetedMessages {
  if (messages.length === 0) return { messages, omittedCount: 0, omittedBytes: 0 }
  const encodedBytes = messages.map((message) => Buffer.byteLength(encodeMessage(message), 'utf8'))
  const totalHistoryBytes = encodedBytes.reduce((sum, size) => sum + size, 0)
  const budget = maxBytes - fixedBytes
  if (totalHistoryBytes <= budget) return { messages, omittedCount: 0, omittedBytes: 0 }

  // Резервируем байты под блок уведомления об усечении.
  const noticeReserve = 512
  const available = Math.max(0, budget - noticeReserve)
  let used = 0
  let startIndex = messages.length
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const size = encodedBytes[index]!
    if (used + size > available) break
    used += size
    startIndex = index
  }
  const omittedCount = startIndex
  const omittedBytes = encodedBytes.slice(0, startIndex).reduce((sum, size) => sum + size, 0)
  return {
    messages: messages.slice(startIndex),
    omittedCount,
    omittedBytes,
  }
}

/**
 * Собирает последовательность блоков content одного prompt ACP: сначала system (если задан),
 * затем политика инструментов, сигнатуры инструментов, заголовочный якорь текущего запроса,
 * пояснение о переигровке истории, конверты недавних сообщений DSH в пределах бюджета и в конце —
 * полный блок акцента с самым свежим запросом пользователя.
 */
export function buildPromptContent(
  system: string | undefined,
  messages: readonly RequestMessage[],
  tools: readonly ToolSchema[] = [],
  maxBytes = ACP_PROMPT_BYTE_BUDGET,
): ContentBlock[] {
  const head: ContentBlock[] = []
  if (system !== undefined && system !== '') head.push(textBlock(`${SYSTEM_OPEN}${system}${SYSTEM_CLOSE}`))
  // Политика инструментов идёт сразу за system: модель узнаёт, что нативные fs/terminal здесь прав не получают и нужно пользоваться инструментами сессии.
  head.push(textBlock(`${POLICY_OPEN}${TOOL_POLICY_TEXT}${POLICY_CLOSE}`))
  // Официальная сторона лишь записывает схему инструментов MCP в файл на диске, а модель часто
  // угадывает параметры, не прочитав его; компактные сигнатуры кладутся прямо в prompt, чтобы
  // обязательные пункты и имена параметров были видны при вызове.
  const signatures = renderToolSignatures(tools)
  if (signatures !== undefined) head.push(textBlock(`${SIGNATURES_OPEN}${signatures}${SIGNATURES_CLOSE}`))

  if (messages.length === 0) return head

  const anchor = currentRequestAnchorBlock(messages)
  const historyNotice = historyNoticeBlock()
  const current = currentRequestBlock(messages)
  const fixedBlocks = [
    ...head,
    ...(anchor ? [anchor] : []),
    historyNotice,
    ...(current ? [current] : []),
  ]
  const fitted = fitMessagesToPromptBudget(messages, promptContentUtf8Bytes(fixedBlocks), maxBytes)

  const blocks: ContentBlock[] = [...head]
  if (anchor) blocks.push(anchor)
  blocks.push(historyNotice)
  if (fitted.omittedCount > 0) blocks.push(historyTruncatedBlock(fitted.omittedCount, fitted.omittedBytes))
  for (const message of fitted.messages) blocks.push(textBlock(encodeMessage(message)))
  // Самый свежий запрос пользователя ставится в конец: перед ним могут идти вставленные блоки
  // time-context / hindsight и т.п., и без акцента внимание модели остаётся на старой задаче.
  if (current) blocks.push(current)
  return blocks
}

/** Блок пояснения о переигровке истории; в обратном разборе сообщений не участвует. */
export function historyNoticeBlock(): ContentBlock {
  return textBlock(`${HISTORY_OPEN}${HISTORY_NOTICE_TEXT}${HISTORY_CLOSE}`)
}

/** Блок уведомления, когда начало истории отсечено бюджетом; в обратном разборе сообщений не участвует. */
export function historyTruncatedBlock(omittedCount: number, omittedBytes: number): ContentBlock {
  return textBlock([
    HISTORY_TRUNCATED_OPEN,
    `Из-за предела около 192 KB на один prompt ACP автоматически опущены самые ранние ${omittedCount} сообщений истории (около ${Math.ceil(omittedBytes / 1024)} KB); сохранены только недавний контекст и текущий запрос.`,
    'Продолжайте сразу на основе недавнего контекста ниже и самого свежего запроса пользователя; не возвращайтесь к опущенным старым задачам.',
    HISTORY_TRUNCATED_CLOSE,
  ].join('\n'))
}

/**
 * Самый свежий настоящий запрос пользователя.
 *
 * DSH дописывает после сообщения пользователя вставленные блоки с ролью `user`
 * (time-context / runtime-context / hindsight / каталог навыков…), у них есть собственный
 * `source.kind`; если смотреть только на role, последний вставленный блок будет принят за
 * запрос. У разового запроса (RequestUserInput) источника нет, он считается вводом
 * пользователя.
 */
export function latestUserRequest(messages: readonly RequestMessage[]): RequestMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || message.role !== 'user') continue
    const source = (message as { readonly source?: { readonly kind?: unknown } }).source
    if (source === undefined || source.kind === 'user') return message
  }
  return undefined
}

function latestUserRequestText(messages: readonly RequestMessage[]): string | undefined {
  const latest = latestUserRequest(messages)
  if (!latest) return undefined
  const parts: string[] = []
  for (const block of latest.content) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'image') parts.push('[К этому сообщению приложено изображение; см. соответствующий блок сообщения выше]')
    else parts.push(`[К этому сообщению приложено содержимое ${block.type}; см. соответствующий блок сообщения выше]`)
  }
  const body = parts.join('\n').trim()
  return body === '' ? '(в этом сообщении нет текста)' : body
}

/**
 * Заголовочный якорь запроса: до переигровки истории объявляет, на какой запрос пользователя
 * нужно ответить, чтобы при крайнем усечении, отрезавшем финальный блок акцента, модель не
 * скатилась к повторению самой ранней задачи из истории.
 */
export function currentRequestAnchorBlock(messages: readonly RequestMessage[]): ContentBlock | undefined {
  const body = latestUserRequestText(messages)
  if (body === undefined) return undefined
  const preview = body.length > HEAD_ANCHOR_MAX_CHARS ? `${body.slice(0, HEAD_ANCHOR_MAX_CHARS)}… (полный текст см. в конце)` : body
  return textBlock([
    CURRENT_REQUEST_ANCHOR_OPEN,
    'Ниже — краткое содержание самого свежего запроса пользователя, на который нужно ответить (полный текст и акцент см. в конце):',
    preview,
    CURRENT_REQUEST_ANCHOR_CLOSE,
  ].join('\n'))
}

/**
 * Блок акцента текущего запроса: видимое содержимое свежего сообщения пользователя копируется
 * как простой текст.
 *
 * Конверт `<dsh-message>` намеренно не копируется — иначе `parsePromptTranscript` разобрал бы
 * одно и то же сообщение дважды; здесь нужен только однозначный сигнал модели «отвечай вот
 * на это».
 */
export function currentRequestBlock(messages: readonly RequestMessage[]): ContentBlock | undefined {
  const body = latestUserRequestText(messages)
  if (body === undefined) return undefined
  return textBlock([
    CURRENT_REQUEST_OPEN,
    CURRENT_REQUEST_NOTICE_TEXT,
    body,
    CURRENT_REQUEST_CLOSE,
  ].join('\n'))
}

/**
 * Обратный разбор: восстанавливает текст system и последовательность конвертов сообщений из
 * набора текстов ACP TextContent.
 * Служит для проверок в тестах; рабочий путь от него не зависит.
 */
export function parsePromptTranscript(blocks: readonly ContentBlock[]): { system?: string; entries: TranscriptEntry[] } {
  const texts = blocks
    .filter((block): block is TextContent & { type: 'text' } => block.type === 'text')
    .map((block) => block.text)
  let system: string | undefined
  const entries: TranscriptEntry[] = []
  for (const text of texts) {
    if (text.startsWith(SYSTEM_OPEN) && text.endsWith(SYSTEM_CLOSE)) {
      system = text.slice(SYSTEM_OPEN.length, text.length - SYSTEM_CLOSE.length)
      continue
    }
    // Пояснение об истории, уведомление об усечении и якорь текущего запроса только направляют
    // модель и не являются сообщениями: они пропускаются, иначе текстовая копия текущего запроса
    // попала бы в результат обратного разбора повторно.
    if (
      text.startsWith(HISTORY_OPEN)
      || text.startsWith(HISTORY_TRUNCATED_OPEN)
      || text.startsWith(CURRENT_REQUEST_ANCHOR_OPEN)
      || text.startsWith(CURRENT_REQUEST_OPEN)
    ) continue
    entries.push(...parseMessageEnvelopes(text))
  }
  return system === undefined ? { entries } : { system, entries }
}

function parseMessageEnvelopes(text: string): TranscriptEntry[] {
  const entries: TranscriptEntry[] = []
  let cursor = 0
  for (;;) {
    const open = text.indexOf(MESSAGE_OPEN_PREFIX, cursor)
    if (open < 0) break
    const roleStart = open + MESSAGE_OPEN_PREFIX.length
    const roleEnd = text.indexOf(MESSAGE_OPEN_SUFFIX, roleStart)
    if (roleEnd < 0) break
    const bodyStart = roleEnd + MESSAGE_OPEN_SUFFIX.length
    const bodyEnd = text.indexOf(MESSAGE_CLOSE, bodyStart)
    if (bodyEnd < 0) break
    const role = text.slice(roleStart, roleEnd)
    const body = text.slice(bodyStart, bodyEnd)
    try {
      const content = JSON.parse(body) as unknown
      if (Array.isArray(content)) {
        entries.push({ role, content: content as unknown[] })
      } else if (role === 'tool' && content !== null && typeof content === 'object') {
        const payload = content as Record<string, unknown>
        if (Array.isArray(payload.content) && typeof payload.toolCallId === 'string' && typeof payload.isError === 'boolean') {
          entries.push({ role, content: payload.content, toolCallId: payload.toolCallId, isError: payload.isError })
        }
      }
    } catch {
      // Это не конверт нашего модуля (содержимое создано не этим adapter) — пропускаем как
      // есть и не угадываем структуру.
    }
    cursor = bodyEnd + MESSAGE_CLOSE.length
  }
  return entries
}

/** Legacy text-only helper; native image results use buildToolResultContent. */
export function renderToolResultText(blocks: readonly { type: string; [key: string]: unknown }[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
      continue
    }
    throw llmError('Нетекстовый результат инструмента должен идти по нативному каналу содержимого; сериализовать его в текст JSON нельзя', 'AGY_UNSUPPORTED_CONTENT')
  }
  return parts.join('\n')
}
