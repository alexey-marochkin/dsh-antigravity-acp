/**
 * Определение корня установки исполняемого файла (оригинальные регрессионные тесты).
 *
 * Это ядро исправления «тихого зависания Gemini» 2026-10-16: корень установки должен находиться вне
 * DSH home с меткой обязательной целостности Low, иначе Windows снизит официальный процесс до LOW по метке образа файла,
 * и он не сможет писать в `~/.gemini/antigravity-acp` средней целостности.
 */
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { resolveCacheDir, resolveInstallRoot, CACHE_SUBPATH, INSTALL_DIR_NAME, INSTALL_ROOT_ENV } from '../src/runtime/binary.js'

const homedir = () => 'C:\\Users\\tester'

describe('resolveInstallRoot', () => {
  it('В windows по умолчанию берётся %LOCALAPPDATA%, и путь не находится внутри DSH home', () => {
    const env = { LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local' }
    const root = resolveInstallRoot(env, 'win32', homedir)
    expect(root).toBe(`C:\\Users\\tester\\AppData\\Local\\${INSTALL_DIR_NAME}`)
    // Ключевая проверка: корень установки и корень кэша DSH должны быть в разных деревьях.
    expect(root.startsWith(resolveCacheDir({ DSH_HOME: 'C:\\Users\\tester\\.dsh' }, homedir))).toBe(false)
    expect(root.includes('\\.dsh')).toBe(false)
  })

  it('В windows без LOCALAPPDATA используется AppData\\Local внутри USERPROFILE', () => {
    const root = resolveInstallRoot({ USERPROFILE: 'C:\\Users\\tester' }, 'win32', homedir)
    expect(root).toBe(`C:\\Users\\tester\\AppData\\Local\\${INSTALL_DIR_NAME}`)
  })

  it('Переменная окружения имеет высший приоритет переопределения', () => {
    const env = { [INSTALL_ROOT_ENV]: 'D:\\agy\\home', LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local' }
    expect(resolveInstallRoot(env, 'win32', homedir)).toBe('D:\\agy\\home')
  })

  it('В posix берётся XDG_CACHE_HOME, затем ~/.cache', () => {
    // Склейка идёт через join хоста (так же делает плагин в рантайме), поэтому проверка тоже собирается с разделителем хоста.
    expect(resolveInstallRoot({ XDG_CACHE_HOME: '/home/tester/.cache' }, 'linux', () => '/home/tester')).toBe(
      join('/home/tester/.cache', INSTALL_DIR_NAME),
    )
    expect(resolveInstallRoot({}, 'darwin', () => '/Users/tester')).toBe(join('/Users/tester/.cache', INSTALL_DIR_NAME))
  })

  it('Кэш данных остаётся в DSH home (выносить нужно только исполняемый файл)', () => {
    expect(resolveCacheDir({ DSH_HOME: 'C:\\Users\\tester\\.dsh' }, homedir).replaceAll('/', '\\')).toBe(
      ['C:\\Users\\tester\\.dsh', ...CACHE_SUBPATH].join('\\'),
    )
  })
})
