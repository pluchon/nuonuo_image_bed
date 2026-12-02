import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BizError } from '../../src/main/common/bizError'
import { setSavedCloudCredentials } from '../../src/main/config/cloudConfig'
import { BUDGET_POLICY, DEFAULT_BUDGET_POLICY, resetBudgetPolicy, setBudgetPolicy } from '../../src/main/config/runtimePolicy'
import {
  batchSubmitKey,
  createBudgetGuard,
  resetBudgetGuard,
  TurnCallBudget
} from '../../src/main/services/ai/budgetGuard'

vi.mock('../../src/main/repositories/apiUsageRepository', () => ({
  insertApiUsage: vi.fn(async () => undefined),
  findRecentUsage: vi.fn(async () => [])
}))

const { chatCall, getBailianClient, searchCall } = await import('../../src/main/services/ai/bailianClient')

describe('BUDGET_POLICY 配置与测试辅助', () => {
  afterEach(() => {
    resetBudgetPolicy()
  })

  it('暴露默认阈值并支持覆写与恢复', () => {
    expect(BUDGET_POLICY).toEqual({
      circuitBaseMs: 30_000,
      circuitMaxMs: 60_000,
      circuitFailureThreshold: 3,
      maxModelCallsPerTurn: 12,
      batchSubmitDedupMs: 5_000
    })

    setBudgetPolicy({ circuitFailureThreshold: 5, batchSubmitDedupMs: 2_000 })
    expect(BUDGET_POLICY.circuitFailureThreshold).toBe(5)
    expect(BUDGET_POLICY.batchSubmitDedupMs).toBe(2_000)

    resetBudgetPolicy()
    expect(BUDGET_POLICY).toEqual(DEFAULT_BUDGET_POLICY)
  })
})

describe('createBudgetGuard 熔断状态器与防重入幂等键', () => {
  afterEach(() => {
    resetBudgetPolicy()
  })

  it('连续 429/5xx 达阈值打开 30s -> 60s 退避熔断，按 scope 隔离，成功后重置', () => {
    let clock = 1_000
    const guard = createBudgetGuard({ now: () => clock })

    // 连续 2 次失败未达阈值 3，不熔断
    guard.recordCloudFailure('look', 429)
    guard.recordCloudFailure('look', 503)
    expect(() => guard.assertCloudAvailable('look')).not.toThrow()
    expect(guard.getCloudCircuitState('look').open).toBe(false)

    // 第 3 次 500 触发首次 30s 熔断
    guard.recordCloudFailure('look', 500)
    expect(guard.getCloudCircuitState('look')).toMatchObject({
      open: true,
      consecutiveFailures: 3,
      openCount: 1,
      remainingMs: 30_000
    })
    expect(() => guard.assertCloudAvailable('look')).toThrowError(BizError)
    try {
      guard.assertCloudAvailable('look')
    } catch (err) {
      expect(err).toBeInstanceOf(BizError)
      expect((err as BizError).code).toBe('DEPENDENCY_FAILED')
    }

    // 不同 scope（chat）不受 look 熔断影响
    expect(() => guard.assertCloudAvailable('chat')).not.toThrow()

    // 熔断期内并发失败不提前放大退避阶梯
    clock += 5_000
    guard.recordCloudFailure('look', 429)
    expect(guard.getCloudCircuitState('look')).toMatchObject({
      open: true,
      openCount: 1,
      remainingMs: 25_000
    })

    // 30s 到期后允许探测；探测继续 429 则升级到 60s
    clock += 25_000
    expect(() => guard.assertCloudAvailable('look')).not.toThrow()
    guard.recordCloudFailure('look', 429)
    expect(guard.getCloudCircuitState('look')).toMatchObject({
      open: true,
      openCount: 2,
      remainingMs: 60_000
    })
    expect(() => guard.assertCloudAvailable('look')).toThrowError(BizError)

    // 60s 后成功一次即清零退避与计数
    clock += 60_000
    expect(() => guard.assertCloudAvailable('look')).not.toThrow()
    guard.recordCloudSuccess('look')
    expect(guard.getCloudCircuitState('look')).toEqual({
      open: false,
      consecutiveFailures: 0,
      openCount: 0,
      openUntil: 0,
      remainingMs: 0
    })
  })

  it('AbortError 与普通 4xx 不触发云端熔断', () => {
    let clock = 0
    const guard = createBudgetGuard({ now: () => clock })

    const abortErr = new Error('aborted')
    abortErr.name = 'AbortError'
    const sdkAbortErr = new Error('Request was aborted.')
    sdkAbortErr.name = 'APIUserAbortError'

    for (let i = 0; i < 5; i++) {
      guard.recordCloudFailure('chat', 500, abortErr)
      guard.recordCloudFailure('chat', 429, sdkAbortErr)
      guard.recordCloudFailure('chat', 400)
      guard.recordCloudFailure('chat', 401)
      guard.recordCloudFailure('chat', 404)
    }

    expect(guard.getCloudCircuitState('chat').open).toBe(false)
    expect(guard.getCloudCircuitState('chat').consecutiveFailures).toBe(0)
    expect(() => guard.assertCloudAvailable('chat')).not.toThrow()
  })

  it('批量提交防重入幂等键：同批正在提交或 5s 幂等窗口内拒绝重复提交', () => {
    let clock = 10_000
    const guard = createBudgetGuard({ now: () => clock })
    const key = batchSubmitKey([3, 1, 2, 2])
    expect(key).toBe('look-batch:1,2,3')

    // 首次获取成功，提交过程中同批重入被拒
    expect(guard.tryAcquireBatchSubmit(key)).toBe(true)
    expect(guard.tryAcquireBatchSubmit(key)).toBe(false)

    // 释放后仍处于 5s 幂等窗口内，拒绝重复提交
    guard.releaseBatchSubmit(key)
    clock += 4_999
    expect(guard.tryAcquireBatchSubmit(key)).toBe(false)

    // 超过 5s 幂等窗口后恢复可提交
    clock += 1
    expect(guard.tryAcquireBatchSubmit(key)).toBe(true)

    // 取消/异常显式清窗后可立即重试
    guard.releaseBatchSubmit(key, false)
    expect(guard.tryAcquireBatchSubmit(key)).toBe(true)
  })
})

describe('TurnCallBudget 单轮模型调用预算', () => {
  it('按上限追踪调用次数并在超限时抛出 BizError 兜底', () => {
    const budget = new TurnCallBudget(3)
    expect(budget.maxCalls).toBe(3)
    expect(budget.remaining).toBe(3)

    expect(budget.consume()).toBe(1)
    expect(budget.consume()).toBe(2)
    expect(budget.consume()).toBe(3)
    expect(budget.remaining).toBe(0)

    expect(() => budget.consume()).toThrowError(BizError)
    try {
      budget.consume()
    } catch (err) {
      expect(err).toBeInstanceOf(BizError)
      expect((err as BizError).code).toBe('DEPENDENCY_FAILED')
    }

    budget.reset()
    expect(budget.used).toBe(0)
    expect(budget.remaining).toBe(3)
  })

  it('默认上限取自 BUDGET_POLICY.maxModelCallsPerTurn', () => {
    const budget = new TurnCallBudget()
    expect(budget.maxCalls).toBe(BUDGET_POLICY.maxModelCallsPerTurn)
  })
})

describe('bailianClient 熔断接入与异常边界', () => {
  beforeEach(() => {
    resetBudgetPolicy()
    resetBudgetGuard()
    setSavedCloudCredentials({ dashscopeApiKey: 'test-budget-key-1' })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    resetBudgetPolicy()
    resetBudgetGuard()
    setSavedCloudCredentials({})
  })

  it('chatCall 连续 429 达阈值后直接拦截并不再请求百炼，更换密钥后自动复位', async () => {
    const createSpy = vi.spyOn(getBailianClient().chat.completions, 'create').mockRejectedValue(
      Object.assign(new Error('Too Many Requests'), { status: 429 })
    )

    for (let i = 0; i < 3; i++) {
      await expect(
        chatCall({ kind: 'chat', model: 'qwen3.8-flash', messages: [{ role: 'user', content: 'hi' }] })
      ).rejects.toThrow('Too Many Requests')
    }
    expect(createSpy).toHaveBeenCalledTimes(3)

    // 第 4 次直接被护栏拦截，不向百炼发送第 4 次请求
    await expect(
      chatCall({ kind: 'chat', model: 'qwen3.8-flash', messages: [{ role: 'user', content: 'hi' }] })
    ).rejects.toMatchObject({ name: 'BizError', code: 'DEPENDENCY_FAILED' })
    expect(createSpy).toHaveBeenCalledTimes(3)

    // 更换 API Key 后客户端重建并复位熔断
    setSavedCloudCredentials({ dashscopeApiKey: 'test-budget-key-2' })
    const createSpy2 = vi.spyOn(getBailianClient().chat.completions, 'create').mockResolvedValueOnce({
      choices: [{ message: { role: 'assistant', content: '恢复啦' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5 }
    } as never)

    const res = await chatCall({ kind: 'chat', model: 'qwen3.8-flash', messages: [{ role: 'user', content: 'hi' }] })
    expect(res.message.content).toBe('恢复啦')
    expect(createSpy2).toHaveBeenCalledTimes(1)
  })

  it('searchCall 的 AbortError 不触发熔断，且 5xx 熔断不误伤 chat 作用域', async () => {
    const responsesMock = {
      create: vi.fn(() => ({
        withResponse: async () => {
          throw Object.assign(new Error('aborted by user'), { name: 'AbortError' })
        }
      }))
    }
    vi.spyOn(getBailianClient(), 'responses', 'get').mockReturnValue(responsesMock as never)

    for (let i = 0; i < 4; i++) {
      await expect(
        searchCall({ kind: 'look', model: 'qwen3.8-flash', instructions: 'look', text: 'desc' })
      ).rejects.toThrow('aborted by user')
    }
    expect(responsesMock.create).toHaveBeenCalledTimes(4)

    // 改为 502 连续 3 次触发 look 熔断
    responsesMock.create.mockImplementation(() => ({
      withResponse: async () => {
        throw Object.assign(new Error('Bad Gateway'), { status: 502 })
      }
    }))
    for (let i = 0; i < 3; i++) {
      await expect(
        searchCall({ kind: 'look', model: 'qwen3.8-flash', instructions: 'look', text: 'desc' })
      ).rejects.toThrow('Bad Gateway')
    }
    expect(responsesMock.create).toHaveBeenCalledTimes(7)

    // 第 4 次 look 请求被拦截，不再调用 responses.create
    await expect(
      searchCall({ kind: 'look', model: 'qwen3.8-flash', instructions: 'look', text: 'desc' })
    ).rejects.toMatchObject({ name: 'BizError', code: 'DEPENDENCY_FAILED' })
    expect(responsesMock.create).toHaveBeenCalledTimes(7)

    // chat 作用域仍可正常调用
    const chatSpy = vi.spyOn(getBailianClient().chat.completions, 'create').mockResolvedValueOnce({
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2 }
    } as never)
    const chatRes = await chatCall({ kind: 'chat', model: 'qwen3.8-flash', messages: [{ role: 'user', content: 'hi' }] })
    expect(chatRes.message.content).toBe('ok')
    expect(chatSpy).toHaveBeenCalledTimes(1)
  })
})
