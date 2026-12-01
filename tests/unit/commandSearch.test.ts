import { describe, expect, it } from 'vitest'
import { filterCommands, scoreCommand, type CommandItem } from '../../src/renderer/src/utils/commandSearch'

const noop = (): void => undefined

function item(
  id: string,
  group: CommandItem['group'],
  label: string,
  keywords?: string[]
): CommandItem {
  return { id, group, label, keywords, run: noop }
}

describe('命令面板检索引擎', () => {
  it('评分严格满足：精确 > 前缀 > 连续子串 > 离散字符顺序', () => {
    const exact = scoreCommand('标签', { label: '标签' })
    const prefix = scoreCommand('标签', { label: '标签管理' })
    const substring = scoreCommand('标签', { label: '还没打标签' })
    const fuzzy = scoreCommand('标理', { label: '标签管理' })
    const miss = scoreCommand('标理', { label: '全部图片' })

    expect(exact).toBeGreaterThan(prefix)
    expect(prefix).toBeGreaterThan(substring)
    expect(substring).toBeGreaterThan(fuzzy)
    expect(fuzzy).toBeGreaterThan(0)
    expect(miss).toBe(0)
  })

  it('大小写不敏感并支持同时匹配 label 与 keywords', () => {
    const byLabel = scoreCommand('r-18', { label: 'R-18 图' })
    const byKeyword = scoreCommand('DARK', { label: '切换深色外观', keywords: ['dark', 'theme'] })
    const byKeywordPrefix = scoreCommand('set', { label: '打开设置', keywords: ['settings', 'config'] })

    expect(byLabel).toBeGreaterThan(0)
    expect(byKeyword).toBeGreaterThan(0)
    expect(byKeywordPrefix).toBeGreaterThan(0)
  })

  it('同等级下 label 命中优先于 keyword 命中，但高一档 keyword 命中仍高于低一档 label 命中', () => {
    const labelPrefix = scoreCommand('scan', { label: 'scan all' })
    const kwPrefix = scoreCommand('scan', { label: '重新扫描', keywords: ['scan all'] })
    expect(labelPrefix).toBeGreaterThan(kwPrefix)

    const labelFuzzy = scoreCommand('ab', { label: 'axxxb' })
    const kwExact = scoreCommand('ab', { label: '其他命令', keywords: ['ab'] })
    expect(kwExact).toBeGreaterThan(labelFuzzy)
  })

  it('filterCommands 按评分降序排列并尊重 limit', () => {
    const items = [
      item('fuzzy', '视图', '全部图片与标签'),
      item('sub', '标签', '未打标签'),
      item('prefix', '视图', '标签管理'),
      item('exact', '标签', '标签'),
      item('miss', '操作', '打开设置')
    ]

    const all = filterCommands(items, '标签')
    expect(all.map((x) => x.id)).toEqual(['exact', 'prefix', 'sub', 'fuzzy'])

    const limited = filterCommands(items, '标签', 2)
    expect(limited.map((x) => x.id)).toEqual(['exact', 'prefix'])
  })

  it('离散字符必须按顺序出现，倒序不命中', () => {
    const items = [item('v1', '视图', '全部图片')]
    expect(filterCommands(items, '全图').map((x) => x.id)).toEqual(['v1'])
    expect(filterCommands(items, '图全')).toEqual([])
  })

  it('空查询按分组顺序返回常用项前 N 条', () => {
    const items = [
      item('op1', '操作', '打开设置'),
      item('tag1', '标签', '风景'),
      item('view1', '视图', '全部图片'),
      item('chat1', '对话', '整理思路'),
      item('dir1', '目录', '壁纸'),
      item('view2', '视图', '最近导入')
    ]

    const emptyAll = filterCommands(items, '   ')
    expect(emptyAll.map((x) => x.id)).toEqual(['view1', 'view2', 'dir1', 'tag1', 'chat1', 'op1'])

    const emptyTop3 = filterCommands(items, '', 3)
    expect(emptyTop3.map((x) => x.id)).toEqual(['view1', 'view2', 'dir1'])

    expect(filterCommands(items, '', 0)).toEqual([])
  })
})
