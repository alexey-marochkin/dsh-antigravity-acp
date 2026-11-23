import { describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ImageBlock } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { buildPromptDeltaWithImages, buildPromptWithImages, buildToolResultContent } from '../src/adapter/image-content.js'

const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cCioAAAAASUVORK5CYII=', 'base64')
const ref = { attachmentId: 'sha256:test', mediaType: 'image/png', bytes: data.length, width: 1, height: 1 } as ImageAttachmentRef
const block: ImageBlock = { type: 'image', attachment: ref }

describe('host-owned native image transport', () => {
  it('sends verified image bytes as ACP image content, not a JSON replacement', async () => {
    const readImage = vi.fn(async () => ({ ref, data }))
    const result = await buildPromptWithImages(undefined, [createUserMessage({ content: [block], source: { kind: 'user' } })], [], { readImage, supported: true })
    // Изображение остаётся нативным блоком байтов (следует за конвертом сообщения), а не заменой JSON-текста.
    expect(result.filter((item) => item.type === 'image')).toEqual([
      { type: 'image', mimeType: 'image/png', data: data.toString('base64') },
    ])
    // В конце идёт акцентный блок текущего запроса: последнее сообщение пользователя явно выделено, чтобы его не затопили внедрённые блоки истории.
    expect(result.at(-1)).toMatchObject({ type: 'text', text: expect.stringContaining('<dsh-current-request>') })
    expect(readImage).toHaveBeenCalledWith(ref, undefined)
    expect(result.filter((item) => item.type === 'text').some((item) => item.text.includes(data.toString('base64')))).toBe(false)
  })
  it('preserves native tool images and adjoining text in MCP results', async () => {
    expect(await buildToolResultContent([{ type: 'text', text: 'screenshot' }, block], { readImage: async () => ({ ref, data }), supported: true })).toEqual([
      { type: 'text', text: 'screenshot' }, { type: 'image', mimeType: 'image/png', data: data.toString('base64') },
    ])
  })
  it('offloaded image remains explicit text and is never read', async () => {
    const readImage = vi.fn()
    const result = await buildToolResultContent([{ ...block, offloaded: true }], { readImage, supported: false })
    expect(result).toEqual([{ type: 'text', text: expect.stringContaining('пиксели изображения в этот раз не отправлялись') }])
    expect(readImage).not.toHaveBeenCalled()
  })
  it('rejects unavailable capability and mismatched attachments', async () => {
    await expect(buildToolResultContent([block], { supported: false })).rejects.toMatchObject({ code: 'AGY_IMAGE_UNAVAILABLE' })
    await expect(buildToolResultContent([block], { supported: true, readImage: async () => ({ ref, data: data.subarray(1) }) })).rejects.toMatchObject({ code: 'AGY_INVALID_IMAGE' })
  })
  it('abort terminates waiting for an attachment backend that does not settle', async () => {
    const controller = new AbortController()
    const result = buildToolResultContent([block], { supported: true, readImage: async () => new Promise(() => {}), signal: controller.signal })
    controller.abort()
    await expect(result).rejects.toMatchObject({ code: 'AGY_ABORTED' })
  })
  it('trims oldest messages within byte budget and skips reading omitted old images', async () => {
    const readImage = vi.fn(async () => ({ ref, data }))
    const onHistoryTruncated = vi.fn()
    const oldWithImage = createUserMessage({ content: [{ type: 'text', text: 'old '.repeat(600) }, block], source: { kind: 'user' } })
    const latest = createUserMessage({ content: [{ type: 'text', text: 'Продолжи выполнение последней задачи' }], source: { kind: 'user' } })
    const result = await buildPromptWithImages(undefined, [oldWithImage, latest], [], {
      readImage,
      supported: true,
      maxPromptBytes: 5_000,
      onHistoryTruncated,
    })
    expect(readImage).not.toHaveBeenCalled()
    expect(onHistoryTruncated).toHaveBeenCalledWith(expect.objectContaining({ omittedCount: 1 }))
    expect(result.at(-1)).toMatchObject({ type: 'text', text: expect.stringContaining('Продолжи выполнение последней задачи') })
  })
  it('rejects oversized delta prompts with AGY_PROMPT_TOO_LARGE', async () => {
    const huge = createUserMessage({ content: [{ type: 'text', text: 'x'.repeat(5_000) }], source: { kind: 'user' } })
    await expect(buildPromptDeltaWithImages([huge], { supported: false, maxPromptBytes: 1_000 })).rejects.toMatchObject({
      code: 'AGY_PROMPT_TOO_LARGE',
    })
  })
})
