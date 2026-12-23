<script setup>
import { autoUpdate, computePosition, flip, inline, offset, shift } from '@floating-ui/dom';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useRoute } from 'vue-router';

import { authSession } from '../../lib/auth/index.js';
import { downloadFile, fileSource } from '../../lib/projects/file-actions.js';
import { fileErrorMessage } from '../../lib/projects/project-files.js';
import FilePreviewDialog from './FilePreviewDialog.vue';
import OpenOfficeButton from './OpenOfficeButton.vue';

// One toolbar for the page. The source belongs to the actual link or card,
// including when a project file is shared inside a direct message.
const route = useRoute();
const anchor = shallowRef(null);
const source = shallowRef(null);
const panel = ref(null);
const preview = shallowRef(null);
const busy = ref(false);
const error = ref('');
const parent = computed(() => anchor.value?.closest('dialog[open]') ?? document.body);
let timer;
let stopPosition;

function hide() {
  clearTimeout(timer);
  stopPosition?.();
  stopPosition = null;
  anchor.value = null;
  source.value = null;
}

function later() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    const focused = document.activeElement;
    if (anchor.value?.contains(focused) || panel.value?.contains(focused)) return;
    if (matchMedia('(any-hover: hover)').matches && (anchor.value?.matches(':hover') || panel.value?.matches(':hover'))) return;
    hide();
  }, 220);
}

async function show(target) {
  clearTimeout(timer);
  if (anchor.value === target && source.value === fileSource(target)) return;
  hide();
  error.value = '';
  source.value = fileSource(target);
  anchor.value = target;
  await nextTick();
  const toolbar = panel.value;
  if (!toolbar || target !== anchor.value) return;
  toolbar.showPopover?.();
  stopPosition = autoUpdate(target, toolbar, async () => {
    if (!target.isConnected || !fileSource(target)) return hide();
    const { x, y } = await computePosition(target, toolbar, {
      strategy: 'fixed', placement: 'top-start', middleware: [inline(), offset(4), flip(), shift({ padding: 8 })],
    });
    Object.assign(toolbar.style, { left: x + 'px', top: y + 'px', visibility: 'visible' });
  });
}

function targetOf(element) {
  for (let el = element; el; el = el.parentElement) if (fileSource(el)) return el;
  return null;
}

function enter(event) {
  if (event.pointerType === 'touch' || preview.value) return;
  const element = event.target;
  if (panel.value?.contains(element)) return clearTimeout(timer);
  if (event.type === 'focusin' && element.closest('dialog:modal') !== anchor.value?.closest('dialog:modal')) hide();
  if (event.type === 'pointerover' && !matchMedia('(any-hover: hover)').matches) return;
  const target = targetOf(element);
  if (target) void show(target);
  else if (anchor.value) later();
}

function leave(event) {
  if (anchor.value && (anchor.value.contains(event.target) || panel.value?.contains(event.target))) later();
}

function keydown(event) {
  if (!panel.value || !anchor.value) return;
  if (!anchor.value.contains(event.target) && !panel.value.contains(event.target)) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    if (panel.value.contains(event.target)) anchor.value?.focus();
    hide();
  } else if (event.key === 'Tab' && !event.shiftKey && anchor.value.contains(event.target)) {
    event.preventDefault();
    panel.value.querySelector('button')?.focus();
  }
}

function openPreview() {
  preview.value = source.value;
  anchor.value?.focus({ preventScroll: true });
  hide();
}

async function download() {
  const selected = preview.value ?? source.value;
  busy.value = true;
  error.value = '';
  try {
    await downloadFile(selected);
  } catch (err) {
    if (selected === (preview.value ?? source.value)) error.value = fileErrorMessage(err, 'Unable to download this file.');
  } finally {
    busy.value = false;
  }
}

function tapped(event) {
  const button = event.target.closest?.('.message-file-actions');
  if (button && fileSource(button)) void show(button);
  else if (!panel.value?.contains(event.target)) hide();
}

const events = { pointerover: enter, pointerout: leave, focusin: enter, focusout: leave, click: tapped, keydown };
onMounted(() => {
  for (const [type, fn] of Object.entries(events)) document.addEventListener(type, fn, true);
});
onBeforeUnmount(() => {
  hide();
  for (const [type, fn] of Object.entries(events)) document.removeEventListener(type, fn, true);
});
watch([() => route.fullPath, () => authSession.state.currentUser?.id, () => authSession.state.currentUser?.tenantId], () => {
  hide();
  preview.value = null;
});
</script>

<template>
  <Teleport v-if="source" :to="parent">
    <div ref="panel" class="file-actions" role="group" popover="manual" :aria-label="'Actions for ' + source.file.fileName">
      <button type="button" @click="openPreview"><i class="bi bi-eye" aria-hidden="true"></i> Preview</button>
      <button type="button" :disabled="busy" @click="download"><i class="bi bi-download" aria-hidden="true"></i> Download</button>
      <OpenOfficeButton :key="source.file.id" :source="source" />
      <span v-if="error" role="alert">{{ error }}</span>
    </div>
  </Teleport>
  <FilePreviewDialog v-if="preview" v-bind="preview" open :busy="busy" :download-error="error" @download="download" @close="preview = null" />
</template>

<style scoped>
:global(.message-file-actions) { display: none; }
@media (hover: none), (pointer: coarse) {
  :global(.message-file-actions) { display: inline-grid; place-items: center; min-height: 2.75rem; min-width: 2.75rem; margin-inline: .2rem; background: var(--surface-soft); border: 1px solid var(--line); border-radius: .5rem; color: var(--accent); vertical-align: middle; }
}
.file-actions { position: fixed; inset: auto; margin: 0; visibility: hidden; display: flex; flex-wrap: wrap; align-items: center; max-width: calc(100vw - 1rem); width: max-content; padding: .25rem; gap: .15rem; color: var(--ink); background: var(--surface); box-shadow: 0 5px 20px #09193426; border: 1px solid var(--line-strong); border-radius: .65rem; z-index: 1100; }
.file-actions :deep(button) { display: inline-flex; gap: .45rem; align-items: center; justify-content: center; min-height: 2.65rem; flex: auto; padding: .4rem .65rem; border: 0; border-radius: .4rem; color: var(--ink); font: inherit; font-size: .88rem; font-weight: 600; letter-spacing: normal; text-transform: none; background: transparent; }
.file-actions :deep(button:hover), .file-actions :deep(button:focus-visible) { color: var(--accent); background: var(--surface-tint); }
.file-actions :deep(i) { color: var(--accent); font-size: 1rem; }
.file-actions span[role="alert"] { flex-basis: 100%; font-size: .85rem; }
</style>
