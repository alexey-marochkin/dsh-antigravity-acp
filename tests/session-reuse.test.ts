import { describe, expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, RequestMessage } from '@deepseek-ai/dsh-llm'
import { incrementalMessages, outputHash, outputMatches, prefixHash, prefixMatches } from '../src/adapter/session-reuse.js'

function user(text: string): RequestMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}
function context(text: string, form: string, kind = 'context'): RequestMessage {
  return { ...user(text), source: { kind, form } } as unknown as RequestMessage
}
function answer(text: string): RequestMessage {
  return createAssistantMessage({ content: [{ type: 'text', text }], source: { provider: 'test', model: 'test' } })
}
const blocks: ContentBlock[] = [{ type: 'text', text: 'A1' }]

describe('Согласованность истории сессии с фактически выданным выводом', () => {
  it('Выданный ответ можно пропустить; изменённый, отсутствующий или лишний ответ пропускать нельзя', () => {
    expect(outputMatches([answer('A1'), user('Q2')], outputHash(blocks))).toBe(true)
    expect(outputMatches([answer('EDITED'), user('Q2')], outputHash(blocks))).toBe(false)
    expect(outputMatches([user('Q2')], outputHash(blocks))).toBe(false)
    expect(outputMatches([answer('A1'), user('Внешний вопрос'), answer('Внешний ответ'), user('Q3')], outputHash(blocks))).toBe(false)
    expect(outputMatches([answer('A1')], undefined)).toBe(false)
  })
  it('Пустой ответ допустим только для истории без новых assistant', () => {
    expect(outputMatches([user('Повтор')], outputHash([]))).toBe(true)
    expect(outputMatches([answer('Неизвестный вывод'), user('Повтор')], outputHash([]))).toBe(false)
  })
  it('Отклоняются некорректный счётчик и перезаписанный префикс', () => {
    const history = [user('Q1')]
    expect(prefixMatches(history, 1, prefixHash(history))).toBe(true)
    for (const count of [-1, 0.5, Infinity, 2]) expect(prefixMatches(history, count, prefixHash(history))).toBe(false)
    expect(prefixMatches([user('Перезапись')], 1, prefixHash(history))).toBe(false)
  })
})

describe('Контекст дедуплицируется по содержимому, а не отбрасывается по категории', () => {
  for (const form of ['snapshot', 'catalog', 'instructions', 'recall']) {
    it(`${form} отправляется при первом появлении и при изменении, одинаковое содержимое не переотправляется`, () => {
      const initial = context('Версия A', form)
      const messages = [initial, answer('A1'), context('Версия A', form), context('Версия B', form), user('Q2')]
      expect(incrementalMessages(messages, 1)).toEqual([messages[3], messages[4]])
      expect(incrementalMessages([user('Q1'), initial, user('Q2')], 1)).toContainEqual(initial)
    })
  }
  it('Откат снимка A→B→A требует повторной отправки A', () => {
    const a = context('A', 'snapshot'), b = context('B', 'snapshot')
    const q = user('Q')
    expect(incrementalMessages([a, b, a, q], 2)).toEqual([a, q])
  })
  it('Если старая версия инструкции снова становится текущей, она не должна оставаться навсегда дедуплицированной', () => {
    const a = context('Правило A', 'instructions'), b = context('Правило B', 'instructions')
    const q = user('Q')
    expect(incrementalMessages([a, b, a, q], 2)).toEqual([a, q])
  })
  it('Разные producer, notice, relay, неизвестные категории и повторные реальные запросы пользователя сохраняются', () => {
    const old = context('Состояние', 'snapshot', 'one')
    const fresh = [context('Состояние', 'snapshot', 'two'), context('Уведомление', 'notice'), context('Уведомление', 'notice'), context('Сообщение', 'relay'), context('Неизвестно', 'future-form'), user('Тот же вопрос'), user('Тот же вопрос')]
    expect(incrementalMessages([old, ...fresh], 1)).toEqual(fresh)
  })
  it('Новые внедрения сохраняются, последнее сообщение пользователя переносится в конец', () => {
    const request = user('Текущий вопрос'), notice = context('Изменение цели', 'notice')
    expect(incrementalMessages([user('Q1'), request, notice], 1)).toEqual([notice, request])
  })
})
