/** Префикс ввода сессии ACP, уже доставленный вывод и дедупликация контекста. Историей всегда распоряжается DSH. */
import { createHash } from 'node:crypto'
import type { ContentBlock, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { AdapterRequestOptions, AdapterRequestOwner } from './request-options.js'
import { messageValue, stable } from './continuation-state.js'

export function reusableSessionKey(options: AdapterRequestOwner): string | undefined {
  if (options.purpose !== undefined || !options.sessionId) return undefined
  return `${options.sessionId}::chat`
}

export function messageSourceKind(message: RequestMessage): string | undefined {
  const source = (message as { readonly source?: { readonly kind?: unknown } }).source
  return source && typeof source.kind === 'string' ? source.kind : undefined
}

export function messageSourceForm(message: RequestMessage): string | undefined {
  const source = (message as { readonly source?: { readonly form?: unknown } }).source
  return source && typeof source.form === 'string' ? source.form : undefined
}

/** Ответ assistant можно пропустить только после проверки через outputMatches; сам по себе context form не основание для отбрасывания. */
export function shouldSendIncrement(message: RequestMessage): boolean {
  return message.role !== 'assistant'
}

/** Дедуплицируются только носители контекста; настоящий ввод пользователя, notice, relay и неизвестные категории сохраняются каждый раз. */
function contextKey(message: RequestMessage): string | undefined {
  if (message.role !== 'user') return undefined
  const kind = messageSourceKind(message)
  if (!kind || kind === 'user' || kind === 'compact-checkpoint' || kind === 'model-selection') return undefined
  const form = messageSourceForm(message)
  if (!['snapshot', 'catalog', 'instructions', 'recall'].includes(form ?? '')) return undefined
  return stable([kind, form])
}

/**
 * Опускает только тот же контекст, который действительно уже отправлен. Для снимков и каталога
 * отслеживается последняя версия, поэтому A→B→A всё равно требует отправки A. Инструкции тоже
 * могут отзывать и восстанавливать старые версии, поэтому при неизвестной идентичности файла
 * осторожно опираемся на последнюю версию; материалы только с form recall дедуплицируются по
 * полному содержимому.
 */
export function incrementalMessages(messages: readonly RequestMessage[], sentCount: number): RequestMessage[] {
  const latest = new Map<string, string>()
  const seen = new Set<string>()
  const result: RequestMessage[] = []
  for (const [index, message] of messages.entries()) {
    const key = contextKey(message)
    let duplicate = false
    if (key !== undefined) {
      const fingerprint = messageFingerprint(message)
      const stateful = messageSourceForm(message) !== 'recall'
      duplicate = stateful ? latest.get(key) === fingerprint : seen.has(`${key}\0${fingerprint}`)
      latest.set(key, fingerprint)
      seen.add(`${key}\0${fingerprint}`)
    }
    if (index >= sentCount && shouldSendIncrement(message) && !duplicate) result.push(message)
  }
  // Текущий запрос пользователя переносится в конец для акцента; относительный порядок остальных новых сообщений не меняется.
  const latestUser = result.findLastIndex(message => message.role === 'user'
    && (messageSourceKind(message) === undefined || messageSourceKind(message) === 'user'))
  if (latestUser >= 0 && latestUser < result.length - 1) result.push(...result.splice(latestUser, 1))
  return result
}

export function messageFingerprint(message: RequestMessage): string {
  return stable(messageValue(message))
}

export function prefixHash(messages: readonly RequestMessage[], count: number = messages.length): string {
  const hash = createHash('sha256')
  for (const message of messages.slice(0, count)) hash.update(messageFingerprint(message)).update('\0')
  return hash.digest('hex')
}

export function prefixMatches(messages: readonly RequestMessage[], sentCount: number, sentHash: string): boolean {
  return Number.isSafeInteger(sentCount) && sentCount >= 0 && sentCount <= messages.length
    && prefixHash(messages, sentCount) === sentHash
}

/** Хранит отпечаток фактически доставленных blocks, не записывая тело вывода на диск. */
export function outputHash(blocks: readonly ContentBlock[]): string {
  return createHash('sha256').update(stable(blocks)).digest('hex')
}

/** Ответ assistant в новой истории должен быть ровно тем выводом, что доставлен на прошлом шаге, и стоять перед всеми новыми входами. */
export function outputMatches(fresh: readonly RequestMessage[], expected: string | undefined): boolean {
  if (expected === undefined) return false
  const blocks: ContentBlock[] = []
  let inputSeen = false
  for (const message of fresh) {
    if (message.role === 'assistant') {
      if (inputSeen) return false
      blocks.push(...message.content)
    } else inputSeen = true
  }
  return outputHash(blocks) === expected
}

export function routeFingerprint(
  options: Pick<AdapterRequestOptions, 'provider' | 'model' | 'reasoningEffort' | 'system' | 'tools'>,
  override?: { target?: string; effort?: string },
): string {
  return createHash('sha256').update(stable({
    provider: options.provider, model: options.model, effort: options.reasoningEffort?.toString(),
    // При неизменном публичном ID модели официальное отображение или уровень по умолчанию со страницы настроек всё равно могут изменить фактический маршрут.
    override,
    system: options.system ?? '',
    tools: [...(options.tools ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
  })).digest('hex')
}
