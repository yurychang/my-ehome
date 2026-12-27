import { deflateRawSync, inflateRawSync } from 'node:zlib'

export type ZipEntryInput = {
  name: string
  data: Uint8Array | string
}

export type ZipEntryOutput = {
  name: string
  data: Buffer
}

const CRC_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  CRC_TABLE[i] = c >>> 0
}

function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Creates a standard PKWARE ZIP archive using Deflate (method 8) with UTF-8 filenames.
 */
export function createZip(entries: ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const item of entries) {
    const cleanName = item.name.replace(/\\/g, '/').replace(/^\/+/, '')
    const nameBuf = Buffer.from(cleanName, 'utf8')
    const rawBuf = typeof item.data === 'string' ? Buffer.from(item.data, 'utf8') : Buffer.from(item.data)
    const crc = crc32(rawBuf)
    const compressed = deflateRawSync(rawBuf)
    const useDeflate = compressed.length < rawBuf.length
    const body = useDeflate ? compressed : rawBuf
    const method = useDeflate ? 8 : 0

    // Local file header (30 bytes + name)
    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4) // version needed: 2.0
    lfh.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt16LE(0, 10) // mod time
    lfh.writeUInt16LE(0x5421, 12) // mod date
    lfh.writeUInt32LE(crc, 14)
    lfh.writeUInt32LE(body.length, 18)
    lfh.writeUInt32LE(rawBuf.length, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    lfh.writeUInt16LE(0, 28) // extra len

    localParts.push(lfh, nameBuf, body)

    // Central directory header (46 bytes + name)
    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE(20, 4) // version made by
    cdh.writeUInt16LE(20, 6) // version needed
    cdh.writeUInt16LE(0x0800, 8) // UTF-8 flag
    cdh.writeUInt16LE(method, 10)
    cdh.writeUInt16LE(0, 12)
    cdh.writeUInt16LE(0x5421, 14)
    cdh.writeUInt32LE(crc, 16)
    cdh.writeUInt32LE(body.length, 20)
    cdh.writeUInt32LE(rawBuf.length, 24)
    cdh.writeUInt16LE(nameBuf.length, 28)
    cdh.writeUInt16LE(0, 30) // extra len
    cdh.writeUInt16LE(0, 32) // comment len
    cdh.writeUInt16LE(0, 34) // disk start
    cdh.writeUInt16LE(0, 36) // internal attrs
    cdh.writeUInt32LE(0, 38) // external attrs
    cdh.writeUInt32LE(offset, 42) // local header offset

    centralParts.push(cdh, nameBuf)
    offset += lfh.length + nameBuf.length + body.length
  }

  const centralDir = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4) // disk number
  eocd.writeUInt16LE(0, 6) // start disk
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralDir.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20) // comment len

  return Buffer.concat([...localParts, centralDir, eocd])
}

/**
 * Parses a standard ZIP archive (Stored method 0 and Deflate method 8) with CRC32 verification.
 */
export function parseZip(zipBuf: Uint8Array): ZipEntryOutput[] {
  const buf = Buffer.from(zipBuf)
  // Locate End of Central Directory (EOCD) scanning backwards
  let eocdPos = -1
  const minPos = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i
      break
    }
  }
  if (eocdPos < 0) throw new Error('無效的 ZIP 檔案（找不到中央目錄結尾）')

  const totalEntries = buf.readUInt16LE(eocdPos + 10)
  const cdOffset = buf.readUInt32LE(eocdPos + 16)
  const entries: ZipEntryOutput[] = []
  let pos = cdOffset

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('ZIP 中央目錄結構損壞')
    }
    const method = buf.readUInt16LE(pos + 10)
    const expectedCrc = buf.readUInt32LE(pos + 16)
    const compSize = buf.readUInt32LE(pos + 20)
    const uncompSize = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    pos += 46 + nameLen + extraLen + commentLen

    // Read local header
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`ZIP 項目 ${name} 本機標頭損壞`)
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26)
    const lExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    const slice = buf.subarray(dataStart, dataStart + compSize)

    let data: Buffer
    if (method === 0) {
      data = Buffer.from(slice)
    } else if (method === 8) {
      data = inflateRawSync(slice)
    } else {
      throw new Error(`不支援的 ZIP 壓縮方式: ${method}`)
    }

    if (data.length !== uncompSize) {
      throw new Error(`ZIP 項目 ${name} 解壓長度不符`)
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP 項目 ${name} CRC32 校驗失敗`)
    }
    if (!name.endsWith('/')) {
      entries.push({ name, data })
    }
  }
  return entries
}
