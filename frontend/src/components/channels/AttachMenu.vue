<script setup>
import { computed, ref, useId } from 'vue';

import FilePickerDialog from './FilePickerDialog.vue';

// The Attach button of a message, reply or comment box: Upload from computer, and Choose from
// files to link one already in the project (FilePickerDialog). With only one of the two, it is a
// plain button. `compact` shows the icon alone, with its name for screen readers.
const props = defineProps({
  // The channel whose files to offer first; null leaves out Choose from files.
  channel: { default: null, type: Object },
  compact: { default: false, type: Boolean },
  disabled: { default: false, type: Boolean },
  limit: { default: 10, type: Number },
  projectId: { default: '', type: String },
  taken: { default: () => [], type: Array },
  token: { default: '', type: String },
  uploads: { default: true, type: Boolean },
});
const emit = defineEmits(['link', 'upload']);

const uid = useId();
const input = ref(null);
const choosing = ref(false);
const canChoose = computed(() => Boolean(props.channel && props.projectId));
const both = computed(() => props.uploads && canChoose.value);

function browse() {
  input.value?.click();
}

function picked(event) {
  const files = [...(event.target.files ?? [])];
  event.target.value = '';
  if (files.length) emit('upload', files);
}

function linked(files) {
  choosing.value = false;
  emit('link', files);
}
</script>

<template>
  <div class="attach-menu" :class="{ dropdown: both }">
    <input v-if="uploads" :id="`${uid}-files`" ref="input" class="visually-hidden" type="file" multiple tabindex="-1" aria-hidden="true" :disabled="disabled" @change="picked" />
    <template v-if="both">
      <button
        :id="`${uid}-toggle`"
        class="attach-menu__button"
        :class="compact ? 'attach-menu__button--icon' : 'ghost-button ghost-button--compact'"
        type="button"
        data-bs-toggle="dropdown"
        aria-expanded="false"
        :aria-label="compact ? 'Attach files' : undefined"
        :disabled="disabled"
      >
        <i class="bi bi-paperclip" aria-hidden="true"></i><template v-if="!compact"> Attach</template>
      </button>
      <ul class="dropdown-menu attach-menu__menu" :aria-labelledby="`${uid}-toggle`">
        <li><button class="dropdown-item attach-menu__item" type="button" @click="browse"><i class="bi bi-upload" aria-hidden="true"></i> Upload from computer</button></li>
        <li><button class="dropdown-item attach-menu__item" type="button" @click="choosing = true"><i class="bi bi-folder2-open" aria-hidden="true"></i> Choose from files</button></li>
      </ul>
    </template>
    <button
      v-else-if="canChoose"
      class="attach-menu__button"
      :class="compact ? 'attach-menu__button--icon' : 'ghost-button ghost-button--compact'"
      type="button"
      :aria-label="compact ? 'Link files' : undefined"
      :disabled="disabled"
      @click="choosing = true"
    >
      <i class="bi bi-link-45deg" aria-hidden="true"></i><template v-if="!compact"> Link files</template>
    </button>
    <button
      v-else-if="uploads"
      class="attach-menu__button"
      :class="compact ? 'attach-menu__button--icon' : 'ghost-button ghost-button--compact'"
      type="button"
      :aria-label="compact ? 'Attach files' : undefined"
      :disabled="disabled"
      @click="browse"
    >
      <i class="bi bi-paperclip" aria-hidden="true"></i><template v-if="!compact"> Attach files</template>
    </button>
    <FilePickerDialog
      v-if="canChoose"
      :channel="channel"
      :limit="limit"
      :open="choosing"
      :project-id="projectId"
      :taken="taken"
      :token="token"
      @close="choosing = false"
      @pick="linked"
    />
  </div>
</template>

<style scoped>
.attach-menu { display: inline-flex; }
.attach-menu__button { display: inline-flex; align-items: center; gap: 0.35rem; min-height: 2.75rem; }
.attach-menu__button--icon { justify-content: center; width: 2.75rem; height: 2.75rem; padding: 0; border: 0; border-radius: 0.35rem; background: transparent; color: var(--ink-soft); }
.attach-menu__button--icon:hover:not(:disabled) { background: var(--surface-soft); color: var(--ink); }
.attach-menu__item { display: flex; align-items: center; gap: 0.5rem; min-height: 2.75rem; }
.attach-menu__button:focus-visible { outline: 0.18rem solid var(--accent); outline-offset: 0.1rem; }
</style>
