/**
 * Тесты безопасности загрузки: отказ от перенаправлений, статусы не 2xx, проверка записей zip, выбор исполняемого файла,
 * очистка временных файлов при сбое. Везде внедрённый fake fetch / настоящий временный каталог, без сети.
 */
import { describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AgyBinaryError,
  AGY_BINARY_ERROR,
  MAX_EXTRACT_BYTES,
  MAX_EXTRACT_ENTRY_BYTES,
  downloadBinary,
  downloadBinaryToFile,
  ensureAgentBinary,
  ensureExecutable,
  extractZipSafely,
  pickExecutablePath,
  validateZipEntryPath,
} from '../src/runtime/binary.js'
import type { FetchLike } from '../src/runtime/binary.js'
import { zip, zipToFile } from './helpers/make-zip.js'

function fakeFetch(status: number, body: Uint8Array | string = new Uint8Array([1, 2, 3])): FetchLike {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => (typeof body === 'string' ? new TextEncoder().encode(body).buffer : body.slice().buffer),
  })
}

describe('downloadBinary', () => {
  it('Перенаправление 3xx отклоняется без перехода (AGY_DOWNLOAD_REDIRECT_REFUSED)', async () => {
    const fetchImpl = fakeFetch(302, '')
    await expect(
      downloadBinary('https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-1.4.0-windows-x86_64.zip', {
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: AGY_BINARY_ERROR.REDIRECT_REFUSED })
  })

  it('Статус не 2xx и не 3xx даёт AGY_DOWNLOAD_BAD_STATUS', async () => {
    await expect(
      downloadBinary('https://dl.google.com/agy-extensions/releases/windows/agy-acp-server-1.4.0-windows-x86_64.zip', {
        fetchImpl: fakeFetch(404),
      }),
    ).rejects.toMatchObject({ code: AGY_BINARY_ERROR.BAD_STATUS })
  })

  it('При 200 возвращаются байты', async () => {
    const bytes = await downloadBinary('https://dl.google.com/agy-extensions/releases/windows/a.zip', {
      fetchImpl: fakeFetch(200, new Uint8Array([9, 9, 9])),
    })
    expect(Array.from(bytes)).toEqual([9, 9, 9])
  })

  it('URL вне белого списка отклоняется ещё до загрузки', async () => {
    await expect(downloadBinary('https://evil.example.com/a.zip', { fetchImpl: fakeFetch(200) })).rejects.toMatchObject({
      code: AGY_BINARY_ERROR.BLOCKED_URL,
    })
  })

  it('downloadBinaryToFile поддерживает потоковую загрузку сразу в файл', async () => {
    const tmp = join(tmpdir(), `test-dl-${Date.now()}.bin`)
    try {
      const data = new Uint8Array([1, 2, 3, 4, 5])
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(data)
          controller.close()
        },
      })
      await downloadBinaryToFile('https://dl.google.com/test.zip', tmp, {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          body: stream,
          arrayBuffer: async () => data.buffer,
        }),
      })
      const saved = await readFile(tmp)
      expect(Array.from(saved)).toEqual([1, 2, 3, 4, 5])
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined)
    }
  })

  it('downloadBinaryToFile без stream body пишет из arrayBuffer', async () => {
    const tmp = join(tmpdir(), `test-dl-fb-${Date.now()}.bin`)
    try {
      const data = new Uint8Array([6, 7, 8])
      await downloadBinaryToFile('https://dl.google.com/test.zip', tmp, {
        fetchImpl: fakeFetch(200, data),
      })
      const saved = await readFile(tmp)
      expect(Array.from(saved)).toEqual([6, 7, 8])
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined)
    }
  })
})

describe('validateZipEntryPath', () => {
  it.each([
    ['ok/file.exe', 'ok/file.exe'],
    ['agy-acp-server-1.4.0-windows-x86_64/agy-acp-server.exe', 'agy-acp-server-1.4.0-windows-x86_64/agy-acp-server.exe'],
    // Запись каталога: завершающий слеш — признак «это каталог», а не обход/абсолютный путь, и пропускать её нужно
    // (официальный zip часто содержит записи вроде `bin/`, `bin/lib/`, и старая реализация браковала весь архив).
    ['bin/', 'bin/'],
    ['bin/lib/', 'bin/lib/'],
    ['agy-acp-server-1.4.0-windows-x86_64/bin/', 'agy-acp-server-1.4.0-windows-x86_64/bin/'],
  ])('Принимается безопасный относительный путь %s', (input, expected) => {
    expect(validateZipEntryPath(input)).toBe(expected)
  })

  it.each([
    ['Абсолютный путь', '/etc/passwd'],
    ['Буква диска Windows (обратная косая)', 'C:\\Windows\\evil.exe'],
    ['Буква диска Windows (прямая косая)', 'C:/Windows/evil.exe'],
    ['Разделитель-обратная косая', 'dir\\evil.exe'],
    ['Сегмент обхода ..', '../evil.exe'],
    ['Вложенный сегмент обхода ..', 'ok/../../evil.exe'],
    ['Сегмент текущего каталога', './evil.exe'],
    ['Пустой путь', ''],
    // В записи каталога допускается только один пустой сегмент в конце; обход, абсолютный путь и повторные слеши по-прежнему отклоняются.
    ['Запись каталога с обходом ..', '../evil/'],
    ['Абсолютный путь в записи каталога', '/etc/'],
    ['Буква диска в записи каталога', 'C:/evil/'],
    ['Обратная косая в записи каталога', 'dir\\evil\\'],
    ['Текущий сегмент в записи каталога', './bin/'],
    ['Повторная косая в записи каталога', 'bin//'],
    ['Запись каталога: содержимое после одного завершающего слеша', 'bin/../'],
  ])('Отклонена небезопасная запись: %s', (_label, input) => {
    expect(() => validateZipEntryPath(input as string)).toThrowError(AgyBinaryError)
    try {
      validateZipEntryPath(input as string)
    } catch (error) {
      expect((error as AgyBinaryError).code).toBe(AGY_BINARY_ERROR.UNSAFE_ENTRY)
    }
  })
})

describe('pickExecutablePath', () => {
  const windowsEntries = ['agy-acp-server-1.4.0-windows-x86_64/', 'agy-acp-server-1.4.0-windows-x86_64/agy-acp-server.exe', 'docs/readme.txt']

  it('windows: выбирается единственный .exe', () => {
    expect(pickExecutablePath(windowsEntries, 'windows')).toBe('agy-acp-server-1.4.0-windows-x86_64/agy-acp-server.exe')
  })

  it('posix: выбирается agy-acp-server без расширения', () => {
    const entries = ['agy-acp-server-1.4.0-linux-x86_64/agy-acp-server', 'notes.txt']
    expect(pickExecutablePath(entries, 'posix')).toBe('agy-acp-server-1.4.0-linux-x86_64/agy-acp-server')
  })

  it('Если исполняемый файл не найден, выбрасывается AGY_ARCHIVE_LAYOUT', () => {
    expect(() => pickExecutablePath(['docs/readme.txt'], 'windows')).toThrowError(
      expect.objectContaining({ code: AGY_BINARY_ERROR.ARCHIVE_LAYOUT }),
    )
  })

  it('При нескольких кандидатах детерминированно берётся наименьшая глубина', () => {
    const entries = ['a/b/agy_acp_server.exe', 'agy_acp_server.exe', 'aaa-helper.exe']
    expect(pickExecutablePath(entries, 'windows')).toBe('agy_acp_server.exe')
  })

  it('Распознаётся официальная точка входа POSIX .par, соседний helper не выбирается', () => {
    expect(pickExecutablePath(['localharness_external', 'agy_acp_server.par'], 'posix')).toBe('agy_acp_server.par')
  })
})

describe('extractZipSafely', () => {
  it('zip с записями обхода отклоняется, файлы за пределами каталога не пишутся', async () => {
    const dest = await mkdtemp(join(tmpdir(), 'agy-extract-'))
    try {
      const malicious = await zipToFile(
        [
          { name: 'ok.txt', data: Buffer.from('fine') },
          { name: '../escape.txt', data: Buffer.from('bad') },
        ],
        join(dest, 'malicious.zip'),
      )
      await expect(extractZipSafely(malicious, dest)).rejects.toMatchObject({ code: AGY_BINARY_ERROR.UNSAFE_ENTRY })
      // ok.txt может быть записан до сбоя, но файлов за пределами каталога быть не должно.
      const dir = await readdir(dest)
      expect(dir).not.toContain('escape.txt')
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })

  it('Обычный zip распаковывается целиком и возвращает относительные записи', async () => {
    const dest = await mkdtemp(join(tmpdir(), 'agy-extract-'))
    try {
      const safe = await zipToFile(
        [
          { name: 'agy-acp-server-1.4.0-windows-x86_64/agy-acp-server.exe', data: Buffer.from('MZ fake exe') },
          { name: 'agy-acp-server-1.4.0-windows-x86_64/README.txt', data: Buffer.from('hi') },
        ],
        join(dest, 'safe.zip'),
      )
      const extracted = await extractZipSafely(safe, dest)
      expect(extracted).toContain('agy-acp-server-1.4.0-windows-x86_64/agy-acp-server.exe')
      expect(extracted).toContain('agy-acp-server-1.4.0-windows-x86_64/README.txt')
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })

  it('zip с записями каталогов (bin/, bin/lib/) распаковывается и реально создаёт каталоги', async () => {
    const dest = await mkdtemp(join(tmpdir(), 'agy-extract-'))
    try {
      const archive = await zipToFile(
        [
          { name: 'bin/', data: Buffer.alloc(0) },
          { name: 'bin/lib/', data: Buffer.alloc(0) },
          { name: 'bin/agy-acp-server.exe', data: Buffer.from('MZ fake exe') },
        ],
        join(dest, 'dirs.zip'),
      )
      const extracted = await extractZipSafely(archive, dest)
      // Запись каталога только создаёт каталог (возвращаемое значение сохраняет прежнюю семантику: перечисляются только файловые записи).
      expect(extracted).toEqual(['bin/agy-acp-server.exe'])
      const entries = await readdir(join(dest, 'bin'))
      expect(entries.sort()).toEqual(['agy-acp-server.exe', 'lib'])
      expect(pickExecutablePath(extracted, 'windows')).toBe('bin/agy-acp-server.exe')
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })

  it('Обход в виде записи каталога (../evil/) по-прежнему отклоняется, каталог за пределами не создаётся', async () => {
    const dest = await mkdtemp(join(tmpdir(), 'agy-extract-'))
    const escapeName = 'agy-zip-escape-dir'
    try {
      const malicious = await zipToFile(
        [
          { name: 'ok/', data: Buffer.alloc(0) },
          { name: `../${escapeName}/`, data: Buffer.alloc(0) },
        ],
        join(dest, 'evil-dir.zip'),
      )
      await expect(extractZipSafely(malicious, dest)).rejects.toMatchObject({ code: AGY_BINARY_ERROR.UNSAFE_ENTRY })
      expect(await readdir(dest)).not.toContain(escapeName)
      expect(await readdir(join(dest, '..'))).not.toContain(escapeName)
    } finally {
      await rm(dest, { recursive: true, force: true })
      await rm(join(dest, '..', escapeName), { recursive: true, force: true })
    }
  })

  it('При превышении лимита записей архив отклоняется целиком, а ARCHIVE_TOO_LARGE выдаётся ещё до записи на диск', async () => {
    const dest = await mkdtemp(join(tmpdir(), 'agy-extract-'))
    try {
      // Внедряется маленький предел, чтобы проверить сам защитный механизм, не полагаясь на совпадение "реальный предел чуть больше официального пакета".
      const inputs = Array.from({ length: 4 }, (_, index) => ({ name: `f${index}.bin`, data: Buffer.alloc(0) }))
      const archive = await zipToFile(inputs, join(dest, 'many.zip'))
      await expect(extractZipSafely(archive, dest, { maxEntries: 3 }))
        .rejects.toMatchObject({ code: AGY_BINARY_ERROR.ARCHIVE_TOO_LARGE })
      // Ровно равный пределу размер всё ещё допускается.
      expect(await extractZipSafely(archive, dest, { maxEntries: 4 })).toHaveLength(4)
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })

  it('Отказ при превышении лимита одной записи или общего объёма; обычный архив в пределах лимита распаковывается', async () => {
    const dest = await mkdtemp(join(tmpdir(), 'agy-extract-'))
    try {
      const archive = await zipToFile(
        [
          { name: 'a.bin', data: Buffer.alloc(2_048, 7) },
          { name: 'b.bin', data: Buffer.alloc(2_048, 8) },
        ],
        join(dest, 'sized.zip'),
      )
      // Превышение лимита одной записи (отказ уже на первой записи, последующие не пишутся).
      await expect(extractZipSafely(archive, dest, { maxEntryBytes: 1_024 }))
        .rejects.toMatchObject({ code: AGY_BINARY_ERROR.ARCHIVE_TOO_LARGE })
      // Каждая запись допустима, но суммарно предел превышен.
      await expect(extractZipSafely(archive, dest, { maxEntryBytes: 4_096, maxTotalBytes: 3_000 }))
        .rejects.toMatchObject({ code: AGY_BINARY_ERROR.ARCHIVE_TOO_LARGE })
      // С достаточным пределом всё распаковывается, доказывая, что сбой был из-за предела, а не иной проблемы разбора.
      expect(await extractZipSafely(archive, dest, { maxEntryBytes: 4_096, maxTotalBytes: 8_192 }))
        .toEqual(['a.bin', 'b.bin'])
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })

  it('При завышенном размере распаковки в центральном каталоге следует отказ, записи сверх фактических данных не пишутся', async () => {
    const dest = await mkdtemp(join(tmpdir(), 'agy-extract-'))
    try {
      // Реальная запись 4KB, но в обоих заголовках uncompressedSize занижен до 1:
      // Предварительная проверка пропускает как "1 байт", и дальше отказать должен защитный механизм проверки/фактических байтов.
      const archive = await zipToFile([{ name: 'liar.bin', data: Buffer.alloc(4_096, 3) }], join(dest, 'liar.zip'))
      const raw = await readFile(archive)
      raw.writeUInt32LE(1, 22) // uncompressedSize локального заголовка файла
      const central = raw.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
      expect(central).toBeGreaterThan(0)
      raw.writeUInt32LE(1, central + 24) // uncompressedSize центрального каталога
      await writeFile(archive, raw)

      // Неважно, остановит ли это validateEntrySizes из yauzl или наш байтовый защитный механизм,
      // результат должен быть сбоем — ни в коем случае не успехом.
      await expect(extractZipSafely(archive, dest)).rejects.toBeInstanceOf(AgyBinaryError)
      expect(await readdir(dest)).not.toContain('liar.bin')
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })
})

describe('Константы защиты распаковки покрывают измеренный объём официального пакета', () => {
  it('Пределы одной записи и общего объёма строго выше самого большого официального пакета, измеренного 2026-11-22 (регрессия #13)', () => {
    // Измеренная максимальная запись: agy_acp_server.par для linux arm64 1.4.1 = 933 416 796 байт (около 890 MiB).
    // Старая константа 512 MiB отклоняла все версии Linux ещё до записи на диск, и подключение ACP сразу падало.
    expect(MAX_EXTRACT_ENTRY_BYTES).toBeGreaterThan(933_416_796)
    // Измеренный максимальный объём распаковки: две записи linux x86_64 1.4.1 = 1 062 014 265 байт (около 1,01 GiB).
    // Если поднять только порог одной записи при старой константе 1 GiB, сразу сработает второй защитный предел общего объёма.
    expect(MAX_EXTRACT_BYTES).toBeGreaterThan(1_062_014_265)
  })
})

describe('Очистка временных файлов ensureAgentBinary', () => {
  it('В posix бит выполнения ставится и на основную программу, и на localharness_external в том же каталоге (issue #3)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-exec-'))
    try {
      const main = join(dir, 'agy_acp_server.par')
      await writeFile(main, 'main')
      await writeFile(join(dir, 'localharness_external'), 'helper')
      const calls: Array<[string, number]> = []
      await ensureExecutable(main, 'posix', async (path, mode) => { calls.push([path, mode]) })
      expect(calls).toEqual([[main, 0o755], [join(dir, 'localharness_external'), 0o755]])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('Если вспомогательной программы нет или это не обычный файл, обрабатывается только основная; в windows права не меняются', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-exec-'))
    try {
      const main = join(dir, 'agy_acp_server.par')
      await writeFile(main, 'main')
      const calls: string[] = []
      const record = async (path: string): Promise<void> => { calls.push(path) }
      await ensureExecutable(main, 'posix', record)
      expect(calls).toEqual([main])
      calls.length = 0
      await mkdir(join(dir, 'localharness_external'))
      await ensureExecutable(main, 'posix', record)
      expect(calls).toEqual([main])
      calls.length = 0
      await ensureExecutable(main, 'windows', record)
      expect(calls).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('В posix после загрузки по цепочке обе точки входа реально имеют бит выполнения; при попадании в старый кэш он дополняется', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'agy-exec-cache-'))
    try {
      const archive = zip([
        { name: 'agy_acp_server.par', data: Buffer.from('main') },
        { name: 'localharness_external', data: Buffer.from('helper') },
      ])
      const options = { cacheDir, version: '1.4.0', env: {}, fetchImpl: fakeFetch(200, Uint8Array.from(archive)) }
      const first = await ensureAgentBinary(options)
      const helper = join(first.executablePath, '..', 'localharness_external')
      expect((await stat(first.executablePath)).mode & 0o111).toBe(0o111)
      expect((await stat(helper)).mode & 0o111).toBe(0o111)
      // Старая версия ставила бит выполнения только основной программе: имитируется оставленный helper с правами 0644, и путь попадания в кэш должен его исправить.
      const { chmod } = await import('node:fs/promises')
      await chmod(helper, 0o644)
      const second = await ensureAgentBinary({ ...options, autoDownload: false })
      expect(second.source).toBe('cache')
      expect((await stat(helper)).mode & 0o111).toBe(0o111)
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  it('При параллельной загрузке одной версии двумя хостами используется уже зафиксированный артефакт, файлы другого экземпляра не удаляются', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'agy-concurrent-install-'))
    const executableName = process.platform === 'win32' ? 'agy_acp_server.exe' : 'agy_acp_server.par'
    const archive = zip([{ name: executableName, data: Buffer.from('official fixture') }])
    let arrived = 0
    let release!: () => void
    const bothDownloading = new Promise<void>((resolve) => { release = resolve })
    const fetchImpl: FetchLike = async () => {
      arrived += 1
      if (arrived === 2) release()
      await bothDownloading
      return { ok: true, status: 200, arrayBuffer: async () => Uint8Array.from(archive).buffer }
    }
    try {
      const options = { cacheDir, version: '1.4.0', env: {}, fetchImpl }
      const [first, second] = await Promise.all([ensureAgentBinary(options), ensureAgentBinary(options)])
      expect(first.executablePath).toBe(second.executablePath)
      expect(await readFile(first.executablePath, 'utf8')).toBe('official fixture')
      expect([first.source, second.source].sort()).toEqual(['cache', 'download'])
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  it('После сбоя загрузки в каталоге версии не остаётся временных остатков', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'agy-cache-'))
    try {
      await expect(
        ensureAgentBinary({
          autoDownload: true,
          version: '1.4.0',
          cacheDir,
          fetchImpl: fakeFetch(302),
        }),
      ).rejects.toMatchObject({ code: AGY_BINARY_ERROR.REDIRECT_REFUSED })
      // Каталог версии может остаться, но временный каталог staging должен быть вычищен.
      const versionDir = join(cacheDir, '1.4.0')
      const leftovers = (await readdir(versionDir)).filter((name) => name.startsWith('.staging-'))
      expect(leftovers).toEqual([])
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  it('При autoDownload=false и без кэша выдаётся AGY_BINARY_MISSING', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'agy-cache-'))
    try {
      await expect(ensureAgentBinary({ autoDownload: false, version: '1.4.0', cacheDir })).rejects.toMatchObject({
        code: AGY_BINARY_ERROR.BINARY_MISSING,
      })
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  it('Официальный zip с записями каталогов загружается по всей цепочке, распаковывается и даёт исполняемый файл', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'agy-cache-'))
    try {
      const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux'
      const executableName = process.platform === 'win32' ? 'agy-acp-server.exe' : 'agy-acp-server'
      const archiveRoot = `agy-acp-server-1.4.0-${platform}-x86_64`
      const archive = zip([
        { name: `${archiveRoot}/`, data: Buffer.alloc(0) },
        { name: `${archiveRoot}/bin/`, data: Buffer.alloc(0) },
        { name: `${archiveRoot}/bin/${executableName}`, data: Buffer.from('fake executable') },
        { name: `${archiveRoot}/README.txt`, data: Buffer.from('hi') },
      ])
      const resolution = await ensureAgentBinary({
        autoDownload: true,
        version: '1.4.0',
        cacheDir,
        fetchImpl: fakeFetch(200, Uint8Array.from(archive)),
      })
      expect(resolution.source).toBe('download')
      expect(resolution.executablePath.replaceAll('\\', '/')).toContain(
        `1.4.0/extract-1.4.0/${archiveRoot}/bin/${executableName}`,
      )
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })
})
