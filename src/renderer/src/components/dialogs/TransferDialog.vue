<template>
  <Transition name="nn-dlg">
    <div v-if="transfer.mode" class="transfer-dlg" @click="transfer.close()">
      <div class="transfer-dlg__frame nn-dlg-panel" role="dialog" aria-modal="true" :aria-label="title" @click.stop>
        <div class="transfer-dlg__card">
          <div class="transfer-dlg__head">
            <h2 class="transfer-dlg__title">{{ title }}</h2>
            <button class="transfer-dlg__close" type="button" aria-label="关闭" @click="transfer.close()">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M8.5 8.5l7 7M15.5 8.5l-7 7" /></svg>
            </button>
          </div>

          <span v-if="!transfer.roots" class="transfer-dlg__empty" role="status">正在读取目录…</span>
          <div class="transfer-dlg__group">
            <div class="transfer-dlg__group-title"><span class="transfer-dlg__dot transfer-dlg__dot--cat" aria-hidden="true" />类目录</div>
            <div class="transfer-dlg__list">
              <span v-if="categories.length === 0" class="transfer-dlg__empty">还没有类目录</span>
              <el-tree
                v-else
                class="transfer-dlg__tree"
                node-key="path"
                lazy
                :load="loadNodes"
                :props="treeProps"
                :indent="18"
                :icon="ChevronIcon"
                :default-expanded-keys="expandedKeys"
                :expand-on-click-node="false"
                @node-click="onNodeClick"
              >
                <template #default="{ data }">
                  <span
                    class="transfer-dlg__row"
                    :class="{
                      'transfer-dlg__row--on': transfer.picked.includes(data.path),
                      'transfer-dlg__row--locked': lockedOf(data)
                    }"
                    :role="isCopy ? 'checkbox' : 'radio'"
                    :aria-checked="transfer.picked.includes(data.path) ? 'true' : 'false'"
                    :aria-disabled="lockedOf(data) ? 'true' : undefined"
                  >
                    <span class="transfer-dlg__mark" :class="{ 'transfer-dlg__mark--box': isCopy }" aria-hidden="true">{{ transfer.picked.includes(data.path) ? '✓' : '' }}</span>
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--c-b-C25B85)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>
                    <span class="transfer-dlg__label">{{ data.label }}</span>
                    <span class="transfer-dlg__note">{{ noteOf(data) }}</span>
                  </span>
                </template>
              </el-tree>
            </div>
          </div>

          <button
            v-if="transfer.showCleanupOption"
            class="transfer-dlg__cleanup"
            :class="{ 'transfer-dlg__cleanup--on': transfer.cleanupSource }"
            type="button"
            role="checkbox"
            :aria-checked="transfer.cleanupSource ? 'true' : 'false'"
            @click="transfer.setCleanupSource(!transfer.cleanupSource)"
          >
            <span class="transfer-dlg__mark transfer-dlg__mark--box" aria-hidden="true">{{ transfer.cleanupSource ? '✓' : '' }}</span>
            <span class="transfer-dlg__cleanup-label">归档后清理源图（进回收站）</span>
          </button>

          <button
            class="transfer-dlg__confirm"
            :class="{ 'transfer-dlg__confirm--ready': ready }"
            type="button"
            :disabled="!ready || transfer.busy"
            @click="transfer.confirm()"
          >
            {{ confirmLabel }}
          </button>
        </div>
      </div>
    </div>
  </Transition>
</template>

<script lang="ts" src="./TransferDialog.ts"></script>
<style lang="scss" scoped src="./TransferDialog.scss"></style>
