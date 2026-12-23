<script setup>
import { computed } from 'vue';

import { renderCommentHtml } from '../../lib/rich-content/comment-markdown.js';
import MessageContent from '../rich-content/MessageContent.vue';

// A stored Requirements comment: Markdown with inline tags, rendered to sanitized HTML.
const props = defineProps({
  body: { default: '', type: String },
  generated: { default: false, type: Boolean },
});

const html = computed(() => renderCommentHtml(props.body));
</script>

<template>
  <MessageContent class="rq-comment-md" :generated="generated" :html="html" />
</template>
