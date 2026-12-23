<script setup>
import { ref } from 'vue';
import { RouterLink, useRoute } from 'vue-router';

import { apiClient } from '../lib/auth/index.js';

const route = useRoute();
const email = ref(typeof route.query.email === 'string' ? route.query.email : '');
const busy = ref(false);
const errorMessage = ref('');
const sentTo = ref('');

async function submit() {
  if (busy.value) return;
  busy.value = true;
  errorMessage.value = '';
  try {
    await apiClient.requestPasswordReset(email.value.trim());
    sentTo.value = email.value.trim();
  } catch (error) {
    errorMessage.value = error.message ?? 'We couldn’t send the email. Try again in a moment.';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="auth-card" aria-labelledby="forgot-password-title">
    <h1 id="forgot-password-title">Reset your password</h1>
    <template v-if="sentTo">
      <p role="status">If <strong>{{ sentTo }}</strong> has an OdinPMP account, we sent it a link to set a new password. The link works for 1 hour.</p>
      <p>If the email doesn’t arrive in a few minutes, check your spam folder or ask your workspace admin to send you a reset.</p>
      <RouterLink class="btn btn-outline-primary" :to="{ name: 'login', query: { email: sentTo } }">Back to sign in</RouterLink>
    </template>
    <form v-else @submit.prevent="submit">
      <p>Enter the email you sign in with. We’ll send you a link to set a new password.</p>
      <div v-if="errorMessage" class="alert alert-danger" role="alert">{{ errorMessage }}</div>
      <label class="form-label" for="forgot-email">Work email</label>
      <input id="forgot-email" v-model="email" class="form-control" autocomplete="email" type="email" maxlength="320" required />
      <div class="actions">
        <button class="btn btn-primary" type="submit" :disabled="busy">{{ busy ? 'Sending…' : 'Email me a reset link' }}</button>
        <RouterLink class="btn btn-link" :to="{ name: 'login', query: email ? { email } : {} }">Back to sign in</RouterLink>
      </div>
    </form>
  </section>
</template>

<style scoped>
.auth-card { width: min(30rem, calc(100% - 2rem)); margin: 2rem auto; padding: 1.25rem; border: 1px solid var(--line); border-radius: .5rem; background: var(--bs-body-bg); color: var(--bs-body-color); font-size: .875rem; overflow-wrap: anywhere; }
h1 { font-size: 1.375rem; }
.form-control { min-height: 2.75rem; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; margin-top: 1rem; }
.btn { display: inline-flex; align-items: center; min-height: 2.75rem; }
:focus-visible { outline: 3px solid var(--bs-primary); outline-offset: 2px; }
.btn-link { color: var(--accent); }
</style>
