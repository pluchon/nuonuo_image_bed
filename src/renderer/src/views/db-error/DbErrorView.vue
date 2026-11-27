<template>
  <div class="db-error">
    <section class="db-error__box" role="alertdialog" :aria-label="title">
      <NonoArt pose="error" />
      <h1 class="db-error__title">{{ title }}</h1>
      <div class="db-error__actions">
        <button class="db-error__retry" type="button" :disabled="busy" @click="onRetry">重试</button>
        <div v-if="isBroken" class="db-error__restore">
          <template v-if="latestSnapshot">
            <button
              class="db-error__link"
              type="button"
              :disabled="busy"
              @click="askRestore({ kind: 'snapshot', name: latestSnapshot.name })"
            >恢复最近快照</button>
            <span class="db-error__sep" aria-hidden="true" />
          </template>
          <button
            class="db-error__link"
            type="button"
            :disabled="busy"
            @click="askRestore({ kind: 'pick' })"
          >从备份恢复…</button>
        </div>
      </div>
    </section>
    <ConfirmDialog
      :open="!!restoreAsk"
      title="用备份替换当前图库数据？"
      ok-label="恢复"
      no-label="先不恢复"
      :busy="restoreBusy"
      icon="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5"
      @ok="confirmRestore"
      @cancel="cancelRestore"
    />
    <AppToast />
  </div>
</template>

<script lang="ts" src="./DbErrorView.ts"></script>
<style lang="scss" scoped src="./DbErrorView.scss"></style>
