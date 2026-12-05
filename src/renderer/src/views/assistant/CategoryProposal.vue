<template>
  <section class="category-proposal" aria-label="类目录提案" :aria-busy="busy">
    <template v-if="plan">
      <header class="category-proposal__head">
        <span class="category-proposal__title">
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path :d="headIcon" /></svg>
          <strong>{{ title }}</strong>
        </span>
        <div class="category-proposal__tail">
          <div v-if="plan.status === 'pending'" class="category-proposal__actions">
            <button type="button" :disabled="busy" @click="decide(true)">{{ plan.started ? '继续完成' : '确认' }}</button>
            <template v-if="!plan.started">
              <span class="category-proposal__sep" aria-hidden="true" />
              <button type="button" :disabled="busy" @click="decide(false)">取消</button>
            </template>
          </div>
          <svg v-else-if="plan.status === 'applied'" class="category-proposal__done" role="img" aria-label="已完成" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4.5 4.5L19 7" /></svg>
          <span v-else-if="plan.status === 'cancelled'" class="category-proposal__cancelled" role="img" aria-label="已取消">
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
            <span class="category-proposal__sr">已取消</span>
          </span>
        </div>
      </header>
      <small v-if="!plan.entries.length" class="category-proposal__empty">没有可用的目录名</small>
      <div v-else class="category-proposal__body" :class="{ 'category-proposal__body--copy': variant === 'copy' }">
        <div class="category-proposal__list nn-thin">
          <section v-for="group in groups" :key="group.parent">
            <h4 v-if="group.parent">{{ group.parent }}</h4>
            <ul>
              <li v-for="row in group.rows" :key="row.entry.path" class="category-proposal__chip" :class="{ 'category-proposal__destination': row.isCopy }">
                <svg v-if="row.isCopy" aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path :d="ICON.folder" /></svg>
                <span v-if="row.isCopy || row.parts.length > 1" class="category-proposal__path" :aria-label="row.entry.path">
                  <span v-for="(part, i) in row.parts" :key="i"><i v-if="i" aria-hidden="true">›</i>{{ part }}</span>
                </span>
                <span v-else>{{ row.label }}</span>
                <small v-if="!row.isCopy && row.entry.count">{{ row.entry.count }} 张</small>
              </li>
            </ul>
          </section>
        </div>
        <div v-if="plan.filingPreview" class="category-proposal__previews" role="img" :aria-label="plan.filingPreview.total + ' 张待复制图片'">
          <span v-for="(hash, i) in plan.filingPreview.hashes" :key="i" class="category-proposal__thumb">
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path :d="ICON.img" /></svg>
            <img v-if="hash" :key="hash" :src="thumbUrl(hash)" alt="" draggable="false" @error="hideMissing" />
          </span>
          <span v-if="plan.filingPreview.total > plan.filingPreview.hashes.length" class="category-proposal__more">+{{ plan.filingPreview.total - plan.filingPreview.hashes.length }}</span>
        </div>
      </div>
    </template>
    <span v-if="error" class="category-proposal__error" role="alert">{{ error }}</span>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { CategoryProposalVO } from '@shared/api'
import { thumbUrl } from '@/api/gallery'
import { ICON } from '@/theme/icons'
import { useFoldersStore } from '@/stores/folders'
import { groupProposalEntries, proposalTitle, resolveProposalVariant, type ProposalVariant } from '@/utils/categoryProposalModel'

const VARIANT_ICON: Record<ProposalVariant, string> = {
  plan: ICON.folders,
  create: ICON.folder,
  move: 'M5 12h14M13 6l6 6-6 6',
  copy: ICON.img
}

const props = defineProps<{ proposalId: number; messageId: number; previewRevision: number }>()
const folders = useFoldersStore()
const plan = ref<CategoryProposalVO | null>(null)
const variant = computed<ProposalVariant>(() => (plan.value ? resolveProposalVariant(plan.value) : 'create'))
const title = computed(() => proposalTitle(variant.value))
const headIcon = computed(() => VARIANT_ICON[variant.value])
const groups = computed(() => (plan.value ? groupProposalEntries(plan.value) : []))
const error = ref('')
const busy = ref(false)
function hideMissing(event: Event) {
  (event.currentTarget as HTMLImageElement).hidden = true
}
let revision = 0
async function load() {
  const version = ++revision
  const { proposalId, messageId } = props
  try {
    const result = await window.api.ai.categoryProposal(proposalId, messageId)
    if (version !== revision || props.proposalId !== proposalId || props.messageId !== messageId) return
    if (result.ok) { plan.value = result.data; error.value = '' }
    else { plan.value = null; error.value = result.message }
  } catch (err) {
    if (version === revision) error.value = err instanceof Error ? err.message : String(err)
  }
}
async function decide(apply: boolean) {
  if (busy.value) return
  busy.value = true
  try {
    const result = await window.api.ai.decideCategoryProposal(props.proposalId, props.messageId, apply)
    if (!result.ok) { await load(); error.value = result.message; return }
    revision++
    plan.value = result.data
    error.value = ''
    window.dispatchEvent(new CustomEvent('category-proposal-updated', { detail: props.proposalId }))
    if (apply) await folders.afterChange()
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally { busy.value = false }
}
const refresh = (event: Event) => { if ((event as CustomEvent<number>).detail === props.proposalId) void load() }
watch(() => [props.proposalId, props.messageId], () => { void load() }, { immediate: true })
watch(() => props.previewRevision, () => {
  if (plan.value && !plan.value.filingPreview) return
  plan.value?.filingPreview?.hashes.fill(null)
  void load()
})
onMounted(() => window.addEventListener('category-proposal-updated', refresh))
onUnmounted(() => window.removeEventListener('category-proposal-updated', refresh))
</script>

<style scoped lang="scss" src="./CategoryProposal.scss"></style>
