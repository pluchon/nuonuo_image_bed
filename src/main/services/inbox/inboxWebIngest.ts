import { net } from 'electron'
import { basename, extname } from 'node:path'
import type { ScanFormat } from '@shared/settings'
import { BizError } from '../../common/bizError'
import { INBOX_POLICY } from '../../config/runtimePolicy'
import { formatOfFile } from '../scan/formats'

export const PROTECTED_SITE_MSG = '受站点保护，右键复制图片粘贴即可'
const TOO_LARGE_MSG = '图片体积过大，请先保存后再拖入'

export type WebFetchFn = (url: string, init: RequestInit) => Promise<Response>

export interface WebImagePayload {
  buffer: Buffer
  format: ScanFormat
  fileName: string
  sourceUrl: string | null
}

const MIME_TO_FORMAT: Record<string, { format: ScanFormat; ext: string }> = {
  'image/png': { format: 'PNG', ext: '.png' },
  'image/jpeg': { format: 'JPG', ext: '.jpg' },
  'image/jpg': { format: 'JPG', ext: '.jpg' },
  'image/webp': { format: 'WEBP', ext: '.webp' },
  'image/gif': { format: 'GIF', ext: '.gif' },
  'image/bmp': { format: 'BMP', ext: '.bmp' },
  'image/x-ms-bmp': { format: 'BMP', ext: '.bmp' },
  'image/avif': { format: 'AVIF', ext: '.avif' }
}

const FORMAT_TO_EXT: Record<ScanFormat, string> = {
  JPG: '.jpg',
  PNG: '.png',
  GIF: '.gif',
  WEBP: '.webp',
  BMP: '.bmp',
  AVIF: '.avif',
  HEIC: '.heic',
  RAW: '.raw'
}

export function detectFormatFromBuffer(buf: Buffer): ScanFormat | null {
  if (buf.length < 12) return null
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'PNG'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'JPG'
  if (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a') return 'GIF'
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'WEBP'
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'BMP'
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii')
    if (brand === 'avif' || brand === 'avis') return 'AVIF'
  }
  return null
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

function fallbackWebFilename(format: ScanFormat, now = new Date()): string {
  const date = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`
  const time = `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
  return `web_${date}_${time}${FORMAT_TO_EXT[format]}`
}

function safeWebFilename(rawUrl: string, format: ScanFormat): string {
  try {
    const u = new URL(rawUrl)
    const rawBase = decodeURIComponent(basename(u.pathname || ''))
    const stem = rawBase.replace(extname(rawBase), '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 48)
    if (stem) {
      return `${stem}${FORMAT_TO_EXT[format]}`
    }
  } catch {
    // 退回时间戳文件名
  }
  return fallbackWebFilename(format)
}

export function parseDataImageUrl(rawUrl: string, maxBytes = INBOX_POLICY.webMaxBytes): WebImagePayload | null {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(rawUrl.trim())
  if (!match) return null
  const mime = match[1].toLowerCase()
  const mapped = MIME_TO_FORMAT[mime]
  if (!mapped) return null
  const base64Body = match[2].replace(/[\r\n]/g, '')
  // 先粗估解码字节数，避免超大 base64 分配过多内存
  const approxBytes = Math.floor((base64Body.length * 3) / 4)
  if (approxBytes > maxBytes) {
    throw new BizError('BAD_REQUEST', TOO_LARGE_MSG)
  }
  const buffer = Buffer.from(base64Body, 'base64')
  if (buffer.length === 0 || buffer.length > maxBytes) {
    throw new BizError('BAD_REQUEST', buffer.length > maxBytes ? TOO_LARGE_MSG : PROTECTED_SITE_MSG)
  }
  const format = detectFormatFromBuffer(buffer) ?? mapped.format
  return {
    buffer,
    format,
    fileName: fallbackWebFilename(format),
    sourceUrl: null
  }
}

async function readResponseWithLimit(res: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = Number(res.headers.get('content-length') ?? 0)
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new BizError('BAD_REQUEST', TOO_LARGE_MSG)
  }
  if (!res.body) {
    const ab = await res.arrayBuffer()
    if (ab.byteLength > maxBytes) throw new BizError('BAD_REQUEST', TOO_LARGE_MSG)
    return Buffer.from(ab)
  }
  const reader = res.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new BizError('BAD_REQUEST', TOO_LARGE_MSG)
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      }
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

export async function fetchWebImage(rawUrl: unknown, fetchFn?: WebFetchFn): Promise<WebImagePayload> {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new BizError('BAD_REQUEST', '图片链接无效')
  }
  const trimmed = rawUrl.trim()
  if (trimmed.startsWith('data:')) {
    const parsed = parseDataImageUrl(trimmed, INBOX_POLICY.webMaxBytes)
    if (!parsed) throw new BizError('BAD_REQUEST', '不支持这种内嵌图片格式')
    return parsed
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(trimmed)
  } catch {
    throw new BizError('BAD_REQUEST', '图片链接格式不对')
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new BizError('BAD_REQUEST', '只支持拖入 http/https 网络图片')
  }

  const doFetch: WebFetchFn = fetchFn ?? ((u, init) => net.fetch(u, init))
  let res: Response
  try {
    res = await doFetch(parsedUrl.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(INBOX_POLICY.webFetchTimeoutMs)
    })
  } catch {
    throw new BizError('DEPENDENCY_FAILED', PROTECTED_SITE_MSG)
  }

  if (!res.ok) {
    throw new BizError('DEPENDENCY_FAILED', PROTECTED_SITE_MSG)
  }

  const buffer = await readResponseWithLimit(res, INBOX_POLICY.webMaxBytes)
  const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  const byMagic = detectFormatFromBuffer(buffer)
  const byHeader = MIME_TO_FORMAT[contentType]?.format ?? null
  const byExt = formatOfFile(parsedUrl.pathname)
  const format = byMagic ?? byHeader ?? (contentType.startsWith('image/') ? byExt : null)
  if (!format) {
    throw new BizError('DEPENDENCY_FAILED', PROTECTED_SITE_MSG)
  }

  return {
    buffer,
    format,
    fileName: safeWebFilename(parsedUrl.toString(), format),
    sourceUrl: parsedUrl.toString()
  }
}
