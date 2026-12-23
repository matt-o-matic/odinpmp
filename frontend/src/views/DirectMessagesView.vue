<script setup>
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';

import ChatNewMessageDialog from '../components/chat/ChatNewMessageDialog.vue';
import { countsLabel, messagesRoute, unreadLabel } from '../lib/chat/chat.js';
import { useMemberChat } from '../lib/chat/use-member-chat.js';
import { initials } from '../lib/home/home-format.js';
import { notificationTimeLabel } from '../lib/notifications/notifications.js';
import ChatDirectView from './chat/ChatDirectView.vue';

const route = useRoute();
const { load, loaded, loadError, newMessage, openNewMessage, people, sidebar, submitNewMessage } = useMemberChat(messagesRoute);
const activeId = computed(() => route.params.conversationId);
const search = ref('');
watch(activeId, () => { search.value = ''; });
const conversations = computed(() => sidebar.value?.directMessages ?? []);
const visible = computed(() => {
  const query = search.value.trim().toLowerCase();
  return conversations.value.filter((entry) => entry.title.toLowerCase().includes(query));
});
</script>

<template>
  <div class="messages" :class="{ 'messages--open': activeId }">
    <nav class="messages__list" aria-label="Direct messages">
      <div class="messages__head">
        <h1 v-if="!activeId">Direct messages</h1>
        <h2 v-else>Direct messages</h2>
        <button class="messages__new" type="button" title="New message" aria-label="New message" @click="openNewMessage">
          <i class="bi bi-pencil-square" aria-hidden="true"></i>
        </button>
      </div>
      <label v-if="conversations.length" class="messages__search">
        <i class="bi bi-search" aria-hidden="true"></i>
        <input v-model="search" type="search" placeholder="Find a conversation" aria-label="Find a conversation" />
      </label>
      <p v-if="loadError" role="alert" class="messages__note">
        {{ loadError }}
        <button class="ghost-button ghost-button--compact" type="button" @click="load()">Try again</button>
      </p>
      <p v-else-if="!loaded" role="status" class="messages__note">Loading conversations…</p>
      <p v-else-if="!conversations.length" class="messages__note">Start a new message to someone in your workspace.</p>
      <p v-else-if="!visible.length" role="status" class="messages__note">No conversations match your search.</p>
      <ul v-else>
        <li v-for="entry in visible" :key="entry.id">
          <RouterLink class="messages__row" :to="messagesRoute(entry.id)" :aria-current="activeId === entry.id ? 'page' : undefined">
            <span class="messages__avatar" aria-hidden="true">
              <i v-if="entry.isGroup" class="bi bi-people"></i>
              <template v-else>{{ initials(entry.title) }}</template>
            </span>
            <span class="messages__name">
              <strong :title="entry.title">{{ entry.title }}</strong>
              <span v-if="entry.lastPostAt">{{ notificationTimeLabel(entry.lastPostAt) }}</span>
              <span v-else>New conversation</span>
            </span>
            <span v-if="entry.unreadCount || entry.mentionCount" class="messages__counts">
              <span v-if="entry.mentionCount" aria-hidden="true">@{{ unreadLabel(entry.mentionCount) }}</span>
              <span v-if="entry.unreadCount" class="messages__count" aria-hidden="true">{{ unreadLabel(entry.unreadCount) }}</span>
              <span class="visually-hidden">{{ countsLabel(entry) }}</span>
            </span>
          </RouterLink>
        </li>
      </ul>
    </nav>
    <ChatDirectView v-if="activeId" />
    <div v-else class="messages__start">
      <i class="bi bi-chat-text" aria-hidden="true"></i>
      <p>{{ conversations.length ? 'Choose a conversation' : 'Start a conversation' }}</p>
      <button type="button" class="primary-button" @click="openNewMessage">Write a message</button>
    </div>
    <ChatNewMessageDialog
      v-bind="newMessage"
      :people="people"
      @close="newMessage.open = false"
      @submit="submitNewMessage"
    />
  </div>
</template>

<style scoped>
.messages { display: grid; grid-template-columns: minmax(18rem, 23rem) minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); min-height: 0; min-width: 0; overflow: hidden; border: 1px solid var(--line); border-radius: 0.75rem; background: var(--surface-soft); }
.messages__list { display: flex; flex-direction: column; min-width: 0; border-right: 1px solid var(--line); background: var(--surface); }
.messages__head, .messages__row, .messages__search { display: flex; align-items: center; gap: 0.75rem; }
.messages__head { justify-content: space-between; padding: 1rem 1rem 0.75rem; }
.messages__head :is(h1,h2) { margin: 0; padding: 0; border: 0; font-size: 1.2rem !important; color: var(--ink); }
.messages__new { width: 2.9rem; height: 2.9rem; border: 0; border-radius: 0.5rem; background: var(--accent); color: var(--surface); font-size: 1.2rem; }
.messages__new:hover { filter: brightness(0.9); }
.messages__search { margin: 0 1rem 0.75rem; padding: 0 0.7rem; border: 1px solid var(--line-strong); border-radius: 0.5rem; color: var(--muted); }
.messages__search input { width: 100%; min-width: 0; padding: 0.6rem 0; border: 0; outline: none; background: transparent; color: var(--ink); }
.messages__search:focus-within, .messages__new:focus-visible, .messages__row:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.messages__list ul { padding: 0.25rem 0.5rem; margin: 0; overflow-y: auto; list-style: none; }
.messages__row { padding: 0.75rem 0.65rem; border-radius: 0.5rem; color: var(--ink); text-decoration: none; }
.messages__row:hover { background: var(--surface-soft); }
.messages__row[aria-current="page"] { background: var(--surface-tint); box-shadow: inset 3px 0 var(--accent); }
.messages__avatar { display: grid; place-items: center; flex: none; width: 2.75rem; height: 2.75rem; border-radius: 50%; background: var(--surface-soft); border: 1px solid var(--line); color: var(--accent); font-size: 0.9rem; font-weight: 700; }
.messages__name { display: grid; min-width: 0; gap: 0.15rem; }
.messages__name strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.messages__name span, .messages__note { color: var(--muted); font-size: 0.85rem; }
.messages__counts { display: flex; align-items: center; gap: 0.4rem; margin-left: auto; color: var(--accent); font-weight: 700; font-size: 0.8rem; }
.messages__count { padding: 0.08rem 0.45rem; border-radius: 1rem; background: var(--accent); color: var(--surface); }
.messages__note { margin: 1rem; }
.messages__start { display: grid; align-content: center; justify-items: center; gap: 1rem; }
.messages__start i { font-size: 2.5rem; color: var(--accent); }
.messages__start p { margin: 0; font-size: 1.25rem; font-weight: 600; }
@media (max-width: 767.98px) {
  .messages { grid-template-columns: minmax(0, 1fr); }
  .messages__list { border-right: 0; }
  .messages--open .messages__list, .messages__start { display: none; }
}
</style>
