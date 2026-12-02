import type { AutoSnapshotVO, DataInfoVO, RestoreBackupDTO } from '@shared/api'
import { RANGE_LIMITS, type AiCredentialKey, type AppSettings } from '@shared/settings'
import type { SettingsTab } from '@/stores/settings'
import { formatBytes } from './useSettingsBackup'

export type BoolKey = 'glass' | 'groupByMonth' | 'autostart' | 'confirmDelete' | 'r18Blur' | 'autoScan' | 'watchChanges'
export type RangeKey = 'backgroundDim' | 'panelClarity' | 'glassBlur'

interface Opt {
  value: string
  label: string
}

export type SettingRow =
  | { type: 'toggle'; label: string; key: BoolKey }
  | { type: 'seg'; label: string; value: string; opts: Opt[]; pick: (v: string) => void }
  | { type: 'swatch'; label: string }
  | { type: 'bgs'; label: string }
  | { type: 'range'; label: string; key: RangeKey; min: number; max: number; unit: string }
  | { type: 'chips'; label: string }
  | { type: 'path'; label: string; path: string; btn?: string; run?: () => void }
  | { type: 'credential'; label: string; key: AiCredentialKey }
  | { type: 'value'; label: string; value: string; btn?: string; run?: () => void }
  | { type: 'actions'; label: string; secondary?: { label: string; run: () => void }; primary: { label: string; run: () => void } }
  | { type: 'update'; label: string }
  | { type: 'kbd'; label: string; keys: string[] }

export interface SettingGroup {
  title: string
  rows: SettingRow[]
}

// 左侧分类：名称和图标（照原型）
export const TABS: Array<{ key: SettingsTab; label: string; icon: string }> = [
  { key: 'look', label: '外观', icon: 'M12 3a9 9 0 1 0 0 18c1.1 0 1.5-.8 1.5-1.5 0-.9-.6-1.3-.6-2.1 0-.8.7-1.4 1.6-1.4H17a4 4 0 0 0 4-4c0-5-4-9-9-9zM7.5 11h.01M10 7.5h.01M15 7.5h.01' },
  { key: 'general', label: '常规', icon: 'M4 6h16M4 12h16M4 18h16M8 4v4M16 10v4M10 16v4' },
  { key: 'library', label: '图库', icon: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' },
  { key: 'ai', label: 'AI', icon: 'M11 3l2.2 5.8L19 11l-5.8 2.2L11 19l-2.2-5.8L3 11l5.8-2.2L11 3zM19 3v4m-2-2h4m-2 11v5m-2.5-2.5h5' },
  { key: 'data', label: '数据与缓存', icon: 'M5 6c0-1.7 3.1-3 7-3s7 1.3 7 3-3.1 3-7 3-7-1.3-7-3zM5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3' },
  { key: 'keys', label: '快捷键', icon: 'M3 7h18v10H3zM7 11h.01M11 11h.01M15 11h.01M8 14h8' },
  { key: 'about', label: '关于', icon: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 8h.01' }
]

const seg = (label: string, value: string, opts: Array<[string, string]>, pick: (v: string) => void): SettingRow => ({
  type: 'seg',
  label,
  value,
  opts: opts.map(([val, text]) => ({ value: val, label: text })),
  pick
})

const kbd = (label: string, keys: string[]): SettingRow => ({ type: 'kbd', label, keys })

export interface BuildGroupsParams {
  tab: SettingsTab
  values: AppSettings
  hasBg: boolean
  info: DataInfoVO | null
  latestSnapshot: AutoSnapshotVO | null
  totalImages: number
  save: (patch: Partial<AppSettings>) => void
  onOpenData: () => void
  onClean: () => Promise<void>
  onBackup: () => Promise<void>
  askRestore: (dto: RestoreBackupDTO) => void
  openDuplicates: () => void
}

export function buildSettingsGroups(p: BuildGroupsParams): SettingGroup[] {
  const s = p.values
  switch (p.tab) {
    case 'look':
      return [
        {
          title: '主题',
          rows: [
            seg('外观模式', s.appearance, [['light', '浅色'], ['dark', '深色'], ['system', '跟随系统']], (x) => p.save({ appearance: x as AppSettings['appearance'] })),
            { type: 'swatch', label: '主题色' }
          ]
        },
        {
          title: '背景',
          rows: [
            { type: 'bgs', label: '' },
            ...(p.hasBg ? [{ type: 'range', label: '背景淡化', key: 'backgroundDim', min: RANGE_LIMITS.backgroundDim[0], max: RANGE_LIMITS.backgroundDim[1], unit: '%' } as SettingRow] : []),
            { type: 'toggle', label: '磨砂玻璃', key: 'glass' },
            { type: 'range', label: '组件透明度', key: 'panelClarity', min: RANGE_LIMITS.panelClarity[0], max: RANGE_LIMITS.panelClarity[1], unit: '%' },
            ...(s.glass ? [{ type: 'range', label: '模糊程度', key: 'glassBlur', min: RANGE_LIMITS.glassBlur[0], max: RANGE_LIMITS.glassBlur[1], unit: 'px' } as SettingRow] : [])
          ]
        },
        { title: '图片网格', rows: [{ type: 'toggle', label: '按月份分组', key: 'groupByMonth' }] }
      ]
    case 'general':
      return [
        {
          title: '启动与关闭',
          rows: [
            { type: 'toggle', label: '开机自动启动', key: 'autostart' },
            seg('关闭窗口时', s.closeAction, [['quit', '退出应用'], ['tray', '最小化到托盘']], (x) => p.save({ closeAction: x as AppSettings['closeAction'] }))
          ]
        },
        {
          title: '图片操作',
          rows: [
            { type: 'toggle', label: '删除前确认', key: 'confirmDelete' },
            { type: 'toggle', label: 'R-18 缩略图模糊', key: 'r18Blur' },
            seg('默认排序', s.defaultSort, [['new', '最近导入'], ['taken', '拍摄时间'], ['name', '名称']], (x) => p.save({ defaultSort: x as AppSettings['defaultSort'] }))
          ]
        }
      ]
    case 'library':
      return [
        {
          title: '扫描',
          rows: [
            { type: 'toggle', label: '启动时自动扫描', key: 'autoScan' },
            { type: 'toggle', label: '实时监听文件变化', key: 'watchChanges' },
            { type: 'chips', label: '扫描的格式' },
            seg('跳过小图', s.skipSmall, [['none', '不跳过'], ['10', '小于 10 KB'], ['50', '小于 50 KB']], (x) => p.save({ skipSmall: x as AppSettings['skipSmall'] }))
          ]
        },
        {
          title: '位置',
          rows: [{ type: 'path', label: '类目录保存的位置', path: p.info?.categoryHome ?? '' }]
        }
      ]
    case 'ai':
      return [{ title: '阿里云', rows: [{ type: 'credential', label: '百炼 API Key', key: 'dashscopeApiKey' }] }]
    case 'data':
      return [
        { title: '存储位置', rows: [{ type: 'path', label: '数据文件夹', path: p.info?.dataDir ?? '', btn: '打开', run: p.onOpenData }] },
        {
          title: '缓存',
          rows: [
            {
              type: 'value',
              label: '缩略图缓存',
              value: p.info ? formatBytes(p.info.cacheBytes) : '…',
              ...(p.info && p.info.cacheBytes > 0 ? { btn: '清理', run: () => void p.onClean() } : {})
            },
            { type: 'value', label: '重复图片', value: '', btn: '检查…', run: p.openDuplicates }
          ]
        },
        {
          title: '备份',
          rows: [
            { type: 'value', label: '图库数据', value: '', btn: '导出备份…', run: () => void p.onBackup() },
            {
              type: 'actions',
              label: '恢复备份',
              ...(p.latestSnapshot
                ? {
                    secondary: {
                      label: '恢复最近快照',
                      run: () => p.askRestore({ kind: 'snapshot', name: p.latestSnapshot!.name })
                    }
                  }
                : {}),
              primary: { label: '从文件恢复…', run: () => p.askRestore({ kind: 'pick' }) }
            }
          ]
        }
      ]
    case 'keys':
      return [
        {
          title: '浏览与选择',
          rows: [
            kbd('打开大图', ['Enter']),
            kbd('快速预览', ['空格']),
            kbd('第一张 / 最后一张', ['Home', 'End']),
            kbd('命令面板', ['Ctrl', 'K']),
            kbd('搜索', ['Ctrl', 'F']),
            kbd('上一张 / 下一张', ['←', '→']),
            kbd('上一行 / 下一行', ['↑', '↓']),
            kbd('多选', ['Ctrl', '点击']),
            kbd('连续选择', ['Shift', '点击']),
            kbd('全选', ['Ctrl', 'A']),
            kbd('复制图片', ['Ctrl', 'C']),
            kbd('删除', ['Delete']),
            kbd('AI 建议全部采用 / 不要', ['A', 'X']),
            kbd('缩略图大小', ['Ctrl', '滚轮']),
            kbd('大图缩放', ['Ctrl', '滚轮']),
            kbd('大图放大 / 缩小', ['+', '−']),
            kbd('适应窗口 / 原始大小', ['0', '1']),
            kbd('切换原始大小', ['双击大图']),
            kbd('大图复制', ['Ctrl', 'C']),
            kbd('大图删除', ['Delete']),
            kbd('大图切 R-18', ['R']),
            kbd('关闭弹窗', ['Esc'])
          ]
        }
      ]
    case 'about':
      return [
        { title: '版本', rows: [{ type: 'update', label: '当前版本' }] },
        { title: '统计', rows: [{ type: 'value', label: '图片总数', value: `${p.totalImages.toLocaleString('en-US')} 张` }] }
      ]
  }
  return []
}
