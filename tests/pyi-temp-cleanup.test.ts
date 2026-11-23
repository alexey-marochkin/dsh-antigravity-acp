/**
 * Очистка каталогов распаковки onefile (оригинальные регрессионные тесты).
 *
 * Официальный server — PyInstaller onefile: при каждом запуске распаковывает около 330MB в TMPDIR и при нормальном выходе удаляет сам,
 * а при принудительном убийстве — нет (на практике после повторной отладки накапливались десятки GB). Здесь удаляются только «достаточно старые» каталоги,
 * чтобы не удалить тот, который использует параллельный экземпляр.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanupStalePyiTempDirs,
  cleanupStaleStagingDirs,
  PYI_TEMP_MAX_AGE_MS,
  PYI_TEMP_PREFIX,
  STAGING_MAX_AGE_MS,
  STAGING_DIR_PREFIX,
} from '../src/runtime/binary.js'

const dirs: string[] = []

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true })
})

async function makeTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agy-pyi-'))
  dirs.push(root)
  return root
}

/** Создаёт каталог распаковки с файлом и задаёт mtime нужного возраста. */
async function makeMeiDir(root: string, name: string, ageMs: number, nowMs: number): Promise<string> {
  const dir = join(root, name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'python310.dll'), 'x')
  const stamp = new Date(nowMs - ageMs)
  await utimes(dir, stamp, stamp)
  return dir
}

describe('cleanupStalePyiTempDirs', () => {
  it('Старые каталоги _MEI* без записи о владении процессом сохраняются независимо от возраста', async () => {
    const now = Date.parse('2026-10-16T12:00:00.000Z')
    const root = await makeTempRoot()
    const stale = await makeMeiDir(root, `${PYI_TEMP_PREFIX}00000aaaa`, PYI_TEMP_MAX_AGE_MS + 60_000, now)
    const fresh = await makeMeiDir(root, `${PYI_TEMP_PREFIX}00000bbbb`, 1_000, now)
    const unrelated = await makeMeiDir(root, 'not-ours', PYI_TEMP_MAX_AGE_MS * 10, now)

    expect(await cleanupStalePyiTempDirs(root, { now: () => now })).toBe(0)
    expect(existsSync(stale)).toBe(true)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(unrelated)).toBe(true)
  })

  it('Если каталога нет, возвращается 0 без ошибки', async () => {
    expect(await cleanupStalePyiTempDirs(join(tmpdir(), 'agy-pyi-missing-xyz'))).toBe(0)
  })

  it('Порог можно переопределить — для крайней настройки «ничто не считается старым»', async () => {
    const now = Date.parse('2026-10-16T12:00:00.000Z')
    const root = await makeTempRoot()
    const dir = await makeMeiDir(root, `${PYI_TEMP_PREFIX}00000cccc`, PYI_TEMP_MAX_AGE_MS * 2, now)
    expect(await cleanupStalePyiTempDirs(root, { maxAgeMs: Number.MAX_SAFE_INTEGER, now: () => now })).toBe(0)
    expect(existsSync(dir)).toBe(true)
  })
})

describe('cleanupStaleStagingDirs', () => {
  it('Удаляются старые каталоги .staging-* (и непосредственные, и внутри каталогов версий), свежие сохраняются', async () => {
    const now = Date.parse('2026-10-16T12:00:00.000Z')
    const root = await makeTempRoot()
    // устаревший staging в корневом каталоге
    const directStale = await makeMeiDir(root, `${STAGING_DIR_PREFIX}111`, STAGING_MAX_AGE_MS + 10_000, now)
    // свежий staging в корневом каталоге
    const directFresh = await makeMeiDir(root, `${STAGING_DIR_PREFIX}222`, 1_000, now)
    // устаревший staging в каталоге версии 1.4.0
    const versionSubdir = join(root, '1.4.0')
    const nestedStale = await makeMeiDir(versionSubdir, `${STAGING_DIR_PREFIX}333`, STAGING_MAX_AGE_MS + 20_000, now)
    const nestedFresh = await makeMeiDir(versionSubdir, `${STAGING_DIR_PREFIX}444`, 2_000, now)

    for (const path of [directStale, directFresh, nestedStale, nestedFresh]) {
      await writeFile(join(path, 'dsh-owner.json'), JSON.stringify({ version: 1, pid: 12345, id: 'test', startedAt: '2026-01-01', state: 'active' }))
      // Запись маркера обновляет mtime; после этого возраст фикстуры восстанавливается.
      const age = path === directStale || path === nestedStale ? STAGING_MAX_AGE_MS + 60_000 : 1_000
      await utimes(path, new Date(now - age), new Date(now - age))
    }
    const removed = await cleanupStaleStagingDirs(root, { now: () => now, isProcessAlive: () => false })
    expect(removed).toBe(2)
    expect(existsSync(directStale)).toBe(false)
    expect(existsSync(directFresh)).toBe(true)
    expect(existsSync(nestedStale)).toBe(false)
    expect(existsSync(nestedFresh)).toBe(true)
  })

  it('Даже очень старые staging сохраняются, если они активны, состояние неизвестно или нет метки владения', async () => {
    const root = await makeTempRoot()
    const now = Date.now()
    const path = await makeMeiDir(root, `${STAGING_DIR_PREFIX}live`, STAGING_MAX_AGE_MS * 2, now)
    expect(await cleanupStaleStagingDirs(root, { now: () => now, isProcessAlive: () => false })).toBe(0)
    await writeFile(join(path, 'dsh-owner.json'), JSON.stringify({ version: 1, pid: 12345, id: 'test', startedAt: '2026-01-01' }))
    await utimes(path, new Date(now - STAGING_MAX_AGE_MS * 2), new Date(now - STAGING_MAX_AGE_MS * 2))
    expect(await cleanupStaleStagingDirs(root, { now: () => now, isProcessAlive: () => true })).toBe(0)
    expect(await cleanupStaleStagingDirs(root, { now: () => now, isProcessAlive: () => undefined })).toBe(0)
    expect(existsSync(path)).toBe(true)
  })

  it('Несуществующий каталог даёт 0', async () => {
    expect(await cleanupStaleStagingDirs(join(tmpdir(), 'staging-missing-xyz'))).toBe(0)
  })
})
