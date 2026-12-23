<script setup>
import { computed, onMounted, ref } from 'vue';
import { RouterLink, useRoute } from 'vue-router';

import { apiClient, authSession } from '../lib/auth/index.js';

const MIN_LENGTH = 8;
const route = useRoute();
// The token is in the fragment, which browsers never send to the server.
const token = route.hash.replace(/^#/, '');
const state = ref(token ? 'checking' : 'incomplete');
const email = ref('');
const password = ref('');
const confirmation = ref('');
const busy = ref(false);
const errorMessage = ref('');
const mismatch = computed(() => confirmation.value.length > 0 && confirmation.value !== password.value);

// Checking does not use the link, so a mail scanner that opens it changes nothing.
onMounted(async () => {
  if (!token) return;
  try {
    email.value = (await apiClient.checkPasswordReset(token)).email ?? '';
    state.value = 'ready';
  } catch (error) {
    errorMessage.value = error.message ?? 'This link no longer works.';
    state.value = 'unusable';
  }
});

async function submit() {
  if (busy.value) return;
  if (password.value.length < MIN_LENGTH) { errorMessage.value = `Use at least ${MIN_LENGTH} characters.`; return; }
  if (password.value !== confirmation.value) { errorMessage.value = 'The two passwords don’t match.'; return; }
  busy.value = true;
  errorMessage.value = '';
  try {
    await apiClient.completePasswordReset(token, password.value);
    // Every session of the account just ended, this browser's included.
    if (authSession.state.isAuthenticated) await authSession.logout();
    state.value = 'done';
  } catch (error) {
    errorMessage.value = error.message ?? 'We couldn’t set the new password.';
    if (error?.status === 410) state.value = 'unusable';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="auth-card" aria-labelledby="reset-password-title">
    <h1 id="reset-password-title">Set a new password</h1>
    <p v-if="state === 'checking'" role="status">Checking your link…</p>
    <template v-else-if="state === 'done'">
      <p role="status">Your password is changed, and you are signed out on every device. Sign in with the new password.</p>
      <RouterLink class="btn btn-primary" :to="{ name: 'login', query: email ? { email } : {} }">Sign in</RouterLink>
    </template>
    <template v-else-if="state === 'ready'">
      <form @submit.prevent="submit">
        <p>For <strong>{{ email }}</strong>. Setting it signs you out on every device.</p>
        <div v-if="errorMessage" class="alert alert-danger" role="alert">{{ errorMessage }}</div>
        <!-- Tells password managers which account the new password belongs to. -->
        <input type="email" hidden :value="email" autocomplete="username" readonly />
        <label class="form-label" for="reset-password">New password</label>
        <input id="reset-password" v-model="password" class="form-control" autocomplete="new-password" type="password" :minlength="MIN_LENGTH" maxlength="200" required aria-describedby="reset-password-rule" />
        <div id="reset-password-rule" class="form-text">At least {{ MIN_LENGTH }} characters.</div>
        <label class="form-label mt-3" for="reset-password-confirm">Type it again</label>
        <input
          id="reset-password-confirm"
          v-model="confirmation"
          class="form-control"
          :class="{ 'is-invalid': mismatch }"
          autocomplete="new-password"
          type="password"
          maxlength="200"
          required
          :aria-invalid="mismatch"
          aria-describedby="reset-password-mismatch"
        />
        <div id="reset-password-mismatch" class="invalid-feedback">The two passwords don’t match.</div>
        <div class="actions">
          <button class="btn btn-primary" type="submit" :disabled="busy">{{ busy ? 'Saving…' : 'Set new password' }}</button>
        </div>
      </form>
    </template>
    <template v-else>
      <div class="alert alert-danger" role="alert">{{ state === 'incomplete' ? 'This link is incomplete. Open it again from the email.' : errorMessage }}</div>
      <RouterLink class="btn btn-primary" :to="{ name: 'forgot-password', query: email ? { email } : {} }">Get a new link</RouterLink>
    </template>
  </section>
</template>

<style scoped>
.auth-card { width: min(30rem, calc(100% - 2rem)); margin: 2rem auto; padding: 1.25rem; border: 1px solid var(--line); border-radius: .5rem; background: var(--bs-body-bg); color: var(--bs-body-color); font-size: .875rem; overflow-wrap: anywhere; }
h1 { font-size: 1.375rem; }
.form-control { min-height: 2.75rem; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; margin-top: 1rem; }
.btn { display: inline-flex; align-items: center; min-height: 2.75rem; }
:focus-visible { outline: 3px solid var(--bs-primary); outline-offset: 2px; }
/* Bootstrap's red is under 4.5:1 on the dark card; the theme's own red is not. */
.invalid-feedback { color: var(--danger); }
</style>
