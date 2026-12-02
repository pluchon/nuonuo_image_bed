import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { resetMediaPolicy, setMediaPolicy } from '../../src/main/config/runtimePolicy'
import {
  configureMediaWorkerPool,
  getMediaWorkerPoolStats,
  hashFileInPool,
  probeAndAnalyzeInPool,
  resetMediaWorkerPool,
  shutdownMediaWorkers
} from '../../src/main/services/scan/mediaWorkerPool'

let dir: string
let imgPath: string
let thumbOut: string
let mockWorkerScript: string

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ltm-media-pool-'))
  mkdirSync(join(dir, 'thumbs'), { recursive: true })
  imgPath = join(dir, 'sample.jpg')
  thumbOut = join(dir, 'thumbs', 'sample.webp')

  const jpg = await sharp({ create: { width: 48, height: 32, channels: 3, background: '#3F8F7B' } })
    .withExif({
      IFD0: { Make: 'NIKON', Model: 'Z6' },
      IFD2: { DateTimeOriginal: '2025:11:05 14:20:30' }
    })
    .jpeg()
    .toBuffer()
  writeFileSync(imgPath, jpg)

  mockWorkerScript = join(dir, 'mock-media-worker.mjs')
  writeFileSync(
    mockWorkerScript,
    `import { parentPort } from 'node:worker_threads'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

parentPort?.on('message', (req) => {
  const path = req.filePath
  if (path.endsWith('__crash__')) {
    process.exit(1)
  }
  if (path.endsWith('__hang__')) {
    return
  }
  if (req.op === 'hashFile') {
    const hash = createHash('sha256').update(readFileSync(path)).digest('hex')
    setTimeout(() => {
      parentPort?.postMessage({ id: req.id, ok: true, op: 'hashFile', hash })
    }, 25)
    return
  }
  if (req.op === 'probeAndAnalyze') {
    const hash = createHash('sha256').update(readFileSync(path)).digest('hex')
    parentPort?.postMessage({
      id: req.id,
      ok: true,
      op: 'probeAndAnalyze',
      hash,
      analysis: {
        width: 48,
        height: 32,
        exif: { make: 'NIKON', model: 'Z6' },
        takenAtMs: Date.UTC(2025, 10, 5, 6, 20, 30),
        thumbnail: Boolean(req.thumbPath),
        dominantColors: ['green']
      }
    })
  }
})
`,
    'utf8'
  )
})

afterEach(async () => {
  await shutdownMediaWorkers()
  resetMediaWorkerPool()
  resetMediaPolicy()
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('mediaWorkerPool 媒体处理工作池', () => {
  it('Vitest 环境与 worker 产物缺失时无缝降级到主进程执行并正确产出缩略图与 EXIF', async () => {
    const hash = await hashFileInPool(imgPath)
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(getMediaWorkerPoolStats().activeWorkers).toBe(0)

    const res = await probeAndAnalyzeInPool(imgPath, 'JPG', thumbOut)
    expect(res.hash).toBe(hash)
    expect(res.analysis.width).toBe(48)
    expect(res.analysis.height).toBe(32)
    expect(res.analysis.exif).toMatchObject({ make: 'NIKON', model: 'Z6' })
    expect(res.analysis.takenAt).toBeInstanceOf(Date)
    expect(res.analysis.takenAt?.getTime()).toBe(new Date(2025, 10, 5, 14, 20, 30).getTime())
    expect(res.analysis.thumbnail).toBe(true)
    expect(res.analysis.dominantColors.length).toBeGreaterThan(0)
    expect(existsSync(thumbOut)).toBe(true)

    // 显式切到 worker 模式但指向不存在的脚本时，也应平滑降级而不是抛错
    configureMediaWorkerPool({ mode: 'worker', workerPath: join(dir, 'nonexistent-worker.js') })
    const fallbackHash = await hashFileInPool(imgPath)
    expect(fallbackHash).toBe(hash)
    expect(getMediaWorkerPoolStats().activeWorkers).toBe(0)
  })

  it('真实 worker_threads 池支持懒启动、并发限流、Date 还原与 shutdownMediaWorkers 释放', async () => {
    setMediaPolicy({ workerCount: 2, workerIdleMs: 5_000, taskTimeoutMs: 5_000 })
    configureMediaWorkerPool({ mode: 'worker', workerPath: mockWorkerScript })

    expect(getMediaWorkerPoolStats().activeWorkers).toBe(0)

    const [h1, h2, h3] = await Promise.all([
      hashFileInPool(imgPath),
      hashFileInPool(imgPath),
      hashFileInPool(imgPath)
    ])
    expect(h1).toBe(h2)
    expect(h2).toBe(h3)
    expect(getMediaWorkerPoolStats().activeWorkers).toBeLessThanOrEqual(2)
    expect(getMediaWorkerPoolStats().activeWorkers).toBeGreaterThanOrEqual(1)

    const probed = await probeAndAnalyzeInPool(imgPath, 'JPG', thumbOut)
    expect(probed.hash).toBe(h1)
    expect(probed.analysis.takenAt).toBeInstanceOf(Date)
    expect(probed.analysis.takenAt?.getTime()).toBe(Date.UTC(2025, 10, 5, 6, 20, 30))
    expect(probed.analysis.dominantColors).toEqual(['green'])

    await shutdownMediaWorkers()
    expect(getMediaWorkerPoolStats()).toEqual({ activeWorkers: 0, busyWorkers: 0, queuedTasks: 0 })
  })

  it('worker 异常退出或任务超时后自动剔除并恢复健康 worker', async () => {
    setMediaPolicy({ workerCount: 1, workerIdleMs: 5_000, taskTimeoutMs: 120 })
    configureMediaWorkerPool({ mode: 'worker', workerPath: mockWorkerScript })

    await expect(hashFileInPool(join(dir, '__crash__'))).rejects.toThrow(/退出/)
    expect(getMediaWorkerPoolStats().activeWorkers).toBe(0)

    // 崩溃剔除后下一条任务能自动拉起新 worker 并成功
    const okAfterCrash = await hashFileInPool(imgPath)
    expect(okAfterCrash).toMatch(/^[0-9a-f]{64}$/)

    // 任务超时会终止卡死 worker 并在后续任务恢复
    await expect(hashFileInPool(join(dir, '__hang__'))).rejects.toThrow(/超时/)
    expect(getMediaWorkerPoolStats().activeWorkers).toBe(0)

    const okAfterTimeout = await hashFileInPool(imgPath)
    expect(okAfterTimeout).toBe(okAfterCrash)
  })

  it('空闲超过 workerIdleMs 后自动 terminate 释放线程', async () => {
    setMediaPolicy({ workerCount: 1, workerIdleMs: 80, taskTimeoutMs: 5_000 })
    configureMediaWorkerPool({ mode: 'worker', workerPath: mockWorkerScript })

    await hashFileInPool(imgPath)
    expect(getMediaWorkerPoolStats().activeWorkers).toBe(1)

    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(getMediaWorkerPoolStats().activeWorkers).toBe(0)
  })
})
