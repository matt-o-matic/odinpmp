import assert from 'node:assert/strict';
import test from 'node:test';

import { clampSidebarWidth, readSidebarWidth, SIDEBAR_WIDTH, sidebarWidthForKey, writeSidebarWidth } from '../src/lib/chat/sidebar-width.js';

// The Odin Chat sidebar's width: kept between its limits, never more than half the window, kept
// on this device, and changed by the arrow, Home and End keys on its edge.

function memoryStorage() {
  const values = new Map();
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
}

test('a width stays between the limits and leaves the conversation half the window', () => {
  assert.equal(clampSidebarWidth(100), SIDEBAR_WIDTH.min);
  assert.equal(clampSidebarWidth(900), SIDEBAR_WIDTH.max);
  assert.equal(clampSidebarWidth(300.4), 300);
  assert.equal(clampSidebarWidth(Number.NaN), SIDEBAR_WIDTH.default);
  assert.equal(clampSidebarWidth(500, 800), 400);
  assert.equal(clampSidebarWidth(500, 300), SIDEBAR_WIDTH.min);
});

test('the width is remembered on this device, and storage that fails leaves the default', () => {
  const storage = memoryStorage();
  assert.equal(readSidebarWidth(storage), SIDEBAR_WIDTH.default);
  writeSidebarWidth(storage, 320);
  assert.equal(readSidebarWidth(storage), 320);
  storage.setItem('odin.chat.sidebarWidth', '9999');
  assert.equal(readSidebarWidth(storage), SIDEBAR_WIDTH.max);
  storage.setItem('odin.chat.sidebarWidth', 'wide');
  assert.equal(readSidebarWidth(storage), SIDEBAR_WIDTH.default);
  const broken = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  assert.equal(readSidebarWidth(broken), SIDEBAR_WIDTH.default);
  assert.doesNotThrow(() => writeSidebarWidth(broken, 300));
  assert.equal(readSidebarWidth(null), SIDEBAR_WIDTH.default);
});

test('arrow keys move the edge one step, Home and End go to the limits, other keys do nothing', () => {
  assert.equal(sidebarWidthForKey('ArrowRight', 256), 256 + SIDEBAR_WIDTH.step);
  assert.equal(sidebarWidthForKey('ArrowLeft', 256), 256 - SIDEBAR_WIDTH.step);
  assert.equal(sidebarWidthForKey('ArrowLeft', SIDEBAR_WIDTH.min), SIDEBAR_WIDTH.min);
  assert.equal(sidebarWidthForKey('Home', 300), SIDEBAR_WIDTH.min);
  assert.equal(sidebarWidthForKey('End', 300), SIDEBAR_WIDTH.max);
  assert.equal(sidebarWidthForKey('End', 300, 700), 350);
  assert.equal(sidebarWidthForKey('Enter', 300), null);
});
