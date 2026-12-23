import { computed, onBeforeUnmount, onMounted, provide, reactive, ref, shallowRef } from 'vue';
import { useRouter } from 'vue-router';

import { apiClient, authSession } from '../auth/index.js';
import { channelErrorMessage } from '../channels/channels.js';
import { createWorkspaceLiveUpdates, deferWhileHidden } from '../live/live-updates.js';
import { CHAT_SHELL_KEY } from './chat-shell.js';
import { chatUnread } from './chat-unread.js';

// Both inboxes use the same membership, unread counts, live updates and people picker.
export function useMemberChat(toConversation) {
  const router = useRouter();
  const token = computed(() => authSession.state.token);

  const sidebar = shallowRef(null);
  const loaded = ref(false);
  const loadError = ref('');
  const people = ref([]);
  const peopleLoaded = ref(false);
  const newMessage = reactive({ busy: false, error: '', loading: false, open: false });

  async function load({ quiet = false } = {}) {
    if (!token.value) return;
    try {
      const result = await (quiet ? apiClient.passive : apiClient).getChatSidebar(token.value);
      sidebar.value = result;
      loadError.value = '';
      chatUnread.apply(result.totals);
    } catch (error) {
      if (!quiet) loadError.value = channelErrorMessage(error, 'Your conversations could not load.');
    } finally {
      loaded.value = true;
    }
  }

  async function loadPeople() {
    if (peopleLoaded.value || newMessage.loading) return;
    newMessage.loading = true;
    try {
      people.value = (await apiClient.passive.listDirectMessagePeople(token.value)).people ?? [];
      peopleLoaded.value = true;
    } catch {
      // The picker says nobody matches; opening it again tries again.
    } finally {
      newMessage.loading = false;
    }
  }

  /** Opens the conversation with these people, starting it if needed. */
  async function startDirect(memberIds) {
    const result = await apiClient.startDirectConversation(memberIds, token.value);
    await load({ quiet: true });
    await router.push(toConversation(result.conversation.id));
    return result.conversation;
  }

  function openNewMessage() {
    Object.assign(newMessage, { busy: false, error: '', open: true });
    void loadPeople();
  }

  async function submitNewMessage(memberIds) {
    newMessage.busy = true;
    newMessage.error = '';
    try {
      await startDirect(memberIds);
      newMessage.open = false;
    } catch (error) {
      newMessage.error = channelErrorMessage(error, 'The conversation could not open.');
    } finally {
      newMessage.busy = false;
    }
  }

  async function chooseJump(option) {
    if (option.kind === 'person') {
      try {
        await startDirect([option.personId]);
      } catch (error) {
        loadError.value = channelErrorMessage(error, 'The conversation could not open.');
      }
      return;
    }
    await router.push(option.to);
  }

  provide(CHAT_SHELL_KEY, reactive({
    chooseJump,
    loadPeople,
    openNewMessage,
    people,
    refresh: () => load({ quiet: true }),
    sidebar,
  }));

  let stopLive = null;
  onMounted(() => {
    void load();
    const deferred = deferWhileHidden(() => load({ quiet: true }));
    const stopUpdates = createWorkspaceLiveUpdates({ apiClient, areas: ['chat', 'projects'], debounceMs: 300, getToken: () => authSession.state.token, onChange: deferred.run });
    stopLive = () => {
      stopUpdates();
      deferred.stop();
    };
  });
  onBeforeUnmount(() => {
    stopLive?.();
  });

  return { chooseJump, load, loaded, loadError, loadPeople, newMessage, openNewMessage, people, sidebar, submitNewMessage };
}
