<script setup>
import { computed, ref } from 'vue';
import { officeApp, openInOffice } from '../../lib/projects/file-actions.js';

defineOptions({ inheritAttrs: false });
const props = defineProps({ source: { required: true, type: Object } });
const app = computed(() => officeApp(props.source.file));
const busy = ref(false);
const note = ref('');

async function launch() {
  busy.value = true;
  note.value = '';
  try {
    await openInOffice(props.source);
    note.value = 'If ' + app.value + ' didn’t open, download the file.';
  } catch {
    note.value = 'Could not open in ' + app.value + '. Try Download.';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <button v-if="app" v-bind="$attrs" type="button" class="ghost-button open-office" :disabled="busy" :title="'Open a read-only copy in ' + app" @click="launch">
    <i class="bi bi-box-arrow-up-right" aria-hidden="true"></i> Open in {{ app }}
  </button>
  <span v-if="note" class="open-office__note" role="status">{{ note }}</span>
</template>

<style scoped>
.open-office { display: inline-flex; align-items: center; gap: .4rem; min-height: 2.75rem; }
.open-office__note { flex-basis: 100%; order: 5; font-size: .8rem; color: var(--muted); }
</style>
