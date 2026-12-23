<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { officeBytes, officeExtension } from '../../lib/projects/file-actions.js';

const props = defineProps({ source: { type: Object, required: true } });
const emit = defineEmits(['fallback']);
const format = officeExtension(props.source.file);
const container = ref(null);
const index = ref(0);
const count = ref(0);
const ready = ref(false);
const unit = format === 'pptx' ? 'slide' : 'page';
const controller = new AbortController();
let viewer;

function changed(current, total) {
  index.value = current;
  count.value = total;
}

function fallback() {
  if (!controller.signal.aborted) emit('fallback');
}

async function step(delta) {
  try {
    if (format === 'pptx') await viewer.goToSlide(index.value + delta);
    else await viewer.goToPage(index.value + delta);
    if (container.value) container.value.scrollTop = 0;
  } catch {
    fallback();
  }
}

onMounted(async () => {
  const options = {
    // Parsing always runs in a worker. Painting there also needs an offscreen canvas.
    mode: typeof globalThis.OffscreenCanvas?.prototype?.transferToImageBitmap === 'function' ? 'worker' : 'main',
    enableHyperlinks: false, enableMediaPlayback: false, fonts: [],
    onPageChange: changed, onSlideChange: changed, onError: fallback,
    resourceLimits: { maxArchiveEntries: 6000, maxArchiveEntryBytes: 64 * 1024 * 1024, maxTotalInflatedBytes: 160 * 1024 * 1024 },
    workerTimeoutMs: 30000,
  };
  try {
    const [bytes, library] = await Promise.all([
      officeBytes(props.source, controller.signal),
      format === 'xlsx' ? import('@silurus/ooxml/xlsx') :
        format === 'pptx' ? import('@silurus/ooxml/pptx') : import('@silurus/ooxml/docx'),
    ]);
    if (controller.signal.aborted) return;
    const host = container.value;
    if (format === 'xlsx') {
      viewer = new library.XlsxViewer(host, options);
    } else {
      const canvas = document.createElement('canvas');
      canvas.setAttribute('aria-label', props.source.file.fileName);
      host.append(canvas);
      const Viewer = format === 'pptx' ? library.PptxViewer : library.DocxViewer;
      viewer = new Viewer(canvas, { ...options, width: host.clientWidth });
    }
    await viewer.load(bytes);
    if (controller.signal.aborted) return;
    if (format === 'pptx') await viewer.fitPage();
    if (format === 'docx') await viewer.fitWidth();
    ready.value = true;
  } catch {
    fallback();
  }
});

onBeforeUnmount(() => {
  controller.abort();
  viewer?.destroy();
});
</script>

<template>
  <section class="office-preview" :aria-label="'Preview of ' + source.file.fileName">
    <div v-if="!ready" class="office-preview__status" role="status">Opening {{ source.file.fileName }}…</div>
    <div ref="container" class="office-preview__surface" :class="'office-preview__surface--' + format" tabindex="0"></div>
    <div v-if="ready && format !== 'xlsx'" class="office-preview__bar">
      <button type="button" :aria-label="'Previous ' + unit" :disabled="!index" @click="step(-1)"><i class="bi bi-chevron-left"></i></button>
      <span aria-live="polite">{{ format === 'pptx' ? 'Slide' : 'Page' }} {{ index + 1 }} of {{ count }}</span>
      <button type="button" :aria-label="'Next ' + unit" :disabled="index + 1 >= count" @click="step(1)"><i class="bi bi-chevron-right"></i></button>
      <button type="button" aria-label="Zoom out" @click="viewer.zoomOut()"><i class="bi bi-zoom-out"></i></button>
      <button type="button" aria-label="Zoom in" @click="viewer.zoomIn()"><i class="bi bi-zoom-in"></i></button>
      <button type="button" aria-label="Fit width" @click="viewer.fitWidth()"><i class="bi bi-arrows-expand-vertical"></i></button>
    </div>
  </section>
</template>

<style scoped>
.office-preview { position: relative; min-width: 0; overflow: hidden; border: 1px solid var(--line); border-radius: .5rem; background: var(--surface-soft); }
.office-preview__surface { overflow: auto; height: min(59dvh, 48rem); background: #e6e9ef; color: #1c2534; color-scheme: light; }
.office-preview__surface--pptx { height: auto; max-height: 59dvh; aspect-ratio: 16 / 9; width: 100%; display: grid; justify-items: safe center; align-items: safe center; }
.office-preview__surface--xlsx { overflow: hidden; }
.office-preview__surface :deep(canvas) { display: block; margin: auto; }
.office-preview__status { position: absolute; inset: 0; z-index: 1; display: grid; place-items: center; padding: 1rem; overflow-wrap: anywhere; background: var(--surface-soft); }
.office-preview__bar { display: flex; align-items: center; justify-content: center; gap: .25rem; flex-wrap: wrap; border-top: 1px solid var(--line); font-size: .85rem; }
.office-preview__bar button { width: 2.75rem; height: 2.75rem; background: transparent; color: var(--ink); border: none; }
.office-preview__bar button:hover { background: var(--surface-tint); color: var(--accent); }
.office-preview__bar button:disabled { opacity: .4; }
</style>
