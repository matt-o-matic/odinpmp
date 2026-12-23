<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';

import { appStatus, showsUpdateBanner } from '../lib/app/app-status.js';

// Across the top of every screen: a newer version of Odin is live (Refresh loads it), or the
// connection to Odin dropped and the tab is reconnecting (lib/app/app-status.js).
const RECONNECTED_NOTE_MS = 4000;
const showReconnected = ref(false);
let timer = null;

watch(() => appStatus.reconnectedAt, (at) => {
  clearTimeout(timer);
  showReconnected.value = Boolean(at);
  if (at) timer = setTimeout(() => { showReconnected.value = false; }, RECONNECTED_NOTE_MS);
});
onBeforeUnmount(() => clearTimeout(timer));

const updating = computed(() => showsUpdateBanner(appStatus));

function refresh() {
  globalThis.location.reload();
}
</script>

<template>
  <div class="app-status">
    <div v-if="updating" class="app-status__bar app-status__bar--update" role="alert">
      <i class="bi bi-arrow-repeat" aria-hidden="true"></i>
      <span class="app-status__text"><strong>A newer version of Odin is available.</strong> This page is running an older version. Refresh to get the latest.</span>
      <button class="app-status__action" type="button" @click="refresh">Refresh now</button>
      <button class="app-status__later" type="button" @click="appStatus.dismissedBuild = appStatus.newerBuild">Later</button>
    </div>
    <div v-if="appStatus.offline" class="app-status__bar app-status__bar--offline" role="status">
      <span class="spinner-border spinner-border-sm" aria-hidden="true"></span>
      <span class="app-status__text">Odin is restarting or the connection dropped. Reconnecting…</span>
    </div>
    <div v-else-if="showReconnected" class="app-status__bar app-status__bar--back" role="status">
      <i class="bi bi-check-circle" aria-hidden="true"></i>
      <span class="app-status__text">Reconnected. Everything is up to date.</span>
    </div>
  </div>
</template>

<style scoped>
.app-status { position: sticky; top: 0; z-index: 1100; }
.app-status__bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 0.35rem 0.75rem; padding: 0.5rem 1rem; font-size: 0.875rem; text-align: center; }
.app-status__bar--update { background: #8a4b00; color: #fff; }
.app-status__bar--offline { background: var(--surface-soft); color: var(--ink); border-bottom: 1px solid var(--line); }
.app-status__bar--back { background: var(--surface-soft); color: var(--ink); border-bottom: 1px solid var(--line); }
.app-status__text { min-width: 0; }
.app-status__action { min-height: 2.75rem; padding: 0 1rem; border: 2px solid #fff; border-radius: 0.375rem; background: #fff; color: #5c3200; font-weight: 700; }
.app-status__action:hover { background: #fff4e5; }
.app-status__later { min-height: 2.75rem; padding: 0 0.75rem; border: 0; background: transparent; color: #fff; text-decoration: underline; }
.app-status__action:focus-visible,
.app-status__later:focus-visible { outline: 0.18rem solid #fff; outline-offset: 0.15rem; }
</style>
