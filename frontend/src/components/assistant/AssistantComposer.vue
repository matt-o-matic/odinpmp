<script setup>
import { computed, nextTick, ref, useId } from 'vue';

import { apiClient, authSession } from '../../lib/auth/index.js';
import { ATTACHMENT_ACCEPT, prepareUpload } from '../../lib/assistant/assistant-format.js';
import { fileToBase64 } from '../../lib/projects/project-files.js';
import FilePickerDialog from '../channels/FilePickerDialog.vue';

// Where the user writes: Enter sends, Shift+Enter adds a line, files can be attached or dropped,
// and Stop ends a turn in progress. A picked file uploads at once:
// Word, Excel, PowerPoint, PDF, text and images, kept 72 hours so the assistant can file them.
// In a chat about a project, files already in the project can be attached too.
const props = defineProps({
  allowWebResearch: { default: true, type: Boolean },
  disabled: { default: false, type: Boolean },
  placeholder: { default: 'Ask about this project, or tell the assistant what to do…', type: String },
  // The chat's project, for Choose from project files; null for a chat without one.
  projectId: { default: null, type: String },
  working: { default: false, type: Boolean },
});
const emit = defineEmits(['send', 'stop', 'toggle-web']);

const text = ref('');
const attachments = ref([]);
const attachError = ref('');
const dragging = ref(false);
const input = ref(null);
const fileInput = ref(null);
const choosing = ref(false);
const uid = useId();
const MAX_FILES = 6;
let sequence = 0;
const uploading = computed(() => attachments.value.some((entry) => entry.status === 'uploading'));
const room = computed(() => MAX_FILES - attachments.value.length);

function resize() {
  const element = input.value;
  if (!element) return;
  element.style.height = 'auto';
  element.style.height = `${Math.min(element.scrollHeight, 240)}px`;
}

function update(key, change) {
  attachments.value = attachments.value.map((entry) => (entry.key === key ? { ...entry, ...change } : entry));
}

async function addFiles(files) {
  attachError.value = '';
  const picked = [...files];
  if (picked.length > room.value) attachError.value = `A message takes up to ${MAX_FILES} files.`;
  await Promise.all(picked.slice(0, room.value).map(async (file) => {
    const key = `upload-${++sequence}`;
    attachments.value = [...attachments.value, { key, mimeType: file.type, name: file.name, size: file.size, source: 'upload', status: 'uploading' }];
    try {
      const payload = await prepareUpload(file, { toBase64: fileToBase64 });
      const { upload } = await apiClient.uploadAssistantFile({ contentType: payload.contentType, contentsBase64: payload.contentsBase64, fileName: payload.fileName }, authSession.state.token);
      update(key, { mimeType: upload.contentType, size: upload.size, status: 'ready', unreadable: !upload.readable, uploadId: upload.id });
    } catch (error) {
      attachments.value = attachments.value.filter((entry) => entry.key !== key);
      attachError.value = error?.message ?? `${file.name} could not be attached.`;
    }
  }));
}

function addProjectFiles(files) {
  choosing.value = false;
  attachError.value = '';
  const taken = new Set(attachments.value.map((entry) => entry.fileId).filter(Boolean));
  const added = files.filter((file) => !taken.has(file.id)).slice(0, room.value)
    .map((file) => ({ fileId: file.id, key: `file-${file.id}`, mimeType: file.contentType, name: file.fileName, size: file.fileSize, source: 'project', status: 'ready' }));
  attachments.value = [...attachments.value, ...added];
  nextTick(() => input.value?.focus());
}

function send() {
  if (props.disabled || props.working || uploading.value || !text.value.trim()) return;
  emit('send', { attachments: attachments.value.filter((entry) => entry.status === 'ready'), message: text.value.trim() });
  text.value = '';
  attachments.value = [];
  attachError.value = '';
  nextTick(resize);
}

function handleKeydown(event) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    send();
  }
}

function handleDrop(event) {
  dragging.value = false;
  if (event.dataTransfer?.files?.length) void addFiles(event.dataTransfer.files);
}

defineExpose({
  focus: () => input.value?.focus(),
  fill(value) {
    text.value = value;
    nextTick(() => { resize(); input.value?.focus(); });
  },
});
</script>

<template>
  <form
    class="composer"
    :class="{ 'composer--dragging': dragging }"
    @submit.prevent="send"
    @dragover.prevent="dragging = true"
    @dragleave.prevent="dragging = false"
    @drop.prevent="handleDrop"
  >
    <ul v-if="attachments.length" class="composer__files" aria-label="Attached files">
      <li v-for="file in attachments" :key="file.key" class="composer__file">
        <span v-if="file.status === 'uploading'" class="spinner-border spinner-border-sm" aria-hidden="true"></span>
        <i v-else class="bi" :class="file.source === 'project' ? 'bi-folder2-open' : /^image\//.test(file.mimeType ?? '') ? 'bi-image' : 'bi-file-earmark-text'" aria-hidden="true"></i>
        <span>{{ file.name }}</span>
        <span class="composer__file-note">{{ file.status === 'uploading' ? 'Uploading…' : file.source === 'project' ? 'From the project' : file.unreadable ? 'Text could not be read' : '' }}</span>
        <button type="button" class="composer__file-remove" :aria-label="`Remove ${file.name}`" @click="attachments = attachments.filter((entry) => entry.key !== file.key)">
          <i class="bi bi-x" aria-hidden="true"></i>
        </button>
      </li>
    </ul>
    <p v-if="attachError" class="composer__error" role="alert">{{ attachError }}</p>
    <label class="visually-hidden" for="assistant-composer-input">Message the assistant</label>
    <textarea
      id="assistant-composer-input"
      ref="input"
      v-model="text"
      class="composer__input"
      rows="1"
      :placeholder="placeholder"
      :disabled="disabled"
      @input="resize"
      @keydown="handleKeydown"
    ></textarea>
    <div class="composer__bar">
      <div class="composer__options">
        <input ref="fileInput" class="visually-hidden" type="file" multiple :accept="ATTACHMENT_ACCEPT" tabindex="-1" aria-hidden="true" @change="addFiles($event.target.files); $event.target.value = ''" />
        <div v-if="projectId" class="dropdown">
          <button :id="`${uid}-attach`" class="composer__chip" type="button" data-bs-toggle="dropdown" aria-expanded="false" aria-label="Attach files" :disabled="disabled || room <= 0">
            <i class="bi bi-paperclip" aria-hidden="true"></i>
          </button>
          <ul class="dropdown-menu composer__menu" :aria-labelledby="`${uid}-attach`">
            <li><button class="dropdown-item composer__menu-item" type="button" @click="fileInput?.click()"><i class="bi bi-upload" aria-hidden="true"></i> Upload from computer</button></li>
            <li><button class="dropdown-item composer__menu-item" type="button" @click="choosing = true"><i class="bi bi-folder2-open" aria-hidden="true"></i> Choose from project files</button></li>
          </ul>
        </div>
        <button v-else class="composer__chip" type="button" :disabled="disabled || room <= 0" aria-label="Attach files" @click="fileInput?.click()">
          <i class="bi bi-paperclip" aria-hidden="true"></i>
        </button>
        <button class="composer__chip" :class="{ 'composer__chip--on': allowWebResearch }" type="button" aria-label="Web research" :aria-pressed="allowWebResearch" :disabled="disabled" @click="emit('toggle-web', !allowWebResearch)">
          <i class="bi bi-globe2" aria-hidden="true"></i>
          <span>Web research</span>
        </button>
      </div>
      <button v-if="working" class="btn btn-outline-danger composer__send" type="button" @click="emit('stop')">
        <i class="bi bi-stop-fill" aria-hidden="true"></i> Stop
      </button>
      <button v-else class="btn btn-primary composer__send" type="submit" :disabled="disabled || uploading || !text.trim()" aria-label="Send">
        <i class="bi bi-arrow-up" aria-hidden="true"></i>
        <span class="composer__send-label">Send</span>
      </button>
    </div>
    <FilePickerDialog
      v-if="projectId"
      :limit="room"
      :open="choosing"
      :project-id="projectId"
      :taken="attachments.map((entry) => entry.fileId).filter(Boolean)"
      :token="authSession.state.token"
      @close="choosing = false"
      @pick="addProjectFiles"
    />
  </form>
</template>

<style scoped>
.composer__file-note { color: var(--muted); font-size: 0.75rem; }
.composer__file-note:empty { display: none; }
.composer__menu-item { display: flex; align-items: center; gap: 0.5rem; min-height: 2.75rem; }
.composer {
  background: var(--surface);
  border: 1px solid var(--line-strong);
  border-radius: 1rem;
  box-shadow: var(--shadow);
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  padding: 0.6rem 0.6rem 0.5rem 0.9rem;
}

.composer:focus-within {
  border-color: var(--accent);
}

.composer--dragging {
  border-style: dashed;
  border-color: var(--accent);
}

.composer__input {
  background: transparent;
  border: 0;
  color: var(--ink);
  font-size: 1rem;
  line-height: 1.5;
  max-height: 240px;
  min-height: 2.75rem;
  outline: none;
  padding: 0.4rem 0;
  resize: none;
}

.composer__bar {
  align-items: center;
  display: flex;
  justify-content: space-between;
  gap: 0.5rem;
}

.composer__options {
  display: flex;
  gap: 0.35rem;
}

.composer__chip {
  align-items: center;
  background: none;
  border: 1px solid var(--line);
  border-radius: 999px;
  color: var(--muted);
  display: inline-flex;
  font-size: 0.82rem;
  gap: 0.35rem;
  min-height: 2.75rem;
  min-width: 2.75rem;
  justify-content: center;
  padding: 0 0.75rem;
}

.composer__chip--on {
  background: var(--surface-tint);
  border-color: var(--accent);
  color: var(--accent);
}

.composer__send {
  align-items: center;
  border-radius: 999px;
  display: inline-flex;
  gap: 0.35rem;
  min-height: 2.75rem;
  min-width: 2.75rem;
  justify-content: center;
}

.composer__files {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  list-style: none;
  margin: 0;
  padding: 0;
}

.composer__file {
  align-items: center;
  background: var(--surface-tint);
  border-radius: 999px;
  color: var(--ink);
  display: inline-flex;
  font-size: 0.8rem;
  gap: 0.35rem;
  padding: 0 0 0 0.6rem;
}

.composer__file-remove {
  background: none;
  border: 0;
  color: var(--muted);
  min-height: 2.25rem;
  min-width: 2.25rem;
}

.composer__error {
  color: var(--danger);
  font-size: 0.8rem;
  margin: 0;
}

@media (max-width: 575.98px) {
  .composer__chip span,
  .composer__send-label {
    display: none;
  }
}
</style>
