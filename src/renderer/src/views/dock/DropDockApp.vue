<template>
  <div
    class="dock-root"
    :class="{
      'dock-root--drag': phase === 'drag',
      'dock-root--busy': phase === 'ingesting',
      'dock-root--done': phase === 'done',
      'dock-root--moving': isMoving
    }"
    @dragenter="onDragEnter"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <button
      v-if="themeReady"
      type="button"
      class="dock-card"
      aria-label="打开暂存箱"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @contextmenu.prevent
    >
      <img class="dock-card__art" :src="dockInboxArt" alt="" draggable="false" />

      <span v-if="phase === 'ingesting'" class="dock-card__badge dock-card__badge--busy" aria-hidden="true">
        <svg class="dock-card__arc" width="18" height="18" viewBox="0 0 24 24" fill="none">
          <circle
            class="dock-card__arc-track"
            cx="12"
            cy="12"
            r="8.5"
            stroke="currentColor"
            stroke-width="2.2"
          />
          <circle
            class="dock-card__arc-fill"
            :class="{ 'dock-card__arc-fill--indeterminate': progressRatio === null }"
            cx="12"
            cy="12"
            r="8.5"
            stroke="currentColor"
            stroke-width="2.4"
            stroke-linecap="round"
            :stroke-dasharray="arcCircumference"
            :stroke-dashoffset="arcOffset"
          />
        </svg>
      </span>

      <span v-else-if="phase === 'done'" class="dock-card__badge dock-card__badge--done" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.8" stroke-opacity="0.35" />
          <path
            d="M8.2 12.4l2.7 2.7 5-5.4"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </span>
    </button>
  </div>
</template>

<script lang="ts" src="./DropDockApp.ts"></script>
<style lang="scss" scoped src="./DropDockApp.scss"></style>
