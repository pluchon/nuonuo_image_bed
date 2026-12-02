import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { ReadStream } from 'node:fs'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { closeDatabase, getDatabase, openDatabase } from '../../src/main/db/client'

sharp.cache(false)

// 云端换成脚本：记下每次上传的批次里有哪些任务，上传可以卡住不放；实时看图记下看了哪张
const uploaded: string[][] = []
const looked: number[] = []
const realtimePrefixes = new Set<string>()
const batchPrefixes = new Set<string>()
const retrieveBatch = vi.fn(async (id: string): Promise<{ id: string; status: string; output_file_id: string | null; error_file_id?: string }> => ({ id, status: 'in_progress', output_file_id: null }))
const readBatch = vi.fn(async (_id: string) => ({ text: async () => '' }))
const createBatch = vi.fn(async () => ({ id: `batch-${uploaded.length}` }))
const cancelBatch = vi.fn(async (_id: string, _options: unknown) => ({ status: 'cancelling' }))
const listedBatches: Array<{ id: string; input_file_id: string; created_at: number }> = []
let canRun = true
let testImageUrl = ''
let statePushes = 0
const reclassified = new Set([4, 140])
let openGate: () => void = () => undefined
let gate = new Promise<void>((r) => (openGate = r))
vi.mock('../../src/main/services/ai/bailianClient', () => ({
  searchCall: vi.fn(async (meta: { imageId: number; instructions: string }) => {
    looked.push(meta.imageId)
    realtimePrefixes.add(meta.instructions)
    return { text: '```json\n{"name":"测试"}\n```', sources: [], usage: {} }
  }),
  getBailianClient: () => ({
    files: {
      create: async ({ file }: { file: ReadStream }) => {
        const chunks: Buffer[] = []
        for await (const c of file) {
          chunks.push(c as Buffer)
        }
        const ids = Buffer.concat(chunks)
          .toString('utf8')
          .split('\n')
          .map((line) => {
            const request = JSON.parse(line) as { custom_id: string; body: { messages: Array<{ content: string }> } }
            batchPrefixes.add(request.body.messages[0].content)
            return request.custom_id
          })
        await gate
        uploaded.push(ids)
        return { id: `file-${uploaded.length}` }
      },
      content: readBatch
    },
    batches: {
      create: createBatch,
      retrieve: retrieveBatch,
      cancel: cancelBatch,
      list: async function* () { yield* listedBatches }
    }
  }),
  recordBatchUsage: vi.fn(),
  chatCall: vi.fn()
}))
vi.mock('electron', () => ({ clipboard: {}, ClipboardItem: class {}, nativeImage: {}, shell: {} }))
vi.mock('../../src/main/services/ai/imagePrep', () => ({
  prepareImage: async (info: { id: number }) => {
    if (reclassified.has(info.id)) await getDatabase().pg.query('update image set is_r18=true where id=$1', [info.id])
    return testImageUrl
  }
}))

const look = await import('../../src/main/services/ai/lookService')
const { listSuggestions } = await import('../../src/main/services/ai/suggestionService')

const N = 160

describe('一次排进很多图', () => {
  let dir: string

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ltm-look-batch-'))
    const source = join(dir, 'pics')
    mkdirSync(source)
    const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#BBD5EE' } }).jpeg().toBuffer()
    testImageUrl = `data:image/jpeg;base64,${image.toString('base64')}`
    process.env.DASHSCOPE_API_KEY = 'test-key-not-real'
    await openDatabase(join(dir, 'pgdata'), resolve('drizzle'))
    const { pg } = getDatabase()
    await pg.query(`INSERT INTO library_root (kind, name, path) VALUES ('SOURCE', 'pics', $1)`, [source])
    await pg.exec(`
      INSERT INTO image (content_hash, format, byte_size, width, height, thumb_ready, rating, rating_source, is_r18)
        SELECT 'h' || g, 'JPG', 1, 32, 32, 1, 'GENERAL', 'MODEL', false FROM generate_series(1, ${N}) g;
      INSERT INTO image_file (image_id, root_id, rel_path, mtime) SELECT g, 1, 'p' || (g - 1) || '.jpg', now() FROM generate_series(1, ${N}) g;
      INSERT INTO app_setting (key, value) VALUES ('ai.lookSince', '"2000-01-01T00:00:00.000Z"');
      INSERT INTO ai_profile (version, content, tag_vocab) VALUES (1, '使用常见译名', '{"标签":["用于验证的完整词表"]}');
    `)
    look.configureLook({
      thumbsDir: join(dir, 'thumbs'),
      tempDir: join(dir, 'tmp'),
      canRun: () => canRun,
      onState: () => {
        statePushes++
      },
      onSuggested: () => undefined,
      moreLater: () => false
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  afterAll(async () => {
    vi.useRealTimers()
    openGate()
    await look.stopLook()
    await closeDatabase()
    rmSync(dir, { recursive: true, force: true })
    delete process.env.DASHSCOPE_API_KEY
  })

  it('连着叫好几次排队，每张图只交一次；批量还在上传时实时看图已经开始', async () => {
    await Promise.all([look.initLook(), look.enqueueNewImages(), look.enqueueNewImages()])
    for (let i = 0; i < 4; i++) {
      look.scheduleLook()
    }
    // 上传卡着没放：实时看图照样在看
    await vi.waitFor(() => expect(looked.length).toBeGreaterThanOrEqual(2), { timeout: 20_000 })
    expect(uploaded).toHaveLength(0)
    openGate()

    // 滚动微批窗口：最多 2 批（100 张）在途，其余静静留本地 QUEUED，等待空位且不再占用实时队列
    const { pg } = getDatabase()
    await vi.waitFor(
      async () => {
        const inflight = await pg.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ai_job WHERE status = 'RUNNING' AND remote_id IS NOT NULL`
        )
        const pending = await pg.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ai_job WHERE (status = 'RUNNING' AND remote_id IS NULL) OR (status = 'QUEUED' AND priority >= 0)`
        )
        expect(uploaded.length).toBe(2)
        expect(inflight.rows[0].n).toBe(uploaded.flat().length)
        expect(pending.rows[0].n).toBe(0)
      },
      { timeout: 60_000, interval: 200 }
    )
    const batched = uploaded.flat()
    // 编码期间改为 R-18 的图片须从上传内容中移除，其他图片仍各自完成；每批不超过 50 张，最多 2 批在途。
    expect(new Set(batched).size).toBe(batched.length)
    expect(new Set(looked).size).toBe(looked.length)
    expect(uploaded.every((chunk) => chunk.length <= 50)).toBe(true)
    const realtimeJobs = (await pg.query<{ id: number }>(`SELECT id FROM ai_job WHERE status = 'DONE'`)).rows.map((r) => String(r.id))
    expect(realtimeJobs.filter((id) => batched.includes(id))).toEqual([])
    const withdrawn = await pg.query<{ id: number }>(`select id from ai_job where image_id = any($1::bigint[]) and status='CANCELLED'`, [[...reclassified]])
    expect(withdrawn.rows).toHaveLength(reclassified.size)
    expect(withdrawn.rows.some((row) => batched.includes(String(row.id)))).toBe(false)
    expect(looked.some((id) => reclassified.has(id))).toBe(false)
    const queuedOverflow = (await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM ai_job WHERE status = 'QUEUED' AND priority = -2`)).rows[0].n
    expect(queuedOverflow).toBeGreaterThan(0)
    expect(batched.length + looked.length + queuedOverflow).toBe(N - reclassified.size)
    expect([...realtimePrefixes]).toEqual([expect.stringContaining('用于验证的完整词表')])
    expect([...batchPrefixes]).toEqual([expect.stringContaining('使用常见译名')])
    expect([...batchPrefixes][0]).not.toContain('用于验证的完整词表')
    // 前 50 张左右实时看，超出部分进入滚动批量窗口
    expect(looked.length).toBeLessThanOrEqual(53)
    const counts = (await pg.query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM ai_job GROUP BY status ORDER BY status::text`)).rows
    expect(counts).toEqual([
      { status: 'CANCELLED', n: reclassified.size },
      { status: 'DONE', n: looked.length },
      { status: 'QUEUED', n: queuedOverflow },
      { status: 'RUNNING', n: batched.length }
    ])
    const saveNewKey = vi.fn(async () => undefined)
    await expect(look.changeLookBatchKey(saveNewKey)).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(saveNewKey).not.toHaveBeenCalled()
    const submittedJob = Number(batched[0])
    await look.retryLook(submittedJob)
    expect((await pg.query('SELECT status FROM ai_job WHERE id = $1', [submittedJob])).rows).toEqual([{ status: 'RUNNING' }])
  }, 120_000)

  it('一个批次查询失败仍处理后面的批次，下一轮继续取回结果并滚动补交剩余微批', async () => {
    const before = await look.getLookState()
    expect(before.activity).toBe('working')
    expect(before.canCancel).toBe(true)
    expect(before.batchCount).toBe(uploaded.flat().length)
    expect(before.queuedCount).toBeGreaterThan(0)
    expect(before.rows.slice(0, uploaded.flat().length).every((row) => row.state === 'BATCH')).toBe(true)

    const [recoveredId, rejectedId, malformedId] = uploaded[0]
    retrieveBatch.mockImplementation(async (id: string) => {
      if (id === 'batch-1') throw new Error('暂时无法查询')
      if (id === 'batch-2') return { id, status: 'completed', output_file_id: null }
      return { id, status: 'in_progress', output_file_id: null }
    })
    readBatch.mockResolvedValueOnce({
      text: async () =>
        [
          '无效的结果行',
          JSON.stringify({ custom_id: malformedId, response: { status_code: 200, body: { choices: [{ message: { content: { unexpected: true } } }] } } }),
          JSON.stringify({ custom_id: recoveredId, response: { status_code: 200, body: { choices: [{ message: { content: '```json\n{"name":"批量结果"}\n```' } }] } } })
        ].join('\n')
    })
    readBatch.mockResolvedValueOnce({
      text: async () => JSON.stringify({ custom_id: rejectedId, error: { code: 'DataInspectionFailed', message: 'Input image data may contain inappropriate content.' } })
    })

    await vi.advanceTimersByTimeAsync(10_000)
    const { pg } = getDatabase()
    await vi.waitFor(async () => {
      const failures = await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM ai_job WHERE status = 'FAILED'`)
      expect(failures.rows[0].n).toBe(uploaded[1].length)
    })
    expect((await look.getLookState()).rows.some((row) => row.error === '正在重试查询')).toBe(true)
    // batch-2 完成后释放 1 个在途槽位，剩余 QUEUED 自动滚动补交为 uploaded[2]，并等待 remote_id 落库
    await vi.waitFor(
      async () => {
        expect(uploaded.length).toBe(3)
        const attached = await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM ai_job WHERE remote_id = 'batch-3'`)
        expect(attached.rows[0].n).toBe(uploaded[2].length)
      },
      { timeout: 20_000 }
    )
    retrieveBatch.mockImplementation(async (id: string) => {
      if (id === 'batch-1') return { id, status: 'completed', output_file_id: 'output-1', error_file_id: 'errors-1' }
      return { id, status: 'completed', output_file_id: null }
    })
    await vi.advanceTimersByTimeAsync(15_000)
    await vi.waitFor(async () => {
      const running = await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM ai_job WHERE status = 'RUNNING'`)
      expect(running.rows[0].n).toBe(0)
    })
    const job = await pg.query<{ status: string }>('SELECT status FROM ai_job WHERE id = $1', [recoveredId])
    expect(job.rows[0].status).toBe('DONE')
    expect((await pg.query('SELECT status, error FROM ai_job WHERE id = $1', [malformedId])).rows).toEqual([
      { status: 'FAILED', error: '看图结果格式异常' }
    ])
    expect(readBatch).toHaveBeenCalledWith('output-1', expect.objectContaining({ timeout: expect.any(Number) }))
    expect(readBatch).toHaveBeenCalledWith('errors-1', expect.objectContaining({ timeout: expect.any(Number) }))
    const refused = await pg.query<{ id: number; is_r18: boolean; status: string }>(
      'SELECT i.id, i.is_r18, j.status FROM image i JOIN ai_job j ON j.image_id = i.id WHERE j.id = $1',
      [rejectedId]
    )
    expect(refused.rows[0]).toMatchObject({ is_r18: true, status: 'CANCELLED' })
    expect(await listSuggestions(refused.rows[0].id)).toEqual([expect.objectContaining({ kind: 'r18Review' })])
  })

  it('用户主动取消 BATCH 与待确认文件：毫秒清空本地队列、不写 resumeOnCancel、异步撤批并持久化防漏、重启不复活', async () => {
    const { pg } = getDatabase()
    const { readSetting } = await import('../../src/main/repositories/appSettingRepository')
    await pg.exec(`
      UPDATE ai_job SET status = 'DONE' WHERE status IN ('QUEUED', 'RUNNING', 'FAILED');
      DELETE FROM ai_job WHERE image_id IN (1, 2, 3);
      INSERT INTO ai_job (kind, image_id, status)
      SELECT 'LOOK', i.id, 'DONE' FROM image i
      WHERE i.id > 3 AND NOT EXISTS (SELECT 1 FROM ai_job j WHERE j.image_id = i.id AND j.kind = 'LOOK');
    `)
    cancelBatch.mockClear()
    cancelBatch.mockImplementation(async (id: string) => ({ id, status: 'cancelled' }))
    listedBatches.push({ id: 'batch-from-pending-file', input_file_id: 'file-pending-cancel', created_at: Math.floor(Date.now() / 1000) })

    await pg.exec(`
      INSERT INTO ai_job (kind, image_id, status, remote_id, payload, started_at) VALUES
        ('LOOK', 1, 'RUNNING', 'batch-user-cancel', NULL, now()),
        ('LOOK', 2, 'RUNNING', NULL, '{"lookBatchFileId":"file-pending-cancel"}', now()),
        ('LOOK', 3, 'QUEUED', NULL, NULL, NULL)
    `)
    expect(await look.getLookState()).toMatchObject({
      count: 3,
      canCancel: true,
      batchCount: 2,
      queuedCount: 1
    })

    const cancelled = await look.cancelAllLooks()
    expect(cancelled).toBe(3)
    expect(await look.getLookState()).toMatchObject({
      count: 0,
      activity: 'idle',
      canCancel: false,
      queuedCount: 0,
      runningCount: 0,
      batchCount: 0,
      failedCount: 0
    })

    // 本地绝不写 resumeOnCancel 或保留 lookBatchFileId
    const jobRows = (
      await pg.query<{ status: string; remote_id: string | null; payload: unknown }>(
        `SELECT status::text, remote_id, payload FROM ai_job WHERE image_id IN (1, 2, 3) AND status = 'CANCELLED' ORDER BY id DESC LIMIT 3`
      )
    ).rows
    expect(jobRows.every((r) => r.remote_id === null && r.payload === null)).toBe(true)

    // 异步撤销云端在途批次（含通过 batches.list 核对出来的 pendingFileId），全部确认终止后清空持久化列表
    await vi.waitFor(() => {
      expect(cancelBatch).toHaveBeenCalledWith('batch-user-cancel', expect.objectContaining({ timeout: expect.any(Number) }))
      expect(cancelBatch).toHaveBeenCalledWith('batch-from-pending-file', expect.objectContaining({ timeout: expect.any(Number) }))
    })
    await vi.waitFor(async () => {
      const store = await readSetting<{ batchIds: string[]; pendingFileIds: unknown[] }>('ai.look.cancellingBatches')
      expect(store).toEqual({ batchIds: [], pendingFileIds: [] })
    })

    // 模拟重启：已取消的队列永不复活，并推进定时器清空本轮 poll
    await look.initLook()
    await vi.advanceTimersByTimeAsync(10_000)
    expect((await look.getLookState()).count).toBe(0)
  })

  it('重启核对已上传但未确认的批次，取回已完成结果并恢复剩余任务', async () => {
    const { pg } = getDatabase()
    const { rows } = await pg.query<{ id: number }>(`
      INSERT INTO ai_job (kind, image_id, status, remote_id, payload, started_at) VALUES
        ('LOOK', 1, 'RUNNING', NULL, '{"lookBatchFileId":"lost-response"}', now()),
        ('LOOK', 2, 'RUNNING', 'paused-batch', '{"resumeOnCancel":true}', now()),
        ('LOOK', 3, 'RUNNING', 'paused-batch', '{"resumeOnCancel":true}', now()) RETURNING id`)
    canRun = false
    const submitted = createBatch.mock.calls.length
    listedBatches.push({ id: 'recovered-batch', input_file_id: 'lost-response', created_at: Math.floor(Date.now() / 1000) })
    retrieveBatch.mockImplementation(async (id) => ({ id, status: id === 'paused-batch' ? 'cancelled' : 'in_progress', output_file_id: id === 'paused-batch' ? 'partial-output' : null }))
    readBatch.mockResolvedValueOnce({ text: async () => JSON.stringify({ custom_id: String(rows[1].id), response: { status_code: 200, body: { choices: [{ message: { content: '```json\n{"name":"已完成"}\n```' } }] } } }) })

    await look.initLook()
    await vi.advanceTimersByTimeAsync(10_000)
    await vi.waitFor(async () => {
      const out = await pg.query<{ status: string; remote_id: string | null; priority: number }>('SELECT status, remote_id, priority FROM ai_job WHERE id = ANY($1::bigint[]) ORDER BY id', [rows.map(({ id }) => id)])
      expect(out.rows).toEqual([
        { status: 'RUNNING', remote_id: 'recovered-batch', priority: 0 },
        { status: 'DONE', remote_id: 'paused-batch', priority: 0 },
        { status: 'QUEUED', remote_id: null, priority: -2 }
      ])
    })
    expect(createBatch).toHaveBeenCalledTimes(submitted)
  })

  it('已挂起 30s 轮询时，onLookKeyChanged 与 initLook 的更短延迟调度能准时覆盖触发', async () => {
    retrieveBatch.mockClear()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(retrieveBatch).not.toHaveBeenCalled()

    await look.onLookKeyChanged()
    const afterKeyChangePush = statePushes
    await vi.advanceTimersByTimeAsync(0)
    await vi.waitFor(() => {
      expect(retrieveBatch).toHaveBeenCalledWith('recovered-batch', expect.any(Object))
      expect(statePushes).toBeGreaterThan(afterKeyChangePush)
    })

    retrieveBatch.mockClear()
    await look.initLook()
    await vi.advanceTimersByTimeAsync(9_000)
    expect(retrieveBatch).not.toHaveBeenCalled()
    const beforeInitPoll = statePushes
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => {
      expect(retrieveBatch).toHaveBeenCalledWith('recovered-batch', expect.any(Object))
      expect(statePushes).toBeGreaterThan(beforeInitPoll)
    })
  })

  it('退出撤销云端批次并停止本地提交，保留恢复所需的任务记录', async () => {
    const { pg } = getDatabase()
    await pg.exec(`
      INSERT INTO image (content_hash, format, byte_size, width, height, thumb_ready, rating, rating_source, is_r18)
        SELECT 'k' || g, 'JPG', 1, 32, 32, 1, 'GENERAL', 'MODEL', false FROM generate_series(1, 120) g;
      INSERT INTO image_file (image_id, root_id, rel_path, mtime) SELECT ${N} + g, 1, 'p' || (${N} + g - 1) || '.jpg', now() FROM generate_series(1, 120) g;
    `)
    gate = new Promise<void>((r) => (openGate = r))
    const before = createBatch.mock.calls.length
    canRun = true
    await look.enqueueNewImages()
    const stopping = look.stopLook()
    openGate()
    await stopping
    await delay(1500)
    expect(createBatch).toHaveBeenCalledTimes(before)
    expect(cancelBatch).toHaveBeenCalledWith('recovered-batch', expect.objectContaining({ timeout: expect.any(Number) }))
    const paused = await pg.query<{ payload: unknown }>(`SELECT payload FROM ai_job WHERE remote_id = 'recovered-batch'`)
    expect(paused.rows).toEqual([{ payload: { resumeOnCancel: true } }])
    const queued = await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM ai_job WHERE status = 'QUEUED'`)
    expect(queued.rows[0].n).toBeGreaterThan(0)
  }, 60_000)
})
