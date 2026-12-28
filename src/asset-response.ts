import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { detectMime } from './mime.ts'

/** 解析單一位元組範圍。無法滿足時回傳 null，未指定或格式不支援時視為整份。 */
export function parseRange(header: string | null | undefined, size: number): [number, number] | null | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() || '')
  if (!m || (!m[1] && !m[2])) return undefined
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  return start > end || start >= size ? null : [start, end]
}

/** 以串流回應原檔並支援範圍讀取，影音可直接跳轉而不必讀入整份檔案。 */
export async function assetResponse(path: string, range?: string | null): Promise<Response> {
  const fd = await open(path, 'r').catch(() => null)
  if (!fd) return new Response(null, { status: 404 })
  let size: number
  let mime: string
  try {
    size = (await fd.stat()).size
    const head = Buffer.alloc(12)
    const { bytesRead } = await fd.read(head, 0, 12, 0)
    mime = detectMime(head.subarray(0, bytesRead))
  } finally {
    await fd.close()
  }
  const headers: Record<string, string> = {
    'content-type': mime,
    'x-content-type-options': 'nosniff',
    'accept-ranges': 'bytes',
  }
  const part = parseRange(range, size)
  if (part === null) {
    return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${size}` } })
  }
  const [start, end] = part || [0, size - 1]
  headers['content-length'] = String(end - start + 1)
  if (part) headers['content-range'] = `bytes ${start}-${end}/${size}`
  const body = size ? (Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream) : null
  return new Response(body, { status: part ? 206 : 200, headers })
}
