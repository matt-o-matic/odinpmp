// Task access links this browser has opened, so the app's sign-in page can offer them again.
// Newest first, at most ten. Storage can be
// missing or refuse access (a private window, blocked site data); then nothing is remembered.

const KEY = 'odin.accessLinks.v1';
const MAX_LINKS = 10;
const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function read(storage) {
  try {
    const value = JSON.parse(storage?.getItem(KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((token) => typeof token === 'string' && TOKEN.test(token)) : [];
  } catch {
    return [];
  }
}

function write(storage, tokens) {
  try {
    if (!storage) return;
    if (tokens.length) storage.setItem(KEY, JSON.stringify(tokens));
    else storage.removeItem(KEY);
  } catch {
    // Nothing to do: the list is a convenience.
  }
}

/** The remembered tokens, newest first. */
export function rememberedLinkTokens(storage = defaultStorage()) {
  return read(storage);
}

/** Remembers a token that just opened, as the newest. */
export function rememberLinkToken(token, storage = defaultStorage()) {
  if (!TOKEN.test(String(token ?? ''))) return;
  write(storage, [token, ...read(storage).filter((entry) => entry !== token)].slice(0, MAX_LINKS));
}

/** Forgets tokens: ones that no longer work, or one the person removes. */
export function forgetLinkTokens(tokens, storage = defaultStorage()) {
  const drop = new Set(tokens ?? []);
  if (!drop.size) return;
  write(storage, read(storage).filter((token) => !drop.has(token)));
}

/** Problems that mean the link will never open again. */
export function isDeadLinkProblem(problem) {
  return ['expired', 'not-found', 'revoked'].includes(problem?.kind);
}
