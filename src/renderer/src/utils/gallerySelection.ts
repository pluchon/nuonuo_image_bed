// 一次最多选多少张
export const MAX_SELECTION = 200

export type GroupSelectionState = 'none' | 'partial' | 'all'

export interface GroupToggleResult {
  selected: number[]
  primary: number | null
  exceededLimit: boolean
  mode: 'select' | 'deselect'
}

// 计算分组勾选态：单选模式不亮；超过上限的分组达到上限即视为全选
export function getGroupSelectionState(
  ids: readonly number[],
  selectedSet: ReadonlySet<number>,
  multi: boolean,
  maxSelection = MAX_SELECTION
): GroupSelectionState {
  if (!multi || ids.length === 0 || selectedSet.size === 0 || maxSelection <= 0) {
    return 'none'
  }
  const target = Math.min(ids.length, maxSelection)
  let selectedCount = 0
  for (let i = 0; i < ids.length; i++) {
    if (selectedSet.has(ids[i])) {
      selectedCount += 1
      if (selectedCount >= target) {
        return 'all'
      }
      if (selectedSet.size < target) {
        return 'partial'
      }
    } else if (selectedCount > 0 && selectedCount + (ids.length - 1 - i) < target) {
      return 'partial'
    }
  }
  if (selectedCount >= target) {
    return 'all'
  }
  return selectedCount > 0 ? 'partial' : 'none'
}

export function areAllGroupIdsSelected(
  ids: readonly number[],
  selectedSet: ReadonlySet<number>,
  multi: boolean,
  maxSelection = MAX_SELECTION
): boolean {
  return getGroupSelectionState(ids, selectedSet, multi, maxSelection) === 'all'
}

// 计算点击分组圆圈后的目标选中状态（全选时取消本组，未满时合入本组并受上限约束）
export function computeGroupToggle(
  ids: readonly number[],
  currentSelected: readonly number[],
  currentPrimary: number | null,
  multi: boolean,
  maxSelection = MAX_SELECTION
): GroupToggleResult | null {
  if (ids.length === 0) {
    return null
  }
  const state = getGroupSelectionState(ids, new Set(currentSelected), multi, maxSelection)
  if (state === 'all') {
    const idSet = new Set(ids)
    const rest = currentSelected.filter((id) => !idSet.has(id))
    if (rest.length === 0) {
      return {
        selected: [ids[0]],
        primary: ids[0],
        exceededLimit: false,
        mode: 'deselect'
      }
    }
    const restSet = new Set(rest)
    return {
      selected: rest,
      primary: currentPrimary !== null && restSet.has(currentPrimary) ? currentPrimary : rest[0],
      exceededLimit: false,
      mode: 'deselect'
    }
  }

  const seen = new Set<number>(multi ? currentSelected : [])
  const merged: number[] = [...seen]
  let exceededLimit = merged.length > maxSelection
  for (const id of ids) {
    if (seen.has(id)) {
      continue
    }
    if (merged.length >= maxSelection) {
      exceededLimit = true
      break
    }
    seen.add(id)
    merged.push(id)
  }
  const selected = exceededLimit ? merged.slice(0, maxSelection) : merged
  const primary = selected.includes(ids[0]) ? ids[0] : (selected[0] ?? null)
  return {
    selected,
    primary,
    exceededLimit,
    mode: 'select'
  }
}
