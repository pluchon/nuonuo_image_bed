const URL_SCHEME_RE = /^(?:https?:\/\/|data:image\/)/i

export interface DragDataLike {
  readonly types?: readonly string[]
  getData(format: string): string
}

// 拖放未松手阶段仅能检查 MIME 类型，放行带 URL / HTML 的浏览器拖拽
export function hasWebImageDrag(dt: Pick<DragDataLike, 'types'> | null | undefined): boolean {
  if (!dt) return false
  const types = [...(dt.types ?? [])]
  if (types.includes('Files')) return false
  return types.includes('text/uri-list') || types.includes('text/html') || types.includes('text/plain')
}

function normalizeCandidateUrl(raw: string): string | null {
  const s = raw.trim()
  if (!s || !URL_SCHEME_RE.test(s)) return null
  return s
}

// 从浏览器拖入的 dataTransfer 中提取第一张图片直链或 data:image/... URL
export function extractDroppedImageUrl(dt: Pick<DragDataLike, 'getData'> | null | undefined): string | null {
  if (!dt) return null
  const html = dt.getData('text/html') ?? ''
  if (html) {
    const imgMatch = /<img[^>]+src=["']([^"']+)["']/i.exec(html)
    const candidate = imgMatch?.[1]?.replace(/&amp;/g, '&')
    const valid = candidate ? normalizeCandidateUrl(candidate) : null
    if (valid) return valid
  }

  const uriList = dt.getData('text/uri-list') ?? ''
  if (uriList) {
    for (const line of uriList.split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue
      const valid = normalizeCandidateUrl(line)
      if (valid) return valid
    }
  }

  const plain = dt.getData('text/plain') ?? ''
  return normalizeCandidateUrl(plain)
}
