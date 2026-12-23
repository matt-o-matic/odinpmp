<script setup>
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';

import { apiClient, authSession } from '../../lib/auth/index.js';
import { guestApi } from '../../lib/guests/guest-client.js';
import { portalFileApi } from '../../lib/projects/file-actions.js';
import { showMessageLinks } from '../../lib/rich-content/message-links.js';

// Callers supply the same sanitized HTML they display in the thread, or plain text.
// Only the rendered links change. Editors and copies of the source keep the address.
const props = defineProps({
  html: { default: null, type: String },
  generated: { default: false, type: Boolean },
  ownPrompt: { default: false, type: Boolean },
  text: { default: '', type: String },
});

const route = useRoute();
const root = ref(null);
const viewer = computed(() => {
  const name = String(route.name);
  if (name.startsWith('guest-')) return { scope: 'guest', lookup: guestApi.resolveLinkTitles, fileApi: guestApi };
  if (route.meta.portal) {
    const token = route.params.token;
    if (!token || !name.startsWith('requirements-portal')) return null;
    return { scope: `portal:${token}`, fileApi: portalFileApi(apiClient, token), lookup: (urls) => apiClient.passive.resolveLinkTitles(urls, { portalToken: token }) };
  }
  const { currentUser, token } = authSession.state;
  if (!currentUser || !token) return null;
  return {
    scope: JSON.stringify([currentUser.id, currentUser.tenantId]),
    fileApi: apiClient,
    token,
    lookup: (urls, web) => apiClient.passive.resolveLinkTitles(urls, { token, web }),
  };
});

watch([root, () => props.html, () => props.text, () => props.generated, () => props.ownPrompt, () => viewer.value?.scope], (_, _previous, onCleanup) => {
  // Assistant replies can resolve Odin files. Only a person's own prompt can request a public title.
  if (!root.value || !viewer.value) return;
  onCleanup(showMessageLinks(root.value, { ...viewer.value, apiOrigin: new URL(apiClient.baseUrl).origin, ownPrompt: props.ownPrompt && !props.generated }));
}, { flush: 'post' });
</script>

<template>
  <span v-if="$slots.default" :key="viewer?.scope" ref="root"><slot /></span>
  <p v-else-if="html === null" :key="viewer?.scope" ref="root" v-text="text"></p>
  <!-- eslint-disable-next-line vue/no-v-html -- the caller sanitizes stored HTML before display. -->
  <div v-else :key="viewer?.scope" ref="root" v-html="html"></div>
</template>
