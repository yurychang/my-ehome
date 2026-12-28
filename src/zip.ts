import { closeSync, createReadStream, fstatSync, openSync, readSync } from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import { Transform, type Readable } from 'node:stream'
import { createInflateRaw, crc32, deflateRawSync, inflateRawSync } from 'node:zlib'

export type ZipEntryInput = {
  name: string
  data: Uint8Array | string
}

export type ZipFileInput = ZipEntryInput | { name: string; path: string }

export type ZipEntryOutput = {
  name: string
  data: Buffer
}

export type ZipIndexEntry = {
  name: string
  method: number
  crc: number
  compressedSize: number
  size: number
  offset: number
}

const U32 = 0xffffffff
const U16 = 0xffff
const FIXED_DATE = 0x5421

const cleanName = (name: string) => Buffer.from(name.replace(/\\/g, '/').replace(/^\/+/, ''), 'utf8')

function u64(...values: number[]): Buffer {
  const out = Buffer.alloc(values.length * 8)
  values.forEach((v, i) => out.writeBigUInt64LE(BigInt(v), i * 8))
  return out
}

function zip64Extra(...values: number[]): Buffer {
  const head = Buffer.alloc(4)
  head.writeUInt16LE(1, 0)
  head.writeUInt16LE(values.length * 8, 2)
  return Buffer.concat([head, u64(...values)])
}

type Written = ZipIndexEntry & { nameBuf: Buffer }

/** large 為真時一律寫入 ZIP64 欄位，讓大小可在串流完成後回填。 */
function localHeader(e: Omit<Written, 'name' | 'offset'>, large: boolean): Buffer {
  const extra = large ? zip64Extra(e.size, e.compressedSize) : Buffer.alloc(0)
  const h = Buffer.alloc(30)
  h.writeUInt32LE(0x04034b50, 0)
  h.writeUInt16LE(large ? 45 : 20, 4)
  h.writeUInt16LE(0x0800, 6) // UTF-8 檔名
  h.writeUInt16LE(e.method, 8)
  h.writeUInt16LE(FIXED_DATE, 12)
  h.writeUInt32LE(e.crc, 14)
  h.writeUInt32LE(large ? U32 : e.compressedSize, 18)
  h.writeUInt32LE(large ? U32 : e.size, 22)
  h.writeUInt16LE(e.nameBuf.length, 26)
  h.writeUInt16LE(extra.length, 28)
  return Buffer.concat([h, e.nameBuf, extra])
}

function centralDirectory(entries: Written[], start: number): Buffer {
  const parts: Buffer[] = []
  for (const e of entries) {
    const large = e.size >= U32 || e.compressedSize >= U32 || e.offset >= U32
    const extra = large ? zip64Extra(e.size, e.compressedSize, e.offset) : Buffer.alloc(0)
    const h = Buffer.alloc(46)
    h.writeUInt32LE(0x02014b50, 0)
    h.writeUInt16LE(large ? 45 : 20, 4)
    h.writeUInt16LE(large ? 45 : 20, 6)
    h.writeUInt16LE(0x0800, 8)
    h.writeUInt16LE(e.method, 10)
    h.writeUInt16LE(FIXED_DATE, 14)
    h.writeUInt32LE(e.crc, 16)
    h.writeUInt32LE(large ? U32 : e.compressedSize, 20)
    h.writeUInt32LE(large ? U32 : e.size, 24)
    h.writeUInt16LE(e.nameBuf.length, 28)
    h.writeUInt16LE(extra.length, 30)
    h.writeUInt32LE(large ? U32 : e.offset, 42)
    parts.push(h, e.nameBuf, extra)
  }
  const size = parts.reduce((n, p) => n + p.length, 0)
  const count = entries.length
  if (count >= U16 || size >= U32 || start >= U32) {
    const end = Buffer.alloc(24)
    end.writeUInt32LE(0x06064b50, 0)
    end.writeBigUInt64LE(44n, 4)
    end.writeUInt16LE(45, 12)
    end.writeUInt16LE(45, 14)
    const locator = Buffer.alloc(20)
    locator.writeUInt32LE(0x07064b50, 0)
    locator.writeBigUInt64LE(BigInt(start + size), 8)
    locator.writeUInt32LE(1, 16)
    parts.push(end, u64(count, count, size, start), locator)
  }
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Math.min(count, U16), 8)
  eocd.writeUInt16LE(Math.min(count, U16), 10)
  eocd.writeUInt32LE(Math.min(size, U32), 12)
  eocd.writeUInt32LE(Math.min(start, U32), 16)
  return Buffer.concat([...parts, eocd])
}

function packEntry(item: ZipEntryInput, offset: number): { entry: Written; bytes: Buffer } {
  const raw = Buffer.from(item.data as Uint8Array)
  const deflated = deflateRawSync(raw)
  const smaller = deflated.length < raw.length
  const body = smaller ? deflated : raw
  const nameBuf = cleanName(item.name)
  const entry: Written = {
    name: nameBuf.toString('utf8'),
    nameBuf,
    method: smaller ? 8 : 0,
    crc: crc32(raw),
    compressedSize: body.length,
    size: raw.length,
    offset,
  }
  return { entry, bytes: Buffer.concat([localHeader(entry, false), body]) }
}

/** 在記憶體中建立 ZIP，只適合少量內容。含原檔的匯出請用 writeZip。 */
export function createZip(entries: ZipEntryInput[]): Buffer {
  const parts: Buffer[] = []
  const written: Written[] = []
  let offset = 0
  for (const item of entries) {
    const { entry, bytes } = packEntry(item, offset)
    written.push(entry)
    parts.push(bytes)
    offset += bytes.length
  }
  return Buffer.concat([...parts, centralDirectory(written, offset)])
}

/** 邊讀邊寫 ZIP，記憶體用量不隨原檔大小增加。完成後才換成正式檔名。 */
export async function writeZip(dest: string, entries: ZipFileInput[]): Promise<void> {
  const tmp = `${dest}.tmp`
  const out = await open(tmp, 'w')
  try {
    const written: Written[] = []
    let offset = 0
    const write = async (data: Uint8Array, at: number) => {
      let done = 0
      while (done < data.length) done += (await out.write(data, done, data.length - done, at + done)).bytesWritten
    }
    for (const item of entries) {
      if ('data' in item) {
        const { entry, bytes } = packEntry(item, offset)
        await write(bytes, offset)
        written.push(entry)
        offset += bytes.length
        continue
      }
      const nameBuf = cleanName(item.name)
      const entry: Written = {
        name: nameBuf.toString('utf8'),
        nameBuf,
        method: 0,
        crc: 0,
        compressedSize: 0,
        size: 0,
        offset,
      }
      const start = offset
      offset += localHeader(entry, true).length
      for await (const chunk of createReadStream(item.path, { highWaterMark: 1 << 20 }) as AsyncIterable<Buffer>) {
        entry.crc = crc32(chunk, entry.crc)
        entry.size += chunk.length
        await write(chunk, offset)
        offset += chunk.length
      }
      entry.compressedSize = entry.size
      await write(localHeader(entry, true), start)
      written.push(entry)
    }
    await write(centralDirectory(written, offset), offset)
    await out.sync()
    await out.close()
    await rename(tmp, dest)
  } catch (err) {
    await out.close().catch(() => {})
    await rm(tmp, { force: true })
    if ((err as NodeJS.ErrnoException).code === 'ENOSPC') throw Error('磁碟空間不足，無法完成匯出')
    throw err
  }
}

/** 只讀取中央目錄，個別內容需要時才讀取。 */
export class ZipReader {
  readonly entries: ZipIndexEntry[] = []
  private readonly size: number
  private readonly readAt: (pos: number, len: number) => Buffer
  private readonly path?: string
  private readonly fd?: number

  constructor(source: string | Uint8Array) {
    if (typeof source === 'string') {
      const fd = openSync(source, 'r')
      this.path = source
      this.fd = fd
      this.size = fstatSync(fd).size
      this.readAt = (pos, len) => {
        const buf = Buffer.alloc(len)
        let done = 0
        while (done < len) {
          const n = readSync(fd, buf, done, len - done, pos + done)
          if (!n) break
          done += n
        }
        return buf.subarray(0, done)
      }
    } else {
      const buf = Buffer.from(source.buffer, source.byteOffset, source.byteLength)
      this.size = buf.length
      this.readAt = (pos, len) => buf.subarray(pos, pos + len)
    }
    try {
      this.readIndex()
    } catch (err) {
      this.close()
      throw err
    }
  }

  /** 位置與長度都來自檔案本身，配置記憶體前先確認沒有超出範圍。 */
  private at(pos: number, len: number): Buffer {
    if (!Number.isSafeInteger(pos) || !Number.isSafeInteger(len) || pos < 0 || len < 0 || pos + len > this.size) {
      throw new Error('ZIP 結構損壞或檔案不完整')
    }
    return this.readAt(pos, len)
  }

  private readIndex() {
    const tailLen = Math.min(this.size, 65557)
    const tail = this.at(this.size - tailLen, tailLen)
    let eocd = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i
        break
      }
    }
    if (eocd < 0) throw new Error('無效的 ZIP 檔案（找不到中央目錄結尾）')
    let count = tail.readUInt16LE(eocd + 10)
    let cdSize = tail.readUInt32LE(eocd + 12)
    let cdStart = tail.readUInt32LE(eocd + 16)
    if (eocd >= 20 && tail.readUInt32LE(eocd - 20) === 0x07064b50) {
      const end = this.at(Number(tail.readBigUInt64LE(eocd - 12)), 56)
      if (end.readUInt32LE(0) !== 0x06064b50) throw new Error('ZIP 中央目錄結構損壞')
      count = Number(end.readBigUInt64LE(32))
      cdSize = Number(end.readBigUInt64LE(40))
      cdStart = Number(end.readBigUInt64LE(48))
    }
    const cd = this.at(cdStart, cdSize)
    let pos = 0
    for (let i = 0; i < count; i++) {
      if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) throw new Error('ZIP 中央目錄結構損壞')
      const nameLen = cd.readUInt16LE(pos + 28)
      const extraLen = cd.readUInt16LE(pos + 30)
      const e: ZipIndexEntry = {
        name: cd.subarray(pos + 46, pos + 46 + nameLen).toString('utf8'),
        method: cd.readUInt16LE(pos + 10),
        crc: cd.readUInt32LE(pos + 16),
        compressedSize: cd.readUInt32LE(pos + 20),
        size: cd.readUInt32LE(pos + 24),
        offset: cd.readUInt32LE(pos + 42),
      }
      const extra = cd.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen)
      for (let p = 0; p + 4 <= extra.length; p += 4 + extra.readUInt16LE(p + 2)) {
        if (extra.readUInt16LE(p) !== 1) continue
        let q = p + 4
        const next = () => {
          if (q + 8 > extra.length) throw new Error('ZIP 中央目錄結構損壞')
          q += 8
          return Number(extra.readBigUInt64LE(q - 8))
        }
        if (e.size === U32) e.size = next()
        if (e.compressedSize === U32) e.compressedSize = next()
        if (e.offset === U32) e.offset = next()
        break
      }
      pos += 46 + nameLen + extraLen + cd.readUInt16LE(pos + 32)
      if (!e.name.endsWith('/')) this.entries.push(e)
    }
  }

  private bodyStart(e: ZipIndexEntry): number {
    const h = this.at(e.offset, 30)
    if (h.readUInt32LE(0) !== 0x04034b50) throw new Error(`ZIP 項目 ${e.name} 本機標頭損壞`)
    if (e.method !== 0 && e.method !== 8) throw new Error(`不支援的 ZIP 壓縮方式: ${e.method}`)
    const start = e.offset + 30 + h.readUInt16LE(26) + h.readUInt16LE(28)
    if (start + e.compressedSize > this.size) throw new Error('ZIP 結構損壞或檔案不完整')
    return start
  }

  read(e: ZipIndexEntry): Buffer {
    const body = this.at(this.bodyStart(e), e.compressedSize)
    let data: Buffer
    try {
      data = e.method === 0 ? Buffer.from(body) : inflateRawSync(body, { maxOutputLength: Math.max(1, e.size) })
    } catch {
      throw new Error(`ZIP 項目 ${e.name} 解壓失敗`)
    }
    if (data.length !== e.size) throw new Error(`ZIP 項目 ${e.name} 解壓長度不符`)
    if (crc32(data) !== e.crc) throw new Error(`ZIP 項目 ${e.name} CRC32 校驗失敗`)
    return data
  }

  /** 邊讀邊檢查長度與 CRC32。只適用於以路徑開啟的 ZIP。 */
  stream(e: ZipIndexEntry): Readable {
    if (!this.path) throw new Error('記憶體中的 ZIP 不支援串流讀取')
    const start = this.bodyStart(e)
    let crc = 0
    let size = 0
    const check = new Transform({
      transform(chunk: Buffer, _enc, done) {
        size += chunk.length
        if (size > e.size) return done(new Error(`ZIP 項目 ${e.name} 解壓長度不符`))
        crc = crc32(chunk, crc)
        done(null, chunk)
      },
      flush(done) {
        done(size !== e.size || crc !== e.crc ? new Error(`ZIP 項目 ${e.name} CRC32 校驗失敗`) : null)
      },
    })
    if (!e.compressedSize) {
      check.end()
      return check
    }
    const src = createReadStream(this.path, { start, end: start + e.compressedSize - 1, highWaterMark: 1 << 20 })
    const fail = (err: Error) => check.destroy(err)
    src.on('error', fail)
    check.on('close', () => src.destroy())
    if (e.method === 0) return src.pipe(check)
    const inflate = createInflateRaw()
    inflate.on('error', fail)
    check.on('close', () => inflate.destroy())
    return src.pipe(inflate).pipe(check)
  }

  close() {
    if (this.fd !== undefined) closeSync(this.fd)
  }
}

/** 一次讀出全部內容，只適合少量資料。 */
export function parseZip(zipBuf: Uint8Array): ZipEntryOutput[] {
  const zip = new ZipReader(zipBuf)
  return zip.entries.map((e) => ({ name: e.name, data: zip.read(e) }))
}
