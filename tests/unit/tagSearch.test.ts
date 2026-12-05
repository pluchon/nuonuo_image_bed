import { describe, expect, it } from 'vitest'
import { filterTagsByQuery, matchesTagQuery } from '../../src/renderer/src/utils/tagSearch'

interface MockTag {
  id: number
  name: string
  count: number
}

const SAMPLE_TAGS: MockTag[] = [
  { id: 1, name: '星空背景', count: 20 },
  { id: 2, name: '粉发', count: 16 },
  { id: 3, name: '绿发', count: 12 },
  { id: 4, name: '崩坏：星穹铁道', count: 10 },
  { id: 5, name: '东方Project', count: 8 },
  { id: 6, name: '长发', count: 7 },
  { id: 7, name: '女仆', count: 5 },
  { id: 8, name: 'xingkong 测试', count: 2 }
]

describe('tagSearch', () => {
  it('空查询或纯空格返回原始标签列表', () => {
    expect(filterTagsByQuery(SAMPLE_TAGS, '')).toEqual(SAMPLE_TAGS)
    expect(filterTagsByQuery(SAMPLE_TAGS, '   ')).toEqual(SAMPLE_TAGS)
  })

  it('支持中文直接匹配与英文大小写不敏感匹配', () => {
    expect(filterTagsByQuery(SAMPLE_TAGS, '星穹').map((t) => t.id)).toEqual([4])
    expect(filterTagsByQuery(SAMPLE_TAGS, 'project').map((t) => t.id)).toEqual([5])
  })

  it('支持全拼、空格分词拼音、首字母简拼及 ü->v 转换', () => {
    expect(filterTagsByQuery(SAMPLE_TAGS, 'fenfa').map((t) => t.id)).toEqual([2])
    expect(filterTagsByQuery(SAMPLE_TAGS, 'xing kong').map((t) => t.id)).toEqual([8, 1])
    expect(filterTagsByQuery(SAMPLE_TAGS, 'bhxqtd').map((t) => t.id)).toEqual([4])
    expect(filterTagsByQuery(SAMPLE_TAGS, 'lvfa').map((t) => t.id)).toEqual([3])
    expect(filterTagsByQuery(SAMPLE_TAGS, 'nvpu').map((t) => t.id)).toEqual([7])
  })

  it('支持多音字与中英混输匹配', () => {
    expect(matchesTagQuery('长发', 'changfa')).toBe(true)
    expect(matchesTagQuery('长发', 'zhangfa')).toBe(true)
    expect(matchesTagQuery('东方Project', 'dfpr')).toBe(true)
    expect(matchesTagQuery('崩坏：星穹铁道', '星qiong')).toBe(true)
  })

  it('按原文前缀 > 原文子串 > 拼音匹配分级排序并保留同级相对顺序', () => {
    const result = filterTagsByQuery(SAMPLE_TAGS, 'xingkong')
    expect(result.map((t) => t.id)).toEqual([8, 1])
  })
})
