import { describe, expect, it } from 'vitest'
import {
  canRunAutoScan,
  canRunDream,
  canRunEmbedding,
  canRunLook,
  canRunRating,
  createTaskCoordinator,
  hasMoreLookLater,
  type TaskCoordinatorState
} from '../../src/main/services/taskCoordinator'

function makeState(overrides: Partial<TaskCoordinatorState> = {}): TaskCoordinatorState {
  return {
    scanning: false,
    rating: false,
    looking: false,
    answering: false,
    organizing: false,
    reorganizing: false,
    embedding: false,
    suspended: false,
    closing: false,
    queueingAfterRating: false,
    ...overrides
  }
}

describe('TaskCoordinator 后台任务优先级与互斥状态', () => {
  it('初始空闲状态下所有调度谓词就绪，hasMoreLookLater 为 false', () => {
    const coordinator = createTaskCoordinator()
    expect(coordinator.snapshot()).toEqual(makeState())
    expect(coordinator.canRunAutoScan()).toBe(true)
    expect(coordinator.canRunRating()).toBe(true)
    expect(coordinator.canRunLook()).toBe(true)
    expect(coordinator.canRunEmbedding()).toBe(true)
    expect(coordinator.canRunDream()).toBe(true)
    expect(coordinator.hasMoreLookLater()).toBe(false)
  })

  it('扫描进行中让路本地分级、云端看图、向量索引与做梦', () => {
    const coordinator = createTaskCoordinator()
    coordinator.setTaskActive('scanning', true)

    expect(coordinator.canRunAutoScan()).toBe(true)
    expect(coordinator.canRunRating()).toBe(false)
    expect(coordinator.canRunLook()).toBe(false)
    expect(coordinator.canRunEmbedding()).toBe(false)
    expect(coordinator.canRunDream()).toBe(false)

    coordinator.setTaskActive('scanning', false)
    expect(coordinator.canRunRating()).toBe(true)
    expect(coordinator.canRunLook()).toBe(true)
    expect(coordinator.canRunEmbedding()).toBe(true)
    expect(coordinator.canRunDream()).toBe(true)
  })

  it('本地分级期间：允许看图并提示 hasMoreLookLater，阻塞向量索引与做梦', () => {
    const coordinator = createTaskCoordinator()
    coordinator.setTaskActive('rating', true)

    expect(coordinator.canRunLook()).toBe(true)
    expect(coordinator.hasMoreLookLater()).toBe(true)
    expect(coordinator.canRunEmbedding()).toBe(false)
    expect(coordinator.canRunDream()).toBe(false)

    coordinator.setTaskActive('rating', false)
    expect(coordinator.hasMoreLookLater()).toBe(false)
    expect(coordinator.canRunEmbedding()).toBe(true)
  })

  it('分级收尾入队窗口（markQueueingAfterRating）支持重叠计数并在归零前阻塞向量与做梦', () => {
    const coordinator = createTaskCoordinator()
    coordinator.markQueueingAfterRating(true)
    coordinator.markQueueingAfterRating(true)

    expect(coordinator.snapshot().queueingAfterRating).toBe(true)
    expect(coordinator.canRunEmbedding()).toBe(false)
    expect(coordinator.canRunDream()).toBe(false)

    coordinator.markQueueingAfterRating(false)
    expect(coordinator.snapshot().queueingAfterRating).toBe(true)
    expect(coordinator.canRunEmbedding()).toBe(false)

    coordinator.markQueueingAfterRating(false)
    // 多余释放不会变成负数
    coordinator.markQueueingAfterRating(false)
    expect(coordinator.snapshot().queueingAfterRating).toBe(false)
    expect(coordinator.canRunEmbedding()).toBe(true)
    expect(coordinator.canRunDream()).toBe(true)
  })

  it('一键整理与重新整理期间阻塞自动扫描与做梦', () => {
    expect(canRunAutoScan(makeState({ organizing: true }))).toBe(false)
    expect(canRunAutoScan(makeState({ reorganizing: true }))).toBe(false)
    expect(canRunDream(makeState({ organizing: true }))).toBe(false)
    expect(canRunDream(makeState({ reorganizing: true }))).toBe(false)
  })

  it('助手对话中阻塞向量索引与做梦；看图或补向量中阻塞做梦', () => {
    expect(canRunEmbedding(makeState({ answering: true }))).toBe(false)
    expect(canRunDream(makeState({ answering: true }))).toBe(false)
    expect(canRunDream(makeState({ looking: true }))).toBe(false)
    expect(canRunDream(makeState({ embedding: true }))).toBe(false)
    expect(canRunEmbedding(makeState({ looking: true }))).toBe(true)
  })

  it('系统休眠（suspended）暂停全部后台调度并在唤醒后恢复', () => {
    const coordinator = createTaskCoordinator()
    coordinator.setSuspended(true)

    expect(coordinator.snapshot().suspended).toBe(true)
    expect(coordinator.canRunAutoScan()).toBe(false)
    expect(coordinator.canRunRating()).toBe(false)
    expect(coordinator.canRunLook()).toBe(false)
    expect(coordinator.canRunEmbedding()).toBe(false)
    expect(coordinator.canRunDream()).toBe(false)

    coordinator.setSuspended(false)
    expect(coordinator.snapshot().suspended).toBe(false)
    expect(coordinator.canRunAutoScan()).toBe(true)
    expect(coordinator.canRunRating()).toBe(true)
    expect(coordinator.canRunLook()).toBe(true)
    expect(coordinator.canRunEmbedding()).toBe(true)
    expect(coordinator.canRunDream()).toBe(true)
  })

  it('应用退出（closing）永久关闭所有后台调度与 hasMoreLookLater', () => {
    const coordinator = createTaskCoordinator()
    coordinator.setTaskActive('rating', true)
    expect(coordinator.hasMoreLookLater()).toBe(true)

    coordinator.setClosing(true)
    expect(coordinator.snapshot().closing).toBe(true)
    expect(coordinator.canRunAutoScan()).toBe(false)
    expect(coordinator.canRunRating()).toBe(false)
    expect(coordinator.canRunLook()).toBe(false)
    expect(coordinator.canRunEmbedding()).toBe(false)
    expect(coordinator.canRunDream()).toBe(false)
    expect(coordinator.hasMoreLookLater()).toBe(false)
  })

  it('支持实时状态探针与纯函数谓词一致联动', () => {
    let scanning = false
    let organizing = false
    let rating = false
    let answering = false
    const coordinator = createTaskCoordinator({
      isScanning: () => scanning,
      isOrganizing: () => organizing,
      isRating: () => rating,
      isAnswering: () => answering
    })

    scanning = true
    expect(coordinator.canRunRating()).toBe(false)
    expect(coordinator.canRunLook()).toBe(false)

    scanning = false
    organizing = true
    expect(coordinator.canRunAutoScan()).toBe(false)

    organizing = false
    rating = true
    expect(coordinator.hasMoreLookLater()).toBe(true)
    expect(coordinator.canRunEmbedding()).toBe(false)

    rating = false
    answering = true
    expect(coordinator.canRunEmbedding()).toBe(false)

    answering = false
    expect(coordinator.canRunDream()).toBe(true)
    expect(hasMoreLookLater(coordinator.snapshot())).toBe(false)
  })
})
