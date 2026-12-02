<template>
  <div class="look" data-look-pop>
    <button
      ref="pillRef"
      class="look__pill"
      :class="{
        'look__pill--open': look.open,
        'look__pill--ready': pillReady,
        'look__pill--waiting': pillWaiting
      }"
      type="button"
      :aria-expanded="pillReady ? org.dialog === 'plan' : look.open"
      aria-haspopup="dialog"
      @click="onPillClick"
    >
      <svg :class="{ look__spinner: isWorking }" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true">
        <defs>
          <linearGradient id="nnStarPill" x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
            <stop offset="0" stop-color="#5B8DEF" />
            <stop offset="0.55" style="stop-color: var(--a)" />
            <stop offset="1" stop-color="#E07BA5" />
          </linearGradient>
        </defs>
        <path :d="starPath" fill="url(#nnStarPill)" />
      </svg>
      <span>{{ pillLabel }}</span>
      <span v-if="pillBadge !== null" class="look__badge">{{ pillBadge }}</span>
      <span v-if="pillReady" class="look__dot" aria-hidden="true" />
    </button>

    <!-- 统一队列与整理卡片 -->
    <Transition name="nn-pop">
      <div v-if="look.open" class="look__card" role="dialog" aria-label="诺诺整理">
        <span class="look__caret" aria-hidden="true" />
        <div class="look__head">
          <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
            <defs>
              <linearGradient id="nnStarCard" x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
                <stop offset="0" stop-color="#5B8DEF" />
                <stop offset="0.55" style="stop-color: var(--a)" />
                <stop offset="1" stop-color="#E07BA5" />
              </linearGradient>
            </defs>
            <path :d="starPath" fill="url(#nnStarCard)" />
          </svg>
          <span class="look__title">诺诺整理</span>
          <span class="look__badge">{{ look.count }}</span>

          <div class="look__actions">
            <template v-if="isIdle">
              <button
                class="look__act"
                :class="{ 'look__act--waiting': organizeWaiting }"
                type="button"
                @click="onClickOrganize"
              >
                一键整理
              </button>
              <span class="look__sep" aria-hidden="true" />
              <button
                class="look__act"
                :class="{ 'look__act--waiting': reorganizeWaiting }"
                type="button"
                @click="onClickReorganize"
              >
                重新整理
              </button>
              <template v-if="look.canCancel">
                <span class="look__sep" aria-hidden="true" />
                <button class="look__act look__act--danger look__cancel" type="button" @click="onCancelAll">
                  取消全部
                </button>
              </template>
            </template>
            <template v-else>
              <template v-if="org.phase === 'LOOKING' && org.earlyPlanReady">
                <button class="look__act look__act--accent" type="button" :disabled="org.busy" @click="onPlanNow">
                  先出方案
                </button>
                <span class="look__sep" aria-hidden="true" />
              </template>
              <button class="look__act look__act--danger look__cancel" type="button" :disabled="org.busy" @click="onCancelAll">
                取消全部
              </button>
            </template>
          </div>
        </div>

        <span class="look__rule" aria-hidden="true" />

        <div class="look__list nn-thin">
          <div v-if="!look.rows.length" class="look__empty">
            <NonoArt pose="empty" size="small" />
          </div>
          <div v-for="r in look.rows" :key="r.jobId" class="look__row">
            <span class="look__thumb" :style="{ backgroundImage: `url(&quot;${thumbUrl(r.hash)}&quot;)` }" aria-hidden="true" />
            <span class="look__name-wrap">
              <span class="look__name">{{ r.name }}</span>
              <span v-if="r.error" class="look__err">{{ r.error }}</span>
            </span>
            <span v-if="r.state === 'RUNNING'" class="look__run nn-shine">看图中</span>
            <span v-else-if="r.state === 'BATCH'" class="look__wait">{{ look.needsApiKey ? '批处理待配置密钥' : '云端批处理中' }}</span>
            <span v-else-if="r.state === 'QUEUED'" class="look__wait">{{ look.needsApiKey ? '等待配置密钥' : '待提交' }}</span>
            <button v-else class="look__retry" type="button" aria-label="重试" @click="look.retry(r.jobId)">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" /></svg>
            </button>
          </div>
        </div>

        <div v-if="restCount > 0" class="look__more">
          还有 {{ restCount.toLocaleString('zh-CN') }} 张待处理
        </div>
      </div>
    </Transition>
  </div>
  <Teleport to="body">
    <OrganizeDialog />
    <ReorganizeDialog />
  </Teleport>
</template>

<script lang="ts" src="./LookCapsule.ts"></script>
<style lang="scss" scoped src="./LookCapsule.scss"></style>
