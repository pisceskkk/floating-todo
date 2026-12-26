import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_THEME_ID, THEMES, resolveTheme } from '../src/domain/themes.js';

test('theme presets have unique kebab-case ids and the default preset comes first', () => {
  const ids = THEMES.map((theme) => theme.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.equal(DEFAULT_THEME_ID, 'default');
  assert.equal(THEMES[0].id, DEFAULT_THEME_ID);
});

test('every theme preset is a complete, well-formed manifest', () => {
  for (const theme of THEMES) {
    assert.equal(typeof theme.name, 'string');
    assert.ok(theme.name.trim().length > 0, `${theme.id} needs a display name`);
    assert.ok(['light', 'dark', null].includes(theme.appearance), `${theme.id} appearance`);
    assert.ok(['flat', null].includes(theme.surface), `${theme.id} surface`);
    assert.equal(typeof theme.customBg, 'boolean', `${theme.id} customBg`);
    assert.ok(
      theme.opacity === null || (Number.isFinite(theme.opacity) && theme.opacity > 0 && theme.opacity < 1),
      `${theme.id} opacity`,
    );
  }
});

test('the default preset leaves appearance, surface, background color and opacity to the user', () => {
  const theme = resolveTheme(DEFAULT_THEME_ID);
  assert.equal(theme.appearance, null);
  assert.equal(theme.surface, null);
  assert.equal(theme.customBg, true);
  assert.equal(theme.opacity, null);
});

test('unknown, empty and non-string theme ids fall back to the default preset', () => {
  for (const id of ['does-not-exist', '', undefined, null, 42, {}, ['default']]) {
    assert.equal(resolveTheme(id).id, DEFAULT_THEME_ID, String(id));
  }
});

test('cyberpunk-hologram forces dark, a flat surface, no custom background and a very transparent default', () => {
  const theme = resolveTheme('cyberpunk-hologram');
  assert.equal(theme.appearance, 'dark');
  assert.equal(theme.surface, 'flat');
  assert.equal(theme.customBg, false);
  assert.ok(theme.opacity !== null && theme.opacity <= 0.35);
});
