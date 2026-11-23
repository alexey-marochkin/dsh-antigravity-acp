/**
 * Диагностика только для чтения метки обязательной целостности Windows (оригинальные регрессионные тесты).
 *
 * Образцы взяты из реального вывода `icacls` от 2026-10-16 (китайская система, но это поле не локализуется).
 */
import { describe, expect, it } from 'vitest'
import {
  describeLowIntegrity,
  isLowIntegrityTarget,
  parseLowIntegrityLabel,
  LOW_INTEGRITY_MARKER,
} from '../src/runtime/integrity.js'

/** Реальный образец: бинарник в ~/.dsh унаследовал метку Low. */
const LOW_SAMPLE = [
  'C:\\Users\\Fractal\\.dsh\\cache\\antigravity-acp\\1.4.0\\extract-1.4.0\\agy_acp_server.exe FRACTAL-WS\\Fractal:(I)(F)',
  '',
  '                                                                Mandatory Label\\Low Mandatory Level:(I)(NW)',
  '',
  'Успешно обработан 1 файл; сбой при обработке 0 файлов',
].join('\n')

/** Реальный образец: тот же бинарник в %LOCALAPPDATA% без метки (эквивалент средней целостности). */
const MEDIUM_SAMPLE = [
  'C:\\Users\\Fractal\\AppData\\Local\\dsh-antigravity-host\\1.4.0\\agy_acp_server.exe FRACTAL-WS\\Fractal:(F)',
  '',
  'Успешно обработан 1 файл; сбой при обработке 0 файлов',
].join('\n')

/** Реальный образец: сам каталог с меткой Low (наследование шаблона `(OI)(CI)`). */
const LOW_DIR_SAMPLE = 'C:\\Users\\Fractal\\.dsh Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)'

describe('parseLowIntegrityLabel', () => {
  it('Распознаётся метка Low (для файлов и каталогов)', () => {
    expect(parseLowIntegrityLabel(LOW_SAMPLE)).toBe(true)
    expect(parseLowIntegrityLabel(LOW_DIR_SAMPLE)).toBe(true)
  })

  it('Без метки целостность средняя, ложных срабатываний нет', () => {
    expect(parseLowIntegrityLabel(MEDIUM_SAMPLE)).toBe(false)
    expect(parseLowIntegrityLabel('Medium Mandatory Level')).toBe(false)
    expect(parseLowIntegrityLabel('')).toBe(false)
  })

  it('Константы меток совпадают с фактическим выводом (без учёта регистра)', () => {
    expect(LOW_INTEGRITY_MARKER).toBe('Mandatory Label\\Low Mandatory Level')
    expect(parseLowIntegrityLabel(LOW_INTEGRITY_MARKER.toLowerCase())).toBe(true)
  })
})

describe('isLowIntegrityTarget', () => {
  it('Проверка только в windows; на других платформах пропускается без вызова runner', async () => {
    let called = 0
    const run = async () => {
      called += 1
      return LOW_SAMPLE
    }
    expect(await isLowIntegrityTarget('x', run, 'linux')).toBe(false)
    expect(called).toBe(0)
  })

  it('Ошибка runner или undefined означает fail-open (сбой проверки не блокирует запуск)', async () => {
    expect(await isLowIntegrityTarget('x', async () => undefined, 'win32')).toBe(false)
    expect(
      await isLowIntegrityTarget(
        'x',
        async () => {
          throw new Error('icacls недоступен')
        },
        'win32',
      ),
    ).toBe(false)
  })

  it('В windows при метке Low возвращается true', async () => {
    expect(await isLowIntegrityTarget('x', async () => LOW_SAMPLE, 'win32')).toBe(true)
    expect(await isLowIntegrityTarget('x', async () => MEDIUM_SAMPLE, 'win32')).toBe(false)
  })
})

describe('describeLowIntegrity', () => {
  it('Указываются путь, механизм и выполнимое исправление, а также два способа переопределения', () => {
    const text = describeLowIntegrity('C:\\x\\agy_acp_server.exe')
    expect(text).toContain('C:\\x\\agy_acp_server.exe')
    expect(text).toContain('AGY_ACP_HOME')
    expect(text).toContain('binaryPath')
    expect(text).toContain('низкой целостностью')
  })
})
