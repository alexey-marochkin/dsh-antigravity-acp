import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { buildClientSource } from '../scripts/client-bundle.mjs'

const source = buildClientSource()
const RU = /[\u0400-\u04ff]/

/** Извлекает непустые русские литералы в одинарных кавычках вне комментариев — это переводимые тексты интерфейса. */
function literals(text: string): string[] {
  const found = new Set<string>()
  for (const line of text.split('\n')) {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue
    for (const match of line.replace(/\/\*.*?\*\//g, '').matchAll(/'((?:[^'\\]|\\.)*)'/g)) {
      if (RU.test(match[1]!)) found.add(match[1]!)
    }
  }
  return [...found]
}

/** Выполняет только ядро i18n с заданным языковым окружением и возвращает t и словарь. */
function kernel(navigator?: { language: string }) {
  const start = source.indexOf('const EN_UI')
  const end = source.indexOf('function t(')
  const tail = source.indexOf('\n}\n', end) + 3
  return runInNewContext(`${source.slice(start, tail)}\n({ t, EN_MESSAGES })`, { navigator }) as {
    t: (source: unknown, params?: Record<string, unknown>) => unknown
    EN_MESSAGES: Record<string, string>
  }
}

describe('client i18n', () => {
  const { EN_MESSAGES } = kernel()
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort()

  it('для каждого русского текста интерфейса есть английский перевод (кроме console-логов)', () => {
    const missing = literals(source.slice(source.indexOf('/* @include')))
      .filter((text) => !(text in EN_MESSAGES) && !text.startsWith('[dsh-bundle'))
    expect(missing).toEqual([])
  })

  it('плейсхолдеры в переводе совпадают с оригиналом', () => {
    for (const [key, value] of Object.entries(EN_MESSAGES)) expect(placeholders(value), key).toEqual(placeholders(key))
  })

  it('русская локаль и отсутствие языка отдают оригинал, английская — перевод с подстановкой', () => {
    expect(kernel().t('Сохранить')).toBe('Сохранить')
    expect(kernel({ language: 'ru-RU' }).t('Сохранить')).toBe('Сохранить')
    const en = kernel({ language: 'en-US' })
    expect(en.t('Сохранить')).toBe('Save')
    expect(en.t('{count} шт.', { count: 3 })).toBe('3 items')
    expect(en.t('Словарь не содержит этот текст')).toBe('Словарь не содержит этот текст')
  })
})
