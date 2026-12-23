<script setup>
import { computed, reactive, ref, useId, watch } from 'vue';

import { attachmentIcon } from '../../lib/channels/attachments.js';
import { useChannelApi, useChannelViewer } from '../../lib/channels/channel-api.js';
import { fileDateLabel, fileErrorMessage, filterFiles, isFileReady } from '../../lib/projects/project-files.js';
import RequirementsDialog from '../requirements/RequirementsDialog.vue';

// Choose files already in the project to link to a message or a comment.
// Members choose from this channel or the whole
// project; a guest only from this channel. Without a channel (the assistant chat), the whole
// project. Nothing is copied: the message shows the file where it is.
const props = defineProps({
  channel: { default: null, type: Object },
  // How many more files the box takes.
  limit: { default: 10, type: Number },
  open: { default: false, type: Boolean },
  projectId: { required: true, type: String },
  // Ids already in the box, shown as added.
  taken: { default: () => [], type: Array },
  token: { default: '', type: String },
});
const emit = defineEmits(['close', 'pick']);

const api = useChannelApi();
const viewer = useChannelViewer();
const uid = useId();
const SHOWN = 100;

const state = reactive({ error: '', files: [], loading: false });
const scope = ref('channel');
const query = ref('');
const picked = ref([]);
const wholeProject = computed(() => !viewer?.guest);

const inChannel = (file) => Boolean(props.channel) && file.targetType === 'channel' && file.targetId === props.channel.id;
function placeOf(file) {
  if (inChannel(file)) return file.folderPath || `#${props.channel.name}`;
  if (file.targetType === 'channel') return [`#${file.targetName ?? 'channel'}`, file.folderPath].filter(Boolean).join(' / ');
  if (file.targetType !== 'project' && file.targetName) return file.targetName;
  if (file.targetType === 'project') return 'Project files';
  return file.targetName || 'Project files';
}
const newestFirst = (left, right) => String(right.versionUploadedAt ?? right.updatedAt ?? '').localeCompare(String(left.versionUploadedAt ?? left.updatedAt ?? ''));

const inScope = computed(() => state.files.filter((file) => scope.value === 'project' || inChannel(file)));
// Searched by name, description and where each file is.
const matches = computed(() => filterFiles(inScope.value.map((file) => ({ ...file, place: placeOf(file), targetName: placeOf(file) })), query.value).sort(newestFirst));
const shown = computed(() => matches.value.slice(0, SHOWN));
const room = computed(() => Math.max(0, props.limit - picked.value.length));

async function load() {
  state.loading = true;
  state.error = '';
  try {
    const target = wholeProject.value ? { targetId: props.projectId, targetType: 'project' } : { targetId: props.channel.id, targetType: 'channel' };
    const result = await api.getFiles(props.projectId, target, props.token);
    // A guest's channel files come back without the channel on each one.
    state.files = (result.files ?? []).map((file) => (wholeProject.value ? file : { ...file, targetId: props.channel.id, targetType: 'channel' }));
    if (!state.files.some(inChannel) && wholeProject.value) scope.value = 'project';
  } catch (error) {
    state.error = fileErrorMessage(error, 'The files could not load.');
  } finally {
    state.loading = false;
  }
}

watch(() => props.open, (open) => {
  if (!open) return;
  scope.value = props.channel ? 'channel' : 'project';
  query.value = '';
  picked.value = [];
  void load();
}, { immediate: true });

function toggle(file, on) {
  if (on && !picked.value.includes(file.id) && room.value > 0) picked.value = [...picked.value, file.id];
  if (!on) picked.value = picked.value.filter((id) => id !== file.id);
}

function submit() {
  if (!picked.value.length) return;
  const byId = new Map(state.files.map((file) => [file.id, file]));
  emit('pick', picked.value.map((id) => byId.get(id)).filter(Boolean).map((file) => ({
    contentType: file.contentType,
    fileName: file.fileName,
    fileSize: file.fileSize,
    id: file.id,
    outside: !inChannel(file),
    place: placeOf(file),
  })));
}
</script>

<template>
  <RequirementsDialog :open="open" title="Choose files" @close="emit('close')" @submit="submit">
    <fieldset v-if="wholeProject && channel" class="file-picker__scope">
      <legend class="visually-hidden">Where to look</legend>
      <label><input v-model="scope" type="radio" name="file-picker-scope" value="channel" /> #{{ channel.name }}</label>
      <label><input v-model="scope" type="radio" name="file-picker-scope" value="project" /> The whole project</label>
    </fieldset>
    <div class="rq-field">
      <label :for="`${uid}-search`">Search</label>
      <input :id="`${uid}-search`" v-model="query" class="form-control" type="search" autocomplete="off" placeholder="File name, folder or channel" data-autofocus />
    </div>
    <p v-if="state.error" class="error-banner mb-0" role="alert">{{ state.error }}</p>
    <p v-else-if="state.loading" class="file-picker__note" role="status">Loading files…</p>
    <p v-else-if="!matches.length" class="file-picker__note">{{ query ? 'No files match that search.' : scope === 'channel' ? 'This channel has no files yet.' : 'This project has no files yet.' }}</p>
    <ul v-else class="file-picker__list" :aria-label="scope === 'channel' && channel ? `Files in #${channel.name}` : 'Files in the project'">
      <li v-for="file in shown" :key="file.id">
        <label class="file-picker__row" :class="{ 'file-picker__row--off': taken.includes(file.id) || !isFileReady(file) }">
          <input
            type="checkbox"
            :checked="picked.includes(file.id) || taken.includes(file.id)"
            :disabled="taken.includes(file.id) || !isFileReady(file) || (!picked.includes(file.id) && room === 0)"
            @change="toggle(file, $event.target.checked)"
          />
          <i :class="['bi', attachmentIcon(file), 'file-picker__icon']" aria-hidden="true"></i>
          <span class="file-picker__text">
            <span class="file-picker__name">{{ file.fileName }}</span>
            <span class="file-picker__meta">{{ file.place }} · {{ fileDateLabel(file.versionUploadedAt ?? file.updatedAt) }}<template v-if="taken.includes(file.id)"> · In the message</template><template v-else-if="!isFileReady(file)"> · Still being checked</template></span>
          </span>
        </label>
      </li>
    </ul>
    <p v-if="matches.length > shown.length" class="file-picker__note">{{ matches.length - shown.length }} more. Search to narrow the list.</p>
    <p class="file-picker__note" role="status">{{ picked.length ? `${picked.length} chosen.` : '' }}<template v-if="room === 0 && picked.length"> That is as many as the message takes.</template></p>
    <template #footer>
      <button class="ghost-button" type="button" @click="emit('close')">Cancel</button>
      <button class="primary-button" type="submit" :disabled="!picked.length">{{ picked.length > 1 ? `Add ${picked.length} files` : 'Add file' }}</button>
    </template>
  </RequirementsDialog>
</template>

<style scoped>
.file-picker__scope { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; margin: 0; padding: 0; border: 0; }
.file-picker__scope label { display: inline-flex; align-items: center; gap: 0.4rem; min-height: 2.75rem; font-weight: 600; }
.file-picker__note { margin: 0; color: var(--muted); }
.file-picker__note:empty { display: none; }
.file-picker__list { display: grid; gap: 0.1rem; max-height: min(50dvh, 26rem); margin: 0; padding: 0; overflow-y: auto; list-style: none; border: 1px solid var(--line); border-radius: 0.4rem; }
.file-picker__row { display: flex; align-items: center; gap: 0.6rem; min-height: 2.75rem; padding: 0.35rem 0.75rem; cursor: pointer; }
.file-picker__row:hover { background: var(--surface-soft); }
.file-picker__row:has(input:checked) { background: var(--surface-soft); }
.file-picker__row:has(input:focus-visible) { outline: 0.18rem solid var(--accent); outline-offset: -0.18rem; }
.file-picker__row--off { color: var(--muted); cursor: default; }
.file-picker__row input { flex: none; width: 1rem; height: 1rem; }
.file-picker__icon { flex: none; color: var(--accent); font-size: 1.1rem; }
.file-picker__text { display: grid; min-width: 0; }
.file-picker__name { overflow: hidden; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.file-picker__meta { overflow: hidden; color: var(--muted); font-size: 0.78rem; text-overflow: ellipsis; white-space: nowrap; }
</style>
