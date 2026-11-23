import type { LlmError } from '@deepseek-ai/dsh-llm'
import { llmError } from '../runtime/llm-error.js'
import type { ContentBlock as DshContentBlock, ImageBlock, RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  assertPromptWithinBudget,
  buildPromptContent,
  currentRequestAnchorBlock,
  currentRequestBlock,
  encodeMessage,
  fitMessagesToPromptBudget,
  historyNoticeBlock,
  historyTruncatedBlock,
  promptContentUtf8Bytes,
} from './prompt-transcript.js'

export type ImageReader = (ref: ImageAttachmentRef, signal?: AbortSignal) => Promise<StoredImageAttachment>
export interface ImageContentOptions {
  readImage?: ImageReader
  supported: boolean
  signal?: AbortSignal
  maxPromptBytes?: number
  onHistoryTruncated?: (info: { omittedCount: number; omittedBytes: number; totalBytes: number }) => void
}

function aborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw llmError('Чтение изображения отменено', 'AGY_ABORTED')
}

async function imageContent(block: ImageBlock, options: ImageContentOptions): Promise<ContentBlock> {
  aborted(options.signal)
  if (block.offloaded) return { type: 'text', text: '[Это изображение выгружено DSH, пиксели изображения в этот раз не отправлялись.]' }
  if (!options.supported || !options.readImage) {
    throw llmError('Текущее подключение ACP или служба вложений DSH не поддерживает чтение изображений, отправить это изображение нельзя; подключите службу ACP с поддержкой изображений и повторите попытку', 'AGY_IMAGE_UNAVAILABLE')
  }
  const signal = options.signal
  let cleanup = (): void => {}
  const cancelled = new Promise<never>((_resolve, reject) => {
    const cancel = (): void => reject(llmError('Чтение изображения отменено', 'AGY_ABORTED'))
    signal?.addEventListener('abort', cancel, { once: true })
    cleanup = () => signal?.removeEventListener('abort', cancel)
    if (signal?.aborted) cancel()
  })
  let stored: StoredImageAttachment
  try {
    stored = await Promise.race([options.readImage(block.attachment, signal), cancelled])
  } finally { cleanup() }
  aborted(signal)
  if (stored.ref.attachmentId !== block.attachment.attachmentId || stored.ref.mediaType !== block.attachment.mediaType
    || !(stored.data instanceof Uint8Array) || stored.data.byteLength !== block.attachment.bytes
    || stored.data.byteLength === 0 || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(stored.ref.mediaType)) {
    throw llmError('Результат чтения вложения DSH не совпадает со ссылкой на изображение, отправка остановлена', 'AGY_INVALID_IMAGE')
  }
  return { type: 'image', mimeType: stored.ref.mediaType, data: Buffer.from(stored.data).toString('base64') }
}

/** Native image blocks follow the message envelope that owns them; bytes only come from the host attachment service. */
export async function buildPromptWithImages(
  system: string | undefined, messages: readonly RequestMessage[], tools: readonly ToolSchema[], options: ImageContentOptions,
): Promise<ContentBlock[]> {
  const head = buildPromptContent(system, [], tools)
  if (messages.length === 0) {
    assertPromptWithinBudget(head, options.maxPromptBytes)
    return head
  }
  const anchor = currentRequestAnchorBlock(messages)
  const historyNotice = historyNoticeBlock()
  const current = currentRequestBlock(messages)
  const fixedBytes = promptContentUtf8Bytes([
    ...head,
    ...(anchor ? [anchor] : []),
    historyNotice,
    ...(current ? [current] : []),
  ])
  const fitted = fitMessagesToPromptBudget(messages, fixedBytes, options.maxPromptBytes)
  const content: ContentBlock[] = [...head]
  if (anchor) content.push(anchor)
  content.push(historyNotice)
  if (fitted.omittedCount > 0) content.push(historyTruncatedBlock(fitted.omittedCount, fitted.omittedBytes))
  await appendMessageContent(content, fitted.messages, options)
  // Самый новый запрос пользователя ставится в конец для акцента; байты изображений по-прежнему идут в конверте своих сообщений.
  if (current) content.push(current)
  assertPromptWithinBudget(content, options.maxPromptBytes)
  if (fitted.omittedCount > 0) {
    options.onHistoryTruncated?.({
      omittedCount: fitted.omittedCount,
      omittedBytes: fitted.omittedBytes,
      totalBytes: promptContentUtf8Bytes(content),
    })
  }
  return content
}

/**
 * Инкрементальный prompt при переиспользовании сессии ACP: кодируются только новые сообщения хода.
 *
 * В сессии уже есть собственная история (на реальном агенте проверено, что официальный agent
 * сохраняет контекст), поэтому system / политика инструментов / старые сообщения не повторяются;
 * эти новые сообщения и есть ввод пользователя в текущем ходе.
 */
export async function buildPromptDeltaWithImages(
  messages: readonly RequestMessage[], options: ImageContentOptions,
): Promise<ContentBlock[]> {
  const content: ContentBlock[] = []
  await appendMessageContent(content, messages, options)
  assertPromptWithinBudget(content, options.maxPromptBytes)
  return content
}

async function appendMessageContent(
  content: ContentBlock[], messages: readonly RequestMessage[], options: ImageContentOptions,
): Promise<void> {
  for (const message of messages) {
    aborted(options.signal)
    content.push({ type: 'text', text: encodeMessage(message) })
    for (const block of message.content) {
      if (block.type === 'image') content.push(await imageContent(block, options))
      else if (block.type === 'file') throw llmError('Ссылку на файл DSH обязан сначала спроецировать в читаемый текст', 'AGY_UNSUPPORTED_CONTENT')
    }
  }
}

export async function buildToolResultContent(
  blocks: readonly DshContentBlock[], options: ImageContentOptions,
): Promise<CallToolResult['content']> {
  const content: CallToolResult['content'] = []
  for (const block of blocks) {
    aborted(options.signal)
    if (block.type === 'image') {
      const image = await imageContent(block, options)
      if (image.type === 'image') content.push({ type: 'image', data: image.data, mimeType: image.mimeType })
      else if (image.type === 'text') content.push({ type: 'text', text: image.text })
    } else if (block.type === 'text') content.push({ type: 'text', text: block.text })
    else throw llmError(`Результат инструмента содержит ещё не поддерживаемый тип содержимого: ${block.type}`, 'AGY_UNSUPPORTED_CONTENT')
  }
  return content
}
