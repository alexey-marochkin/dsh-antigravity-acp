import { describe, expect, it } from 'vitest'
import { applyModelSettings, modelSettingFor, modelVisible, normalizeModelSettings, resolveModelTarget } from '../src/adapter/model-settings.js'

describe('Пользовательские настройки каталога моделей', () => {
  it('Некорректная конфигурация нормализуется: пустые ключи, не-объекты и необъявленные уровни отбрасываются', () => {
    const settings = normalizeModelSettings({
      '': { enabled: false },
      'gemini-3-pro': 'nope',
      'claude-opus-5-5': { effort: 'max', name: '  ', target: '  ', enabled: 'yes' },
      'gemini-4-argon': { effort: 'high', name: ' Argon ', target: ' gemini-4-argon-preview ' },
    })
    expect([...settings.keys()]).toEqual(['claude-opus-5-5', 'gemini-4-argon'])
    expect(settings.get('claude-opus-5-5')).toEqual({ enabled: true })
    expect(settings.get('gemini-4-argon')).toEqual({ enabled: true, effort: 'high', name: 'Argon', target: 'gemini-4-argon-preview' })
  })

  it('Конфигурация-не-объект целиком сводится к пустым настройкам, чтобы одна испорченная запись не сломала каталог', () => {
    for (const value of [undefined, null, 'x', 3, [] as unknown]) {
      expect(normalizeModelSettings(value).size).toBe(0)
    }
  })

  it('Ненастроенные модели включены по умолчанию; отключённые не попадают в селектор, но настройки читаются', () => {
    const settings = normalizeModelSettings({ hidden: { enabled: false, name: 'Скрыть' } })
    expect(modelVisible(settings, 'unknown-model')).toBe(true)
    expect(modelVisible(settings, 'hidden')).toBe(false)
    expect(modelSettingFor(settings, 'hidden')).toMatchObject({ enabled: false, name: 'Скрыть' })
  })

  it('Список применяет переопределения отображаемых имён и пропускает отключённые, не добавляя записей', () => {
    const settings = normalizeModelSettings({ 'gemini-3-pro': { name: 'Переименовать' }, 'gemini-3-flash': { enabled: false } })
    const rows = applyModelSettings(settings, [
      { id: 'gemini-3-pro', name: 'Gemini 3 Pro', description: 'Качество в приоритете' },
      { id: 'gemini-3-flash', name: 'Gemini 3 Flash' },
    ])
    expect(rows).toEqual([{ id: 'gemini-3-pro', name: 'Переименовать', description: 'Качество в приоритете' }])
  })

  it('Сопоставление приоритетнее маршрутизации по уровню, затем идут уровень по умолчанию и официальный', () => {
    const settings = normalizeModelSettings({ mapped: { target: 'official-x', effort: 'high' }, preferring: { effort: 'low' } })
    const route = (tier: string | undefined) => `auto:${tier ?? 'none'}`
    expect(resolveModelTarget({ settings, model: 'mapped', effort: 'low', route })).toBe('official-x')
    expect(resolveModelTarget({ settings, model: 'preferring', route })).toBe('auto:low')
    // Явный выбор приоритетнее уровня по умолчанию.
    expect(resolveModelTarget({ settings, model: 'preferring', effort: 'high', route })).toBe('auto:high')
    expect(resolveModelTarget({ settings, model: 'plain', route })).toBe('auto:none')
  })
})
