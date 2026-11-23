/**
 * Юнит-тесты чистых функций URL загрузки и разбора пути кэша.
 * Ключевая регрессия: проверенный URL 200 для windows x86_64 1.4.0 посимвольно сохраняет hyphen-форму;
 * вариант с underscore (404) недопустим.
 */
import { describe, expect, it } from 'vitest'
import {
  CACHE_SUBPATH,
  DEFAULT_ACP_SERVER_VERSION,
  assertDownloadUrl,
  mapNodePlatform,
  resolveCacheDir,
  resolveDownloadUrl,
  defaultAgentArgs,
  versionCachePaths,
} from '../src/runtime/binary.js'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

describe('resolveDownloadUrl', () => {
  it('windows x86_64 1.4.0 даёт проверенный рабочий hyphen URL (посимвольно)', () => {
    expect(resolveDownloadUrl('windows', 'x86_64', '1.4.0')).toBe(
      'https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-1.4.0-windows-x86_64.zip',
    )
  })

  it('Константа версии по умолчанию — 1.5.2', () => {
    expect(DEFAULT_ACP_SERVER_VERSION).toBe('1.5.2')
    expect(resolveDownloadUrl('windows', 'x86_64')).toContain('agy-acp-server-1.5.2-windows-x86_64.zip')
  })

  it('darwin/linux склеиваются по именам релизов официального registry (без утверждения о проверке старых версий на реальных машинах)', () => {
    expect(resolveDownloadUrl('darwin', 'aarch64', '1.4.0')).toBe(
      'https://dl.google.com/agy-extensions/releases/macos/agy-acp-server-1.4.0-darwin-arm64.zip',
    )
    expect(resolveDownloadUrl('linux', 'x86_64', '1.4.0')).toBe(
      'https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-1.4.0-linux-x86_64.zip',
    )
  })

  it('Официальные параметры запуска Linux сохраняют пустой uid, в других системах этого параметра нет', () => {
    expect(defaultAgentArgs('linux')).toEqual(['--uid='])
    expect(defaultAgentArgs('darwin')).toEqual([])
    expect(defaultAgentArgs('win32')).toEqual([])
  })

  it('Номер версии не может внедрить путь или параметр запроса', () => {
    for (const version of ['../outside', '1.4.0/../../elsewhere', '1.4.0?secret=x']) {
      expect(() => versionCachePaths('/cache', version)).toThrow(/Недопустимый формат номера версии/)
      expect(() => resolveDownloadUrl('windows', 'x86_64', version)).toThrow(/Недопустимый формат номера версии/)
    }
  })

  it('Ни один артефакт не должен содержать вариант с underscore (на практике даёт 404)', () => {
    for (const platform of ['windows', 'darwin', 'linux'] as const) {
      for (const arch of ['x86_64', 'aarch64'] as const) {
        expect(resolveDownloadUrl(platform, arch)).not.toMatch(/_(x86_64|aarch64)/)
      }
    }
  })
})

describe('assertDownloadUrl', () => {
  it('Отказ для http и доменов вне белого списка', () => {
    expect(() => assertDownloadUrl('http://dl.google.com/agy-extensions/releases/windows/a.zip')).toThrow()
    expect(() => assertDownloadUrl('https://evil.example.com/a.zip')).toThrow()
    expect(() => assertDownloadUrl('ftp://dl.google.com/a.zip')).toThrow()
    expect(() => assertDownloadUrl('not a url')).toThrow()
  })

  it('Принимается https + dl.google.com', () => {
    expect(assertDownloadUrl('https://dl.google.com/agy-extensions/releases/windows/a.zip').hostname).toBe('dl.google.com')
  })
})

describe('mapNodePlatform', () => {
  it('Отображение известных комбинаций', () => {
    expect(mapNodePlatform('win32', 'x64')).toEqual({ platform: 'windows', arch: 'x86_64' })
    expect(mapNodePlatform('darwin', 'arm64')).toEqual({ platform: 'darwin', arch: 'aarch64' })
    expect(mapNodePlatform('linux', 'x64')).toEqual({ platform: 'linux', arch: 'x86_64' })
  })

  it('Неизвестная комбинация выбрасывает AGY_PLATFORM_UNSUPPORTED (без угадывания URL)', () => {
    expect(() => mapNodePlatform('freebsd', 'x64')).toThrow(/AGY_PLATFORM_UNSUPPORTED|Неизвестная комбинация платформы/)
  })
})

describe('resolveCacheDir', () => {
  it('При наличии DSH_HOME используется $DSH_HOME/cache/antigravity-acp', () => {
    const dir = resolveCacheDir({ DSH_HOME: '/data/dsh-home' }, () => '/home/user')
    expect(dir).toBe(join('/data/dsh-home', ...CACHE_SUBPATH))
  })

  it('Без DSH_HOME используется homedir/.dsh', () => {
    const dir = resolveCacheDir({}, () => '/home/user')
    expect(dir).toBe(join('/home/user', '.dsh', ...CACHE_SUBPATH))
  })

  it('При ошибке homedir используется системный временный каталог', () => {
    const dir = resolveCacheDir({}, () => {
      throw new Error('no home')
    })
    expect(dir.startsWith(tmpdir())).toBe(true)
    expect(dir).toContain('dsh-antigravity-cache')
  })
})
