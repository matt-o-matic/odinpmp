import { renderCommentHtml, webLinksInText } from './comment-markdown.js';
import { registerFile } from '../projects/file-actions.js';

// Skip examples even when the same URL also appears in prose. A plain prompt can
// contain literal Markdown links too. Leave those exactly as the person typed them.
function* unquotedLinks(text, plain = false) {
  const quoted = text.matchAll(/(?:^|\n)(?: {4}|\t).*|```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|(`{1,2})(?!`)[\s\S]*?(?<!`)\1(?!`)|\[[^\[\]\n]*\]\([^\n]*?\)/g);
  let range = quoted.next().value;
  for (const match of webLinksInText(text)) {
    while (range && range.index + range[0].length <= match.index) range = quoted.next().value;
    if (range && range.index < match.lastIndex && (plain || range[0][0] !== '[')) continue;
    yield match;
  }
}

// Older HTML comments and the sender's own AI Workspace turns can contain plain text URLs.
// Work only on text nodes so the original markup, mentions and custom labels survive.
function linkPlainText(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.parentElement?.closest('a, pre, code, .mention') && /https?:\/\/|www\./i.test(node.data)) nodes.push(node);
  }
  for (const node of nodes) {
    const text = node.data;
    let offset = 0;
    for (const match of unquotedLinks(text, true)) {
      if (!/^(https?:\/\/|www\.)/i.test(match.raw)) continue;
      const anchor = document.createElement('a');
      anchor.href = match.url;
      anchor.textContent = match.raw;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
      node.before(text.slice(offset, match.index), anchor);
      offset = match.lastIndex;
    }
    if (offset) node.data = text.slice(offset);
  }
}

// Change just the address in the Markdown source. An outside page cannot add markup,
// tag a person, or call @Odin through its title. Check the result against the intended DOM
// so ambiguous source stays as written.
function labeledMarkdown(source, labels, expected) {
  let value = '';
  let offset = 0;
  for (const { index, lastIndex, raw } of unquotedLinks(source)) {
    const link = labels.get(raw);
    if (!link || index < offset || source.slice(index - 2, index) === '](') continue;
    const label = link.title.replace(/[&<>@\[\]\\`*_~|]/g, (char) => `&#${char.charCodeAt(0)};`);
    if (source[index - 1] === '[' && source.startsWith('](', lastIndex)) {
      value += source.slice(offset, index) + label;
      offset = lastIndex;
    } else {
      const angle = source[index - 1] === '<' && source[lastIndex] === '>';
      value += source.slice(offset, angle ? index - 1 : index) + `[${label}](<${link.href}>)`;
      offset = angle ? lastIndex + 1 : lastIndex;
    }
  }
  value += source.slice(offset);
  return renderCommentHtml(value) === expected ? value : source;
}

// The editor can save a pasted address as [address](address). Markdown also shortens
// some escaped characters in the visible label and supplies a scheme for bare domains.
function automaticAddress(anchor) {
  if (anchor.closest('pre, code') || anchor.childElementCount) return null;
  const label = anchor.textContent.trim();
  const href = anchor.getAttribute('href');
  if (!/^https?:\/\//i.test(href) || !label || /\s/.test(label)) return null;
  try {
    const url = new URL(href);
    if (url.username || url.password || url.href.length > 4096) return null;
    const shown = /^https?:\/\//i.test(label) ? label : url.protocol + '//' + label;
    if (new URL(shown).href !== url.href && decodeURI(href) !== label) return null;
    return url;
  } catch {
    return null;
  }
}

function addresses(root, apiOrigin, includeLabeledFiles = false) {
  const result = [];
  for (const anchor of root.querySelectorAll('a[href]')) {
    let url = automaticAddress(anchor);
    const automatic = Boolean(url);
    if (!url && includeLabeledFiles && !anchor.closest('pre, code') && !anchor.querySelector('code, img')) {
      let candidate;
      try { candidate = new URL(anchor.href); } catch { continue; }
      if (candidate && !candidate.username && !candidate.password && candidate.href.length <= 4096 &&
          [location.origin, apiOrigin].includes(candidate.origin) &&
          (candidate.searchParams.has('file') || /\/(files|documents)\//.test(candidate.pathname))) url = candidate;
    }
    if (!url) continue;
    url.hash = '';
    result.push({ anchor, automatic, href: url.href, local: url.origin === location.origin || url.origin === apiOrigin });
  }
  return result;
}

// Resolve websites once, when someone sends or edits a message. Save ordinary labeled
// links so opening a conversation never contacts the sender's site. Vault links stay raw.
export async function labelWebLinks(payload, lookup, apiBase, limit = 20_000) {
  const key = 'comment' in payload ? 'comment' : 'text' in payload ? 'text' : 'body';
  const source = payload[key];
  if (typeof document === 'undefined' || !source || !/\.|:\/\/\[/.test(source)) return payload;
  try {
    const html = key === 'comment';
    const template = document.createElement('template');
    template.innerHTML = html ? source : renderCommentHtml(source);
    if (html) linkPlainText(template.content);
    const links = addresses(template.content, new URL(apiBase).origin).filter((link) => !link.local);
    const urls = [...new Set(links.map((link) => link.href))];
    if (!urls.length) return payload;
    // Stay within the reader's 48-address allowance and the send timeout. Keep earlier
    // titles if a later group fails.
    const titles = new Map();
    const deadline = Date.now() + 5000;
    for (let start = 0; start < Math.min(48, urls.length); start += 8) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const group = urls.slice(start, start + 8);
      try {
        const result = await lookup(group, remaining);
        group.forEach((url, i) => titles.set(url, result.titles[i]));
      } catch {
        break;
      }
    }
    const labels = new Map();
    for (const { anchor, href } of links) {
      const title = titles.get(href);
      if (typeof title !== 'string' || !title.trim()) continue;
      labels.set(anchor.textContent, { href: anchor.getAttribute('href'), title });
      anchor.textContent = title;
    }
    if (!labels.size) return payload;
    const value = html ? template.innerHTML : labeledMarkdown(source, labels, template.innerHTML);
    return value && value.length <= limit ? { ...payload, [key]: value } : payload;
  } catch {
    // A failed title lookup must never prevent sending the message.
    return payload;
  }
}

// Batch links mounted together. Keep file lookups separate so a slow website cannot
// hold them up. No filename survives a render in a different session or workspace.
const batches = new Map();
function enqueue(key, lookup, url, apply) {
  let batch = batches.get(key);
  if (!batch) {
    batch = new Map();
    batches.set(key, batch);
    queueMicrotask(async () => {
      batches.delete(key);
      const urls = [...batch.keys()];
      for (let start = 0; start < urls.length; start += 8) {
        const group = urls.slice(start, start + 8).filter((href) => batch.get(href).some((entry) => entry.current()));
        if (!group.length) continue;
        try {
          const { titles, files } = await lookup(group);
          group.forEach((href, index) => {
            const title = titles?.[index];
            if (typeof title !== 'string' || !title.trim()) return;
            for (const entry of batch.get(href)) if (entry.current()) entry.set(title, files?.[index]);
          });
        } catch {
          // The address remains a working link when the lookup fails.
        }
      }
    });
  }
  if (!batch.has(url)) batch.set(url, []);
  batch.get(url).push(apply);
}

export function showMessageLinks(root, { apiOrigin, lookup, ownPrompt, scope, fileApi, token }) {
  linkPlainText(root);
  let current = true;
  const cleanup = [];
  for (const { anchor, automatic, href, local } of addresses(root, apiOrigin, true)) {
    // AI Workspace prompts are private to their author. Keep their input to the model literal.
    if (!local && !ownPrompt) continue;
    if (local) {
      const url = new URL(href);
      if (!url.searchParams.has('file') && !/\/(files|documents)\//.test(url.pathname)) continue;
    }
    enqueue(JSON.stringify([scope, local]), (urls) => lookup(urls, !local), href, {
      current: () => current && root.contains(anchor),
      set(title, selected) {
        if (automatic) {
          anchor.title = anchor.href;
          anchor.textContent = title;
        }
        if (!local || !selected || !fileApi) return;
        const source = { api: fileApi, file: { ...selected, fileName: title }, projectId: selected.projectId, token };
        registerFile(anchor, source);
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'message-file-actions bi bi-three-dots';
        more.setAttribute('aria-label', 'Actions for ' + title);
        registerFile(more, source);
        anchor.after(more);
        cleanup.push(() => {
          registerFile(anchor, null);
          more.remove();
        });
      },
    });
  }
  return () => {
    current = false;
    for (const dispose of cleanup) dispose();
  };
}
