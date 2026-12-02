import { readFile, stat } from 'node:fs/promises'
import { parentPort } from 'node:worker_threads'
import sharp from 'sharp'
import type { ScanFormat } from '@shared/settings'
import { analyzeImage, hashBuffer, hashFile, READ_ONCE_LIMIT } from '../services/scan/imageProbe'
import type { MediaWorkerRequest, MediaWorkerResponse } from '../services/scan/mediaWorkerPool'

// 遵循核显笔记本并发约束：worker 内 sharp 固定单线程且关闭文件缓存，防止 Windows 文件句柄占用
sharp.concurrency(1)
sharp.cache(false)

async function handleRequest(req: MediaWorkerRequest): Promise<MediaWorkerResponse> {
  const limit = req.readOnceLimit ?? READ_ONCE_LIMIT
  const info = await stat(req.filePath)
  const data = info.size <= limit ? await readFile(req.filePath) : null
  const hash = data ? hashBuffer(data) : await hashFile(req.filePath)
  if (req.op === 'hashFile') {
    return { id: req.id, ok: true, op: 'hashFile', hash }
  }
  const format: ScanFormat = req.format ?? 'JPG'
  const analysis = await analyzeImage(req.filePath, format, req.thumbPath ?? null, data)
  return {
    id: req.id,
    ok: true,
    op: 'probeAndAnalyze',
    hash,
    analysis: {
      width: analysis.width,
      height: analysis.height,
      exif: analysis.exif,
      takenAtMs: analysis.takenAt ? analysis.takenAt.getTime() : null,
      thumbnail: analysis.thumbnail,
      dominantColors: analysis.dominantColors
    }
  }
}

parentPort?.on('message', (req: MediaWorkerRequest) => {
  void handleRequest(req)
    .then((res) => {
      parentPort?.postMessage(res)
    })
    .catch((err: unknown) => {
      parentPort?.postMessage({
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      } satisfies MediaWorkerResponse)
    })
})
