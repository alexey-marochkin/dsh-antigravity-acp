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
  /**
   * 历史超出单次 prompt 字节预算时的处理方式：
   * - false/缺省：静默裁剪最早的历史（旧行为，会丢上下文且不可见）；
   * - true：抛 `CONTEXT_WINDOW_EXCEEDED`，让宿主 compact-basic 先压缩历史再重试。
   */
  throwOnHistoryOverflow?: boolean
  onHistoryTruncated?: (info: { omittedCount: number; omittedBytes: number; totalBytes: number }) => void
}

function aborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw llmError('图像读取已取消', 'AGY_ABORTED')
}

async function imageContent(block: ImageBlock, options: ImageContentOptions): Promise<ContentBlock> {
  aborted(options.signal)
  if (block.offloaded) return { type: 'text', text: '[此图像已由 DSH 卸载，本次没有发送图像像素。]' }
  if (!options.supported || !options.readImage) {
    throw llmError('当前 ACP 连接或 DSH 附件服务不支持图像读取，无法发送这张图片；请连接支持图像的 ACP 服务后重试', 'AGY_IMAGE_UNAVAILABLE')
  }
  const signal = options.signal
  let cleanup = (): void => {}
  const cancelled = new Promise<never>((_resolve, reject) => {
    const cancel = (): void => reject(llmError('图像读取已取消', 'AGY_ABORTED'))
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
    throw llmError('DSH 附件读取结果与图像引用不一致，已停止发送', 'AGY_INVALID_IMAGE')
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
  if (fitted.omittedCount > 0 && options.throwOnHistoryOverflow === true) {
    // 历史装不进单次 prompt：交给宿主先压缩历史，而不是静默丢掉最早的消息。
    // 若固定块（system/工具/当前请求）本身就超预算，压缩历史也救不了，报明确错误。
    const limit = options.maxPromptBytes ?? 176_000
    if (fixedBytes >= limit - 512) {
      throw llmError('单次 ACP prompt 超出字节预算：请精简当前输入或新建对话', 'AGY_PROMPT_TOO_LARGE')
    }
    throw llmError(
      'ACP 无法完整发送此对话的历史。未发送截断版本，请先在 DSH 中压缩历史后重试。',
      'CONTEXT_WINDOW_EXCEEDED',
    )
  }
  const content: ContentBlock[] = [...head]
  if (anchor) content.push(anchor)
  content.push(historyNotice)
  if (fitted.omittedCount > 0) content.push(historyTruncatedBlock(fitted.omittedCount, fitted.omittedBytes))
  await appendMessageContent(content, fitted.messages, options)
  // 最新用户请求放到最后强调；图片字节仍跟随各自消息的信封块。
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
 * 复用 ACP 会话时的增量 prompt：只编码本轮新增消息。
 *
 * 会话已有原生历史（真机验证官方 agent 会保留上下文），因此不再重复
 * system / 工具策略 / 旧消息；这些新增消息本身就是本轮的用户输入。
 */
export async function buildPromptDeltaWithImages(
  messages: readonly RequestMessage[], options: ImageContentOptions,
  refreshedSystem?: { system?: string; slots: readonly RequestMessage[] },
): Promise<ContentBlock[]> {
  const content: ContentBlock[] = []
  if (refreshedSystem) {
    content.push({ type: 'text', text: 'DSH has replaced the previous host instructions with the following current snapshot.' })
    content.push({ type: 'text', text: `<dsh-system>${refreshedSystem.system ?? ''}</dsh-system>` })
    await appendMessageContent(content, refreshedSystem.slots, options)
  }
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
      else if (block.type === 'file') throw llmError('文件引用必须先由 DSH 投影为可读文本', 'AGY_UNSUPPORTED_CONTENT')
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
    else throw llmError(`工具结果包含尚不支持的内容类型：${block.type}`, 'AGY_UNSUPPORTED_CONTENT')
  }
  return content
}
