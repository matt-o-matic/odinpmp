// The width of Odin Chat's sidebar on wide screens, in pixels. The person drags its edge or uses
// the arrow keys on it; the width stays on this device. Storage can be missing or refuse access
// (a private window, blocked site data); then the default width is used.
export const SIDEBAR_WIDTH = Object.freeze({ default: 256, max: 512, min: 192, step: 16 });

const KEY = 'odin.chat.sidebarWidth';

// Keeps a width between the limits and leaves the conversation at least half the window.
export function clampSidebarWidth(width, viewportWidth = Infinity) {
  const max = Math.max(SIDEBAR_WIDTH.min, Math.min(SIDEBAR_WIDTH.max, Math.floor(viewportWidth / 2)));
  const value = Number.isFinite(width) ? Math.round(width) : SIDEBAR_WIDTH.default;
  return Math.min(max, Math.max(SIDEBAR_WIDTH.min, value));
}

export function readSidebarWidth(storage) {
  try {
    const stored = Number.parseInt(storage?.getItem(KEY) ?? '', 10);
    return Number.isFinite(stored) ? clampSidebarWidth(stored) : SIDEBAR_WIDTH.default;
  } catch {
    return SIDEBAR_WIDTH.default;
  }
}

export function writeSidebarWidth(storage, width) {
  try {
    storage?.setItem(KEY, String(clampSidebarWidth(width)));
  } catch {
    // Not remembered; the width still applies until the page closes.
  }
}

// The new width for a key on the resize handle, or null for keys it does not use.
export function sidebarWidthForKey(key, width, viewportWidth = Infinity) {
  const next = {
    ArrowLeft: width - SIDEBAR_WIDTH.step,
    ArrowRight: width + SIDEBAR_WIDTH.step,
    End: SIDEBAR_WIDTH.max,
    Home: SIDEBAR_WIDTH.min,
  }[key];
  return next === undefined ? null : clampSidebarWidth(next, viewportWidth);
}
