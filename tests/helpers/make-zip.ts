/**
 * Минимальный тестовый писатель zip (метод store, оригинальная реализация).
 * Используется только для создания настоящих zip-контейнеров в тестах (нормальная и вредоносная раскладки по потребности)
 * и не входит в рантайм-код src/.
 */
import { writeFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of data) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

interface ZipInput {
  name: string
  data: Buffer
}

/** Строит Buffer zip-контейнера методом store. */
export function zip(inputs: readonly ZipInput[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const input of inputs) {
    const nameBytes = Buffer.from(input.name, 'utf8')
    const crc = crc32(input.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0) // сигнатура локального заголовка файла
    local.writeUInt16LE(20, 4) // требуемая версия
    local.writeUInt16LE(0x0800, 6) // флаги: имена в UTF-8
    local.writeUInt16LE(0, 8) // метод: store
    local.writeUInt16LE(0, 10) // время изменения
    local.writeUInt16LE(0x2100, 12) // дата изменения (любая допустимая)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(input.data.length, 18) // размер после сжатия
    local.writeUInt32LE(input.data.length, 22) // размер после распаковки
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28) // длина extra-поля
    localParts.push(local, nameBytes, input.data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0) // сигнатура центрального каталога
    central.writeUInt16LE(20, 4) // версия создателя
    central.writeUInt16LE(20, 6) // требуемая версия
    central.writeUInt16LE(0x0800, 8) // флаги
    central.writeUInt16LE(0, 10) // метод: store
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x2100, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(input.data.length, 20)
    central.writeUInt32LE(input.data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt16LE(0, 30) // extra-поле
    central.writeUInt16LE(0, 32) // комментарий
    central.writeUInt16LE(0, 34) // начало диска
    central.writeUInt16LE(0, 36) // внутренние атрибуты
    central.writeUInt32LE(0, 38) // внешние атрибуты
    central.writeUInt32LE(offset, 42) // смещение локального заголовка
    centralParts.push(central, nameBytes)

    offset += 30 + nameBytes.length + input.data.length
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4) // диск
  eocd.writeUInt16LE(0, 6) // диск центрального каталога
  eocd.writeUInt16LE(inputs.length, 8) // число записей на этом диске
  eocd.writeUInt16LE(inputs.length, 10) // всего записей
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16) // смещение центрального каталога
  eocd.writeUInt16LE(0, 20) // длина комментария

  const buffer = Buffer.concat([...localParts, ...centralParts, eocd])
  return buffer
}

/** Строит zip, записывает его в файл на диске и возвращает путь. */
export async function zipToFile(inputs: readonly ZipInput[], path: string): Promise<string> {
  const buffer = zip(inputs)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, buffer)
  return path
}
