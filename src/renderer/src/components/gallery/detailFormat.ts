import type { ExifInfoVO, ImageDetailVO, ImageLocationVO } from '@shared/api'

// 详情面板顶部的状态提示
export interface NoticeVM {
  kind: 'missing' | 'broken' | 'offline'
  title: string
}

// 拍摄信息一块的显示内容
export interface ExifVM {
  taken: string
  camera: string
  lens: string
  params: Array<{ k: string; v: string }>
}

// 拍摄时间：YYYY-MM-DD HH:mm:ss（本机时区）
export function formatTaken(iso: string | null): string {
  if (!iso) {
    return ''
  }
  const d = new Date(iso)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

// 快门：小于 1 秒写成 1/N 秒
function formatShutter(s: number): string {
  return s >= 1 ? `${Number(s.toFixed(1))}s` : `1/${Math.round(1 / s)}s`
}

// 机身：型号里已经带了厂商名就不重复
function cameraOf(e: ExifInfoVO): string {
  const make = e.make ?? ''
  const model = e.model ?? ''
  if (model && make && model.toLowerCase().startsWith(make.toLowerCase().split(' ')[0])) {
    return model
  }
  return [make, model].filter(Boolean).join(' ')
}

export function buildNotice(detail: ImageDetailVO | null, loc: ImageLocationVO | undefined): NoticeVM | null {
  if (!detail || !loc) {
    return null
  }
  if (loc.offline) {
    return { kind: 'offline', title: '源文件已丢失' }
  }
  if (loc.missing) {
    return { kind: 'missing', title: '源文件已丢失' }
  }
  if (detail.thumb === 'FAILED') {
    return { kind: 'broken', title: '无法预览' }
  }
  return null
}

export function buildExif(detail: ImageDetailVO | null): ExifVM | null {
  const e = detail?.exif
  if (!e) {
    return null
  }
  return {
    taken: formatTaken(detail?.takenAt ?? null),
    camera: cameraOf(e),
    lens: e.lens ?? '',
    params: [
      { k: '焦距', v: e.focalLength ? `${Number(e.focalLength.toFixed(1))}mm` : '—' },
      { k: '光圈', v: e.fNumber ? `f/${Number(e.fNumber.toFixed(1))}` : '—' },
      { k: '快门', v: e.exposureTime ? formatShutter(e.exposureTime) : '—' },
      { k: 'ISO', v: e.iso ? String(e.iso) : '—' }
    ]
  }
}
