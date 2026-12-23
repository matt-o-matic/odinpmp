<script setup>
import { computed, onBeforeUnmount, ref } from 'vue';

import { clampSidebarWidth, readSidebarWidth, SIDEBAR_WIDTH, sidebarWidthForKey, writeSidebarWidth } from '../../lib/chat/sidebar-width.js';

// Odin Chat's frame: a slim header, the sidebar, and the open
// conversation beside it. On a phone the sidebar is the first screen; opening something
// (`paneOpen`) puts it in the sidebar's place, and the bottom bar stays. Members' Odin Chat and
// the guest view both use it. A conversation passes `fill`: the pane is then exactly the space
// left, and the conversation scrolls inside it above its message box.
//
// On wider screens the person resizes the sidebar by dragging its edge, or with the arrow keys
// on the edge; a double-click puts it back. The width stays on this device.
defineProps({
  fill: { default: false, type: Boolean },
  paneOpen: { default: false, type: Boolean },
});

const storage = typeof localStorage !== 'undefined' ? localStorage : null;
const viewport = () => (typeof window === 'undefined' ? Infinity : window.innerWidth);
const width = ref(clampSidebarWidth(readSidebarWidth(storage), viewport()));
const dragging = ref(false);
const bodyStyle = computed(() => ({ '--chat-sidebar-width': `${width.value}px` }));

let drag = null;

function setWidth(next, save = true) {
  width.value = clampSidebarWidth(next, viewport());
  if (save) writeSidebarWidth(storage, width.value);
}

function startDrag(event) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.currentTarget.setPointerCapture?.(event.pointerId);
  drag = { startWidth: width.value, startX: event.clientX };
  dragging.value = true;
}

function moveDrag(event) {
  if (!drag) return;
  setWidth(drag.startWidth + event.clientX - drag.startX, false);
}

function endDrag() {
  if (!drag) return;
  drag = null;
  dragging.value = false;
  writeSidebarWidth(storage, width.value);
}

function onKey(event) {
  const next = sidebarWidthForKey(event.key, width.value, viewport());
  if (next === null) return;
  event.preventDefault();
  setWidth(next);
}

onBeforeUnmount(endDrag);
</script>

<template>
  <div class="chat-layout" :class="{ 'chat-layout--fill': fill, 'chat-layout--pane-open': paneOpen, 'chat-layout--resizing': dragging }">
    <header class="chat-layout__header">
      <slot name="header" />
    </header>
    <div class="chat-layout__body" :style="bodyStyle">
      <aside id="chat-layout-sidebar" class="chat-layout__sidebar" aria-label="Chat sidebar">
        <slot name="sidebar" />
      </aside>
      <div
        class="chat-layout__resize"
        role="separator"
        tabindex="0"
        aria-label="Resize the sidebar"
        aria-controls="chat-layout-sidebar"
        aria-orientation="vertical"
        :aria-valuemin="SIDEBAR_WIDTH.min"
        :aria-valuemax="SIDEBAR_WIDTH.max"
        :aria-valuenow="width"
        data-testid="chat-sidebar-resize"
        @dblclick="setWidth(SIDEBAR_WIDTH.default)"
        @keydown="onKey"
        @lostpointercapture="endDrag"
        @pointercancel="endDrag"
        @pointerdown="startDrag"
        @pointermove="moveDrag"
        @pointerup="endDrag"
      ></div>
      <main id="main-content" class="chat-layout__main" tabindex="-1">
        <slot />
      </main>
    </div>
    <nav v-if="$slots.bottom" class="chat-layout__bottom" aria-label="Chat">
      <slot name="bottom" />
    </nav>
  </div>
</template>

<style scoped>
.chat-layout { display: grid; grid-template-rows: auto minmax(0, 1fr) auto; height: 100vh; height: 100dvh; background: var(--page); color: var(--ink); }
.chat-layout__header { min-width: 0; border-bottom: 1px solid var(--line); background: var(--surface); }
.chat-layout__body { position: relative; display: grid; grid-template-columns: var(--chat-sidebar-width, 16rem) minmax(0, 1fr); min-height: 0; }
.chat-layout__sidebar { min-width: 0; min-height: 0; overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; border-right: 1px solid var(--line); background: var(--surface); }
.chat-layout__main { display: grid; min-width: 0; min-height: 0; overflow-y: auto; outline: none; }
.chat-layout__bottom { display: none; }
.chat-layout--fill .chat-layout__main { grid-template-rows: minmax(0, 1fr); overflow: hidden; }

/* The handle sits over the sidebar's border, outside the grid, so it never takes a column. */
.chat-layout__resize { position: absolute; z-index: 2; top: 0; bottom: 0; left: calc(var(--chat-sidebar-width, 16rem) - 0.3rem); width: 0.6rem; cursor: col-resize; touch-action: none; }
.chat-layout__resize::after { position: absolute; top: 0; bottom: 0; left: calc(50% - 1px); width: 2px; background: transparent; content: ''; transition: background-color 120ms ease; }
.chat-layout__resize:hover::after,
.chat-layout--resizing .chat-layout__resize::after { background: var(--accent); }
.chat-layout__resize:focus-visible { outline: none; }
.chat-layout__resize:focus-visible::after { width: 4px; left: calc(50% - 2px); background: var(--accent); }
.chat-layout--resizing { cursor: col-resize; user-select: none; }

@media (max-width: 767.98px) {
  .chat-layout__body { grid-template-columns: minmax(0, 1fr); }
  .chat-layout__resize { display: none; }
  .chat-layout__sidebar { border-right: 0; }
  .chat-layout--pane-open .chat-layout__sidebar { display: none; }
  .chat-layout:not(.chat-layout--pane-open) .chat-layout__main { display: none; }
  .chat-layout__bottom { display: grid; grid-auto-columns: minmax(0, 1fr); grid-auto-flow: column; border-top: 1px solid var(--line); background: var(--surface); padding-bottom: env(safe-area-inset-bottom, 0); }
}

@media (prefers-reduced-motion: reduce) {
  .chat-layout__resize::after { transition: none; }
}
</style>
