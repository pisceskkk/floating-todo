import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { newDocument, commitView, dateInZone } from '../src/domain/sync-model.js';

const CACHE_KEY = 'floating-todo/v3-preview';
function buildDoc(extraSettings = {}, { injectLegacy = null } = {}) {
  const doc = newDocument();
  const base = {
    schemaVersion: 3, selectedDay: 'today', projects: [], tags: [], colorCounters: { projects: 0, tags: 0 },
    itemsByDay: { today: [], tomorrow: [], dayAfterTomorrow: [] }, recurringItems: [],
    settings: { appearance: 'light', opacity: 0.7 }, memo: { text: '', expanded: false }, lastActiveDate: dateInZone(),
  };
  const view = {
    ...base,
    itemsByDay: { today: [{ id: 'a', title: '检查圆角与分类', detail: '', time: null, completed: false, createdAt: 1, projectId: 'p', tagIds: ['t'] }], tomorrow: [], dayAfterTomorrow: [] },
    projects: [{ id: 'p', name: '桌面工具', color: '#397fe5' }],
    tags: [{ id: 't', name: '重要', color: '#ae65d6' }],
    settings: { ...base.settings, ...extraSettings },
  };
  commitView(doc, base, view);
  if (injectLegacy) {
    Object.assign(doc.local.settings, injectLegacy);
  }
  return doc;
}

async function boot(page, extraSettings = {}, options = {}) {
  const rawDoc = JSON.stringify(buildDoc(extraSettings, options));
  await page.addInitScript(({ key, rawDoc }) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, rawDoc);
    window.__TAURI__ = { core: { invoke: async (cmd, args) => {
      if (cmd === 'export_data') window.__backup = args.json;
      if (cmd === 'import_data') return window.__import;
    } } };
  }, { key: CACHE_KEY, rawDoc });
  await page.goto('/'); await expect(page.locator('.row')).toBeVisible();
}
async function settings(page) { await page.locator('[data-act="settings"]').click(); }
async function closeSettings(page) { await page.locator('[data-s="close"]').click(); }
const shadow = page => page.locator('.panel').evaluate(el => getComputedStyle(el).boxShadow);

test('default opacity is 70%, surface switcher is hidden, legacy frosted-glass is migrated, and flat shadow persists', async ({ page }) => {
  // Fresh boot (no pre-seeded storage) verifies true default opacity = 70% (0.7) and flat shadow on web/Windows.
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'flat');
  await expect(page.locator('html')).toHaveAttribute('data-shadow', 'on');
  const defaultCssOpacity = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--opacity').trim());
  expect(defaultCssOpacity).toBe('0.7');
  expect(await shadow(page)).not.toBe('none');

  await settings(page);
  // Zero user-facing surface/backdrop style selectors in Settings (the default preset is itself named 液态玻璃).
  await expect(page.locator('.settings [data-surface]')).toHaveCount(0);
  await expect(page.locator('.settings')).not.toContainText('界面样式');
  await expect(page.locator('.settings')).not.toContainText('毛玻璃');
  await expect(page.locator('.settings')).not.toContainText('平面阴影');
  // Opacity slider defaults to 70%.
  await expect(page.locator('[data-opacity-label]')).toHaveText('70%');
  await expect(page.locator('#op-range')).toHaveValue('0.7');
  // Flat shadow toggle is visible and interactive.
  await expect(page.locator('[data-shadow-row]')).toBeVisible();
  const toggle = page.getByRole('switch', { name: '窗口阴影' });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.click();
  expect(await shadow(page)).toBe('none');
  await expect(toggle).toHaveAttribute('aria-checked', 'false');

  await closeSettings(page); await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'flat');
  await expect(page.locator('html')).toHaveAttribute('data-shadow', 'off');
});

test('legacy persisted frosted-glass preference is cleaned up on boot and excluded from backup export', async ({ page }) => {
  await boot(page, {}, { injectLegacy: { surfaceStyle: 'glass', vibrancy: true } });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'flat');

  const stored = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), CACHE_KEY);
  expect('surfaceStyle' in stored.local.settings).toBe(false);
  expect('vibrancy' in stored.local.settings).toBe(false);

  await settings(page);
  await page.locator('[data-s="export"]').click();
  const exported = await page.evaluate(() => JSON.parse(window.__backup).settings);
  expect('surfaceStyle' in exported).toBe(false);
  expect('vibrancy' in exported).toBe(false);
  expect(exported.opacity).toBe(0.7);
});

test('flat shadow opacity slider modulates card background alpha without frosted-glass blur', async ({ page }) => {
  await boot(page);
  const output = resolve('test-results/shadow-previews'); mkdirSync(output, { recursive: true });

  for (const theme of ['light', 'dark']) {
    await settings(page);
    await page.locator(`[data-ap="${theme}"]`).click();
    await closeSettings(page);

    const panel = await page.locator('.panel').boundingBox();
    expect(panel.x).toBe(12); expect(panel.y).toBe(12); expect(panel.width).toBe(316);
    const metrics = await page.locator('.panel').evaluate(el => ({
      radius: getComputedStyle(el).borderRadius,
      clip: getComputedStyle(el, '::before').clipPath,
      blur: getComputedStyle(el, '::before').backdropFilter,
      bg: getComputedStyle(el, '::before').backgroundColor,
    }));
    expect(metrics.radius).toBe('24px');
    expect(metrics.clip).toBe('inset(0px round 24px)');
    expect(metrics.blur).toBe('none');
    expect(metrics.bg).toContain('0.7');

    // Adjusting opacity slider cleanly modulates card background alpha.
    await settings(page);
    await page.locator('#op-range').fill('0.3');
    await page.locator('#op-range').dispatchEvent('input');
    await expect(page.locator('[data-opacity-label]')).toHaveText('30%');
    await closeSettings(page);
    const lowBg = await page.locator('.panel').evaluate(el => getComputedStyle(el, '::before').backgroundColor);
    expect(lowBg).toContain('0.3');

    await settings(page);
    await page.locator('#op-range').fill('0.95');
    await page.locator('#op-range').dispatchEvent('input');
    await expect(page.locator('[data-opacity-label]')).toHaveText('95%');
    await closeSettings(page);
    const highBg = await page.locator('.panel').evaluate(el => getComputedStyle(el, '::before').backgroundColor);
    expect(highBg).toContain('0.95');

    // Restore 70% default before screenshots.
    await settings(page);
    await page.locator('#op-range').fill('0.7');
    await page.locator('#op-range').dispatchEvent('input');
    await closeSettings(page);

    await page.screenshot({ path: `${output}/flat-${theme}-on.png`, omitBackground: true });
    await settings(page);
    await expect(page.locator('.overlay')).toHaveCSS('border-radius', '24px');
    await expect(page.locator('.overlay')).toHaveCSS('overflow', 'hidden');
    await page.screenshot({ path: `${output}/flat-${theme}-settings.png`, omitBackground: true });
    await page.getByRole('switch', { name: '窗口阴影' }).click(); await closeSettings(page);
    await page.screenshot({ path: `${output}/flat-${theme}-off.png`, omitBackground: true });
    expect(await shadow(page)).toBe('none');
    await settings(page); await page.getByRole('switch', { name: '窗口阴影' }).click(); await closeSettings(page);
  }

  await settings(page); await page.locator('[data-s="categories"]').click();
  await page.setViewportSize({ width: 220, height: 180 });
  const dialog = await page.getByRole('dialog').boundingBox();
  expect(dialog.x).toBeGreaterThanOrEqual(12); expect(dialog.x + dialog.width).toBeLessThanOrEqual(208);
  expect(dialog.y + dialog.height).toBeLessThanOrEqual(168);
  expect(await page.getByRole('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: `${output}/compact-manager.png`, omitBackground: true });
});

test('macOS native Liquid Glass activates automatically with 70% default opacity, adjustable slider, and zero surface switcher', async ({ page }) => {
  const rawDoc = JSON.stringify(buildDoc({}, { injectLegacy: { surfaceStyle: 'flat', vibrancy: true } }));
  await page.addInitScript(({ key, rawDoc }) => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
      configurable: true,
    });
    if (!localStorage.getItem(key)) localStorage.setItem(key, rawDoc);
    window.__surfaceCalls = [];
    window.__TAURI_INTERNALS__ = {};
    window.__TAURI__ = {
      core: {
        invoke: async (cmd, args) => {
          if (cmd === 'set_window_surface') {
            window.__surfaceCalls.push(args);
            return args.liquidGlass ? 'liquid' : 'flat';
          }
          if (cmd === 'storage_load') return localStorage.getItem(key);
          if (cmd === 'storage_save') { localStorage.setItem(key, args.json); return 1; }
          if (cmd === 'take_pending_deep_links') return [];
        },
      },
    };
  }, { key: CACHE_KEY, rawDoc });

  await page.goto('/');
  await expect(page.locator('.row')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'liquid');
  await expect(page.locator('html')).toHaveAttribute('data-native-glass', 'liquid');

  const initialBg = await page.locator('.panel').evaluate(el => getComputedStyle(el, '::before').backgroundImage);
  await settings(page);
  await expect(page.locator('.settings [data-surface]')).toHaveCount(0);
  await expect(page.locator('[data-shadow-row]')).toBeHidden();
  await expect(page.locator('[data-opacity-label]')).toHaveText('70%');

  await page.locator('#op-range').fill('0.25');
  await page.locator('#op-range').dispatchEvent('input');
  await expect(page.locator('[data-opacity-label]')).toHaveText('25%');
  await closeSettings(page);

  await expect.poll(() => page.evaluate(() => window.__surfaceCalls.at(-1)?.opacity)).toBeCloseTo(0.25, 2);
  const lowBg = await page.locator('.panel').evaluate(el => getComputedStyle(el, '::before').backgroundImage);
  expect(lowBg).not.toBe(initialBg);

  await settings(page);
  await page.locator('#op-range').fill('0.95');
  await page.locator('#op-range').dispatchEvent('input');
  await closeSettings(page);

  await expect.poll(() => page.evaluate(() => window.__surfaceCalls.at(-1)?.opacity)).toBeCloseTo(0.95, 2);
  const highBg = await page.locator('.panel').evaluate(el => getComputedStyle(el, '::before').backgroundImage);
  expect(highBg).not.toBe(lowBg);
  expect(highBg).not.toBe(initialBg);
});

test('older macOS without NSGlassEffectView degrades gracefully to flat shadow', async ({ page }) => {
  const rawDoc = JSON.stringify(buildDoc());
  await page.addInitScript(({ key, rawDoc }) => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
      configurable: true,
    });
    if (!localStorage.getItem(key)) localStorage.setItem(key, rawDoc);
    window.__TAURI_INTERNALS__ = {};
    window.__TAURI__ = {
      core: {
        invoke: async (cmd, args) => {
          if (cmd === 'set_window_surface') return 'flat';
          if (cmd === 'storage_load') return localStorage.getItem(key);
          if (cmd === 'storage_save') { localStorage.setItem(key, args.json); return 1; }
          if (cmd === 'take_pending_deep_links') return [];
        },
      },
    };
  }, { key: CACHE_KEY, rawDoc });

  await page.goto('/');
  await expect(page.locator('.row')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'flat');
  await expect(page.locator('html')).toHaveAttribute('data-native-glass', 'off');
  await settings(page);
  await expect(page.locator('.settings [data-surface]')).toHaveCount(0);
  await expect(page.locator('[data-shadow-row]')).toBeVisible();
});

test('opening Settings while macOS Liquid Glass IPC is pending never flashes shadow toggle and syncs on settle', async ({ page }) => {
  const rawDoc = JSON.stringify(buildDoc());
  await page.addInitScript(({ key, rawDoc }) => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
      configurable: true,
    });
    if (!localStorage.getItem(key)) localStorage.setItem(key, rawDoc);
    window.__surfaceResolvers = [];
    window.__TAURI_INTERNALS__ = {};
    window.__TAURI__ = {
      core: {
        invoke: (cmd, args) => {
          if (cmd === 'set_window_surface') {
            return new Promise((resolve) => {
              window.__surfaceResolvers.push(resolve);
            });
          }
          if (cmd === 'storage_load') return Promise.resolve(localStorage.getItem(key));
          if (cmd === 'storage_save') { localStorage.setItem(key, args.json); return Promise.resolve(1); }
          if (cmd === 'take_pending_deep_links') return Promise.resolve([]);
          return Promise.resolve(null);
        },
      },
    };
  }, { key: CACHE_KEY, rawDoc });

  await page.goto('/');
  await expect(page.locator('.row')).toBeVisible();

  // Open Settings BEFORE set_window_surface resolves: shadow toggle must already be hidden on macOS.
  await settings(page);
  await expect(page.locator('[data-shadow-row]')).toBeHidden();

  // Resolve to 'liquid': stays hidden and html reflects liquid surface.
  await page.evaluate(() => {
    while (window.__surfaceResolvers.length) window.__surfaceResolvers.shift()('liquid');
  });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'liquid');
  await expect(page.locator('[data-shadow-row]')).toBeHidden();
});

test('opening Settings while older macOS fallback IPC is pending reveals shadow toggle automatically on flat settle', async ({ page }) => {
  const rawDoc = JSON.stringify(buildDoc());
  await page.addInitScript(({ key, rawDoc }) => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
      configurable: true,
    });
    if (!localStorage.getItem(key)) localStorage.setItem(key, rawDoc);
    window.__surfaceResolvers = [];
    window.__TAURI_INTERNALS__ = {};
    window.__TAURI__ = {
      core: {
        invoke: (cmd, args) => {
          if (cmd === 'set_window_surface') {
            return new Promise((resolve) => {
              window.__surfaceResolvers.push(resolve);
            });
          }
          if (cmd === 'storage_load') return Promise.resolve(localStorage.getItem(key));
          if (cmd === 'storage_save') { localStorage.setItem(key, args.json); return Promise.resolve(1); }
          if (cmd === 'take_pending_deep_links') return Promise.resolve([]);
          return Promise.resolve(null);
        },
      },
    };
  }, { key: CACHE_KEY, rawDoc });

  await page.goto('/');
  await expect(page.locator('.row')).toBeVisible();

  await settings(page);
  await expect(page.locator('[data-shadow-row]')).toBeHidden();

  // Resolve to 'flat' (macOS < 26 fallback): open Settings syncs live without reopening.
  await page.evaluate(() => {
    while (window.__surfaceResolvers.length) window.__surfaceResolvers.shift()('flat');
  });
  await expect(page.locator('html')).toHaveAttribute('data-surface', 'flat');
  await expect(page.locator('[data-shadow-row]')).toBeVisible();
});

test('null or blank persisted opacity falls back to 70% instead of 0% in Settings and chrome', async ({ page }) => {
  await boot(page, { opacity: null });
  const cssOpacity = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--opacity').trim());
  expect(cssOpacity).toBe('0.7');
  await settings(page);
  await expect(page.locator('[data-opacity-label]')).toHaveText('70%');
  await expect(page.locator('#op-range')).toHaveValue('0.7');
});
