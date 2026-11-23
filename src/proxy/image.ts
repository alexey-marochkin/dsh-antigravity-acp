/**
 * Допуск изображений в режиме прокси: ссылка на вложение DSH читается как part
 * `inlineData` вышестоящего API.
 *
 * Трактовка совпадает с приватным маршрутом dsh-tool-antigravity 0.5.2:
 * - версия одного изображения: не более 4MP / 1MB (`readImageRequest` проецирует
 *   и сжимает сервис вложений хоста);
 * - бюджет inline-изображений на запрос 12MB (в байтах base64); при превышении
 *   согласуется `IMAGE_OFFLOAD_REQUIRED` по принципу «сначала самое старое», и
 *   после offload на хосте запрос повторяется;
 * - уже выгруженные хостом изображения проецируются в текст-заглушку
 *   (`offloadedImageText`) и не выдают себя за отправленные пиксели;
 * - без сервиса вложений ввод изображений даёт `UNSUPPORTED_MODALITY`, текстовая
 *   возможность при этом не страдает.
 */
import { Buffer } from 'node:buffer'
import { requestImageDimensions } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore, ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import { offloadedImageText, projectOffloadedImages, requiredImageOffload } from '@deepseek-ai/dsh-llm'
import type { LlmError } from '@deepseek-ai/dsh-llm'
import { llmError } from '../runtime/llm-error.js'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'

export const PROXY_REQUEST_IMAGE_MAX_PIXELS = 4 * 1024 * 1024
export const PROXY_REQUEST_IMAGE_MAX_BYTES = 1024 * 1024
/** Бюджет inline-изображений: байты в представлении base64; при превышении согласуется offload. */
export const PROXY_INLINE_IMAGE_BYTES = 12 * 1024 * 1024

export type ProxyAttachmentReader = Pick<AttachmentStore, 'readImage'> & {
  readImageRequest?(ref: ImageAttachmentRef, bounds: unknown, signal?: AbortSignal): Promise<{ data: Uint8Array; mediaType: string }>
}

export interface ProxyImageRead {
  mediaType: string
  encoded: string
  bytes: number
}

export function proxyImageRequestTarget(ref: ImageAttachmentRef): ImageRequestTarget {
  return { ...requestImageDimensions(ref.width, ref.height, PROXY_REQUEST_IMAGE_MAX_PIXELS), maxBytes: PROXY_REQUEST_IMAGE_MAX_BYTES }
}

/** Проецирует выгруженное изображение в текст-заглушку; невыгруженное остаётся как есть. */
export function projectProxyOffloadedImages(messages: readonly RequestMessage[]): readonly RequestMessage[] {
  return projectOffloadedImages(messages, (ref: ImageAttachmentRef) => offloadedImageText(ref))
}

/** Читает одно изображение запроса; предпочтителен `readImageRequest` (с лимитами размера и байтов). */
export async function readProxyImage(
  attachments: ProxyAttachmentReader,
  ref: ImageAttachmentRef,
  signal: AbortSignal | undefined,
): Promise<ProxyImageRead> {
  if (signal?.aborted) throw llmError('Запрос режима прокси отменён', 'CANCELLED')
  if (typeof attachments.readImageRequest === 'function') {
    const stored = await withImageAbort(attachments.readImageRequest(ref, proxyImageRequestTarget(ref), signal), signal)
    validateImageBytes(stored.data, stored.mediaType)
    return { mediaType: stored.mediaType, encoded: Buffer.from(stored.data).toString('base64'), bytes: stored.data.byteLength }
  }
  if (ref.width * ref.height > PROXY_REQUEST_IMAGE_MAX_PIXELS) throw llmError('Сервис вложений хоста не предоставил масштабирование изображения запроса; изображение превышает лимит пикселей', 'UNSUPPORTED_MODALITY')
  const stored = await withImageAbort(attachments.readImage(ref as never, signal), signal)
  validateImageBytes(stored.data, stored.ref.mediaType)
  return { mediaType: stored.ref.mediaType, encoded: Buffer.from(stored.data).toString('base64'), bytes: stored.data.byteLength }
}

function validateImageBytes(data: Uint8Array, mediaType: string): void {
  if (data.byteLength === 0 || data.byteLength > PROXY_REQUEST_IMAGE_MAX_BYTES || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType)) {
    throw llmError('Изображение запроса режима прокси превышает лимит байтов или его тип не поддерживается', 'UNSUPPORTED_MODALITY')
  }
}

async function withImageAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return operation
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      onAbort = () => reject(llmError('Запрос режима прокси отменён', 'CANCELLED'))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })])
  } finally { if (onAbort !== undefined) signal.removeEventListener('abort', onAbort) }
}

/**
 * Сколько самых старых сохраняемых изображений ещё нужно выгрузить, чтобы влезть
 * в inline-бюджет; 0 — текущий запрос помещается.
 * `sentBytes` — фактически отправленные байты каждого вложения (до base64); при
 * отсутствии оцениваются по bytes из ссылки.
 */
export function requiredProxyImageOffload(
  messages: readonly RequestMessage[],
  sentBytes: ReadonlyMap<string, number> | undefined,
): number {
  return requiredImageOffload(messages, { representation: 'base64', maxBytes: PROXY_INLINE_IMAGE_BYTES }, (block) => {
    const attachment = isRecord(block) && isRecord((block as Record<string, unknown>).attachment)
      ? (block as Record<string, unknown>).attachment as Record<string, unknown>
      : undefined
    const attachmentId = attachment && typeof attachment.attachmentId === 'string' ? attachment.attachmentId : undefined
    const sent = attachmentId === undefined ? undefined : sentBytes?.get(attachmentId)
    if (typeof sent === 'number') return sent
    return attachment && typeof attachment.bytes === 'number' ? attachment.bytes : 0
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
