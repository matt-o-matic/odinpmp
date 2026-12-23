<script setup>
import { onMounted, ref } from 'vue';
import { RouterLink } from 'vue-router';

import { apiClient } from '../../lib/auth/index.js';
import { forgetLinkTokens, rememberedLinkTokens } from '../../lib/task-access/remembered-links.js';

// On the sign-in page: the task access links this browser has opened that still work, to pick
// one up again without the email. Shows nothing
// when there are none, or when the check fails.
const links = ref([]);

onMounted(async () => {
  const tokens = rememberedLinkTokens();
  if (!tokens.length) return;
  try {
    const result = await apiClient.passive.resumeAccessLinks(tokens);
    forgetLinkTokens(result.forget ?? []);
    links.value = result.links ?? [];
  } catch {
    links.value = [];
  }
});

function forget(link) {
  forgetLinkTokens([link.token]);
  links.value = links.value.filter((entry) => entry.token !== link.token);
}

function detail(link) {
  return [link.workspace, link.projects.join(', ')].filter(Boolean).join(' · ');
}
</script>

<template>
  <section v-if="links.length" class="remembered-links" aria-labelledby="remembered-links-title" data-testid="remembered-links">
    <h3 id="remembered-links-title" class="remembered-links__title">Your task links on this device</h3>
    <ul class="remembered-links__list">
      <li v-for="link in links" :key="link.token" class="remembered-links__item">
        <div class="remembered-links__text">
          <strong>{{ link.person || 'Your link' }}</strong>
          <span v-if="detail(link)" class="field-note">{{ detail(link) }}</span>
        </div>
        <div class="remembered-links__actions">
          <RouterLink class="primary-button" :to="{ name: 'task-access-hub', params: { token: link.token } }">
            Open<span class="visually-hidden"> {{ link.person }}’s link</span>
          </RouterLink>
          <button class="ghost-button" type="button" @click="forget(link)">
            Forget<span class="visually-hidden"> {{ link.person }}’s link on this device</span>
          </button>
        </div>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.remembered-links { display: grid; gap: 0.6rem; margin-top: 1.5rem; }
.remembered-links__title { margin: 0; font-size: 1rem; }
.remembered-links__list { display: grid; gap: 0.5rem; margin: 0; padding: 0; list-style: none; }
.remembered-links__item { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.6rem; padding: 0.75rem; border: 1px solid var(--line, #d8dee8); border-radius: 0.5rem; }
.remembered-links__text { display: grid; gap: 0.15rem; min-width: 0; }
.remembered-links__actions { display: flex; gap: 0.4rem; }
.remembered-links__actions > * { min-height: 2.75rem; display: inline-flex; align-items: center; }
</style>
