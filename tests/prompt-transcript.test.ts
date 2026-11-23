/**
 * Сборка prompt: описание повтора истории + акцент текущего запроса.
 *
 * Контекст регрессии (2026-10-22, session-d7aa3ea4): новый ход пользователя по-прежнему воспроизводил всю историю DSH
 * (включая массу трасс инструментов прошлого раунда) в один prompt ACP, а после сообщения пользователя шли
 * внедрённые блоки time-context / runtime-context / hindsight. Без объявления границ официальный agent
 * продолжал незавершённые задачи из истории, что выглядело как «последующие слова пользователя не дошли».
 */
import { describe, expect, it } from 'vitest'
import { createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  assertPromptWithinBudget,
  buildPromptContent,
  CURRENT_REQUEST_ANCHOR_OPEN,
  currentRequestBlock,
  HISTORY_OPEN,
  HISTORY_TRUNCATED_OPEN,
  latestUserRequest,
  parsePromptTranscript,
  promptContentUtf8Bytes,
  TOOL_POLICY_TEXT,
} from '../src/adapter/prompt-transcript.js'

function user(text: string): RequestMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** Внедрённый DSH блок после сообщения пользователя: role по-прежнему user, но source.kind не user. */
function injected(text: string, kind: string): RequestMessage {
  return { role: 'user', content: [{ type: 'text', text }], source: { kind } } as unknown as RequestMessage
}

function textOf(blocks: readonly ContentBlock[]): string[] {
  return blocks.flatMap((block) => (block.type === 'text' ? [block.text] : []))
}

describe('Акцент текущего запроса', () => {
  it('Берётся последнее реальное сообщение пользователя, а не добавленный после него блок времени/рантайма', () => {
    const messages = [
      user('Поменяй тот Google на AI Studio'),
      injected('Время, снятое при подготовке 8-го раунда, 1-го шага: …', 'time-context'),
      injected('Current runtime context. This snapshot supersedes…', 'runtime-context'),
    ]
    expect(latestUserRequest(messages)?.content).toEqual([{ type: 'text', text: 'Поменяй тот Google на AI Studio' }])

    const current = textOf(buildPromptContent(undefined, messages)).at(-1)
    expect(current?.startsWith('<dsh-current-request>')).toBe(true)
    expect(current).toContain('Поменяй тот Google на AI Studio')
    expect(current).not.toContain('Подготовка 8-го раунда')
    expect(current).not.toContain('Current runtime context')
  })

  it('Блок текущего запроса идёт последним, блок описания истории — перед всеми конвертами сообщений', () => {
    const blocks = buildPromptContent(undefined, [user('Первый вопрос'), injected('Снимок', 'time-context')])
    const texts = textOf(blocks)
    const historyIndex = texts.findIndex((text) => text.startsWith(HISTORY_OPEN))
    const currentIndex = texts.findIndex((text) => text.startsWith('<dsh-current-request>'))
    const firstEnvelope = texts.findIndex((text) => text.startsWith('<dsh-message role="'))
    expect(historyIndex).toBeGreaterThanOrEqual(0)
    expect(historyIndex).toBeLessThan(firstEnvelope)
    expect(currentIndex).toBe(texts.length - 1)
  })

  it('Оба блока описания не участвуют в обратном разборе сообщений, текущий запрос не учитывается в entries дважды', () => {
    const messages: RequestMessage[] = [
      user('Первый вопрос'),
      createToolResultMessage({ callId: ToolCallId('call-a'), content: [{ type: 'text', text: 'Результат' }], isError: false }),
      injected('Снимок времени 2-го раунда', 'time-context'),
    ]
    const blocks = buildPromptContent('Системный промпт', messages)
    const parsed = parsePromptTranscript(blocks)
    expect(parsed.system).toBe('Системный промпт')
    expect(parsed.entries.map((entry) => entry.role)).toEqual(['user', 'tool', 'user'])
    expect(parsed.entries[0]?.content).toEqual([{ type: 'text', text: 'Первый вопрос' }])
  })

  it('Внедрённый блок не принимается за описание истории или блок политики', () => {
    const blocks = buildPromptContent(undefined, [user('Вопрос'), injected('Снимок времени', 'time-context')])
    const texts = textOf(blocks)
    expect(texts.some((text) => text.includes(TOOL_POLICY_TEXT))).toBe(true)
    expect(texts.filter((text) => text.startsWith(HISTORY_OPEN))).toHaveLength(1)
    expect(texts.filter((text) => text.startsWith('<dsh-current-request>'))).toHaveLength(1)
  })
})

describe('Случаи, когда запрос пользователя не извлечь', () => {
  it('При одних только результатах инструментов нет ни блока текущего запроса, ни описания истории', () => {
    const messages: RequestMessage[] = [
      createToolResultMessage({ callId: ToolCallId('call-a'), content: [{ type: 'text', text: 'Результат' }], isError: false }),
    ]
    expect(currentRequestBlock(messages)).toBeUndefined()
    const texts = textOf(buildPromptContent(undefined, messages))
    expect(texts.some((text) => text.startsWith(HISTORY_OPEN))).toBe(true)
    expect(texts.some((text) => text.startsWith('<dsh-current-request>'))).toBe(false)
  })

  it('При пустых сообщениях не создаются ни описание истории, ни блок текущего запроса', () => {
    const texts = textOf(buildPromptContent(undefined, []))
    expect(texts.some((text) => text.startsWith(HISTORY_OPEN))).toBe(false)
    expect(texts.some((text) => text.startsWith('<dsh-current-request>'))).toBe(false)
  })

  it('Разовый ввод пользователя (без source) обрабатывается как текущий запрос', () => {
    const oneShot = { role: 'user', content: [{ type: 'text', text: 'Разовый ввод' }] } as unknown as RequestMessage
    expect(latestUserRequest([oneShot])).toBe(oneShot)
    expect(textOf(buildPromptContent(undefined, [oneShot])).at(-1)).toContain('Разовый ввод')
  })

  it('Запрос изображения указывает положение вложения в акцентном блоке и не переотправляет байты', () => {
    const imageMessage = createUserMessage({
      content: [{ type: 'image', attachment: { attachmentId: 'sha256:x', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } as unknown as ImageAttachmentRef }],
      source: { kind: 'user' },
    })
    const current = currentRequestBlock([imageMessage])
    expect(current?.type).toBe('text')
    expect(current?.type === 'text' ? current.text : '').toContain('приложено изображение')
  })
})

describe('Бюджет байтов prompt и якоря начала и конца', () => {
  it('Якорь начала идёт перед описанием истории и не учитывается в обратном разборе дважды', () => {
    const blocks = buildPromptContent(undefined, [user('Первый вопрос'), user('Последняя инструкция')])
    const texts = textOf(blocks)
    const anchorIndex = texts.findIndex((text) => text.startsWith(CURRENT_REQUEST_ANCHOR_OPEN))
    const historyIndex = texts.findIndex((text) => text.startsWith(HISTORY_OPEN))
    expect(anchorIndex).toBeGreaterThanOrEqual(0)
    expect(anchorIndex).toBeLessThan(historyIndex)
    expect(texts[anchorIndex]).toContain('Последняя инструкция')
    expect(parsePromptTranscript(blocks).entries).toHaveLength(2)
  })

  it('Если история превышает бюджет байтов одного prompt, она обрезается с самых старых сообщений, а последние сообщения и якорь запроса сохраняются полностью', () => {
    const oldTask = user(`UNIQUE_OLD_TASK_MARKER:${'x'.repeat(2_000)}`)
    const middle = user(`Промежуточный шаг: ${'y'.repeat(2_000)}`)
    const latest = user('Продолжай помогать мне тестировать нормированную статистику')
    const blocks = buildPromptContent('Системный промпт', [oldTask, middle, latest], [], 5_000)
    const texts = textOf(blocks)
    expect(promptContentUtf8Bytes(blocks)).toBeLessThanOrEqual(5_000)
    expect(texts.some((text) => text.startsWith(HISTORY_TRUNCATED_OPEN))).toBe(true)
    expect(texts.some((text) => text.includes('UNIQUE_OLD_TASK_MARKER'))).toBe(false)
    expect(texts.some((text) => text.includes('Продолжай помогать мне тестировать нормированную статистику'))).toBe(true)
    expect(texts.at(-1)).toContain('Продолжай помогать мне тестировать нормированную статистику')
    expect(texts.some((text) => text.startsWith(CURRENT_REQUEST_ANCHOR_OPEN))).toBe(true)
  })

  it('Если фиксированные издержки или одно сообщение превышают бюджет, явно выдаётся AGY_PROMPT_TOO_LARGE', () => {
    const huge = buildPromptContent(undefined, [user('a'.repeat(5_000))], [])
    expect(() => assertPromptWithinBudget(huge, 1_000)).toThrowError(expect.objectContaining({ code: 'AGY_PROMPT_TOO_LARGE' }))
  })
})
