import { test, expect } from '@playwright/test';
import { newDocument, commitView, dateInZone } from '../src/domain/sync-model.js';
import { DEFAULT_THEME_ID, resolveTheme } from '../src/domain/themes.js';

const CACHE_KEY = 'floating-todo/v3-preview';
const HOLO = 'cyberpunk-hologram';
const UA_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';

function buildDoc(settings) {
  const doc = newDocument();
  const base = {
    schemaVersion: 3, selectedDay: 'today', projects: [], tags: [], colorCounters: { projects: 0, tags: 0 },
    itemsByDay: { today: [], tomorrow: [], dayAfterTomorrow: [] }, recurringItems: [],
    settings: { appearance: 'light', opacity: 0.7 }, memo: { text: '', expanded: false }, lastActiveDate: dateInZone(),
  };
  const view = {
    ...base,
    itemsByDay: {
      today: [{ id: 'a', title: '主题预览任务', detail: '', time: '09:30', completed: false, createdAt: 1, projectId: null, tagIds: [] }],
      tomorrow: [], dayAfterTomorrow: [],
    },
    settings: { ...base.settings, ...settings },
  };
  commitView(doc, base, view);
  return doc;
}

/** Seeds storage and a minimal Tauri bridge; `mac` fakes a macOS desktop app (window controls, native surface IPC). */
async function boot(page, settings, { mac = false } = {}) {
  await page.addInitScript(({ key, rawDoc, mac, ua }) => {
    if (mac) Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
    if (!localStorage.getItem(key)) localStorage.setItem(key, rawDoc);
    window.__surfaceCalls = [];
    if (mac) window.__TAURI_INTERNALS__ = {};
    window.__TAURI__ = { core: { invoke: async (cmd, args) => {
      if (cmd === 'set_window_surface') {
        window.__surfaceCalls.push(args);
        return args.liquidGlass ? 'liquid' : 'flat';
      }
      if (cmd === 'storage_load') return localStorage.getItem(key);
      if (cmd === 'storage_save') { localStorage.setItem(key, args.json); return 1; }
      if (cmd === 'export_data') window.__backup = args.json;
      if (cmd === 'take_pending_deep_links') return [];
      return null;
    } } };
  }, { key: CACHE_KEY, rawDoc: JSON.stringify(buildDoc(settings)), mac, ua: UA_MAC });
  await page.goto('/');
  await expect(page.locator('.row')).toBeVisible();
}
const settings = async (page) => {
  await page.locator('[data-act="settings"]').click();
  await expect(page.locator('.settings')).toBeVisible();
};
const storedSettings = (page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key)).local.settings, CACHE_KEY);
const cssOpacity = (page) => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--opacity').trim());
const cssToken = (page, name) => page.evaluate((token) => getComputedStyle(document.documentElement).getPropertyValue(token).trim(), name);

test('an unknown theme id falls back to the default theme with every appearance row available', async ({ page }) => {
  await boot(page, { themeId: 'removed-in-a-later-version' });
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-theme-pack', DEFAULT_THEME_ID);
  await expect(root).toHaveAttribute('data-theme', 'light');

  await settings(page);
  await expect(page.locator(`[data-theme-id="${DEFAULT_THEME_ID}"]`)).toHaveClass(/on/);
  await expect(page.locator('[data-appearance-row]')).toBeVisible();
  await expect(page.locator('[data-bg-row]')).toBeVisible();
  await expect(page.locator('[data-ap="light"]')).toHaveClass(/on/);
});

test('cyberpunk-hologram forces dark, starts at its own opacity and hides the rows it overrides', async ({ page }) => {
  const preset = resolveTheme(HOLO);
  await boot(page, { themeId: HOLO }, { mac: true });
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-theme-pack', HOLO);
  await expect(root).toHaveAttribute('data-theme', 'dark');
  await expect(root).toHaveAttribute('data-resolved-theme', 'dark');
  // On the desktop the panel is a 30% field, so plates stay dark to keep text readable.
  expect(await cssToken(page, '--holo-plate')).toBe('4, 10, 24');
  await expect(Number(await cssOpacity(page))).toBeCloseTo(preset.opacity, 2);

  await settings(page);
  await expect(page.locator(`[data-theme-id="${HOLO}"]`)).toHaveClass(/on/);
  await expect(page.locator('[data-appearance-row]')).toBeHidden();
  await expect(page.locator('[data-bg-row]')).toBeHidden();
  await expect(page.locator('[data-opacity-label]')).toHaveText(`${Math.round(preset.opacity * 100)}%`);
  await expect(page.locator('#op-range')).toHaveValue(String(preset.opacity));

  // Back on the default theme the user's own light preference and opacity return untouched.
  await page.locator(`[data-theme-id="${DEFAULT_THEME_ID}"]`).click();
  await expect(root).toHaveAttribute('data-theme-pack', DEFAULT_THEME_ID);
  await expect(root).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('[data-appearance-row]')).toBeVisible();
  await expect(page.locator('[data-bg-row]')).toBeVisible();
  await expect(page.locator('[data-ap="light"]')).toHaveClass(/on/);
  await expect(page.locator('[data-opacity-label]')).toHaveText('70%');
  await expect.poll(() => storedSettings(page)).toMatchObject({ themeId: DEFAULT_THEME_ID, appearance: 'light', opacity: 0.7 });
});

test('the opacity slider remembers its value per theme instead of overwriting the global one', async ({ page }) => {
  await boot(page, { themeId: HOLO }, { mac: true });
  await settings(page);
  const setOpacity = async (value) => {
    await page.locator('#op-range').fill(String(value));
    await page.locator('#op-range').dispatchEvent('input');
  };

  await setOpacity(0.5);
  await expect(page.locator('[data-opacity-label]')).toHaveText('50%');
  await expect.poll(() => storedSettings(page)).toMatchObject({ opacity: 0.7, themeId: HOLO, themeOpacity: { [HOLO]: 0.5 } });

  await page.locator(`[data-theme-id="${DEFAULT_THEME_ID}"]`).click();
  await expect(page.locator('[data-opacity-label]')).toHaveText('70%');
  await setOpacity(0.8);
  await expect.poll(() => storedSettings(page)).toMatchObject({ themeId: DEFAULT_THEME_ID, opacity: 0.8, themeOpacity: { [HOLO]: 0.5 } });

  // The slider jumps with the theme and the applied opacity follows.
  await page.locator(`[data-theme-id="${HOLO}"]`).click();
  await expect(page.locator('[data-opacity-label]')).toHaveText('50%');
  await expect(page.locator('#op-range')).toHaveValue('0.5');
  expect(Number(await cssOpacity(page))).toBeCloseTo(0.5, 2);
});

for (const corrupt of ['not-a-map', []]) {
  test(`a corrupt themeOpacity value (${JSON.stringify(corrupt)}) is replaced by the slider and the value survives a reload`, async ({ page }) => {
    await boot(page, { themeId: HOLO, themeOpacity: corrupt }, { mac: true });
    await settings(page);
    await page.locator('#op-range').fill('0.5');
    await page.locator('#op-range').dispatchEvent('input');
    await expect(page.locator('[data-opacity-label]')).toHaveText('50%');
    // A string throws on write and an array drops the key on save, so the value has to land on a fresh object.
    await expect.poll(() => storedSettings(page)).toMatchObject({ themeOpacity: { [HOLO]: 0.5 } });

    await page.reload();
    await expect(page.locator('.row')).toBeVisible();
    await settings(page);
    await expect(page.locator('#op-range')).toHaveValue('0.5');
  });
}

test('backup export carries the theme id in settings', async ({ page }) => {
  await boot(page, { themeId: HOLO }, { mac: true });
  await settings(page);
  await page.locator('[data-s="export"]').click();
  const exported = await page.evaluate(() => JSON.parse(window.__backup).settings);
  expect(exported.themeId).toBe(HOLO);
  expect(exported.appearance).toBe('light');
  expect(exported.opacity).toBe(0.7);
});

test('on macOS the flat theme preset never requests native Liquid Glass and the default theme restores it', async ({ page }) => {
  await boot(page, { themeId: HOLO }, { mac: true });
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-surface', 'flat');
  await expect(root).toHaveAttribute('data-native-glass', 'off');
  await expect.poll(() => page.evaluate(() => window.__surfaceCalls.length)).toBeGreaterThan(0);
  for (const call of await page.evaluate(() => window.__surfaceCalls)) {
    expect(call.liquidGlass).toBe(false);
    expect(call.theme).toBe('dark');
    expect(call.customBg).toBeNull();
  }

  await settings(page);
  await expect(page.locator('[data-shadow-row]')).toBeVisible();
  await page.locator(`[data-theme-id="${DEFAULT_THEME_ID}"]`).click();
  await expect(root).toHaveAttribute('data-surface', 'liquid');
  await expect(root).toHaveAttribute('data-native-glass', 'liquid');
  await expect(page.locator('[data-shadow-row]')).toBeHidden();
  const last = await page.evaluate(() => window.__surfaceCalls.at(-1));
  expect(last.liquidGlass).toBe(true);
  expect(last.theme).toBe('light');
});

test('the default theme carries no hologram sweep', async ({ page }) => {
  await boot(page, {}, { mac: true });
  const name = await page.locator('.panel').evaluate((el) => getComputedStyle(el, '::after').animationName);
  expect(name).toBe('none');
});

test('the hologram sweep lights up the scanlines it passes, and reduced motion disables it', async ({ page }) => {
  // The overlay stays still so its lit line pattern keeps the surface's phase; only the glow band (second
  // background layer) and the mask window that reveals the lit lines travel, and they share every keyframe.
  const sweep = (selector) => page.locator(selector).first().evaluate((el) => {
    const style = getComputedStyle(el, '::after');
    return {
      name: style.animationName,
      transform: style.transform,
      zIndex: style.zIndex,
      litLines: style.backgroundImage.includes('repeating-linear-gradient'),
      band: style.backgroundPosition.split(',')[1]?.trim(),
      window: style.webkitMaskPosition.trim(),
      display: style.display,
    };
  });
  const panelSweep = () => sweep('.panel');

  await boot(page, { themeId: HOLO }, { mac: true });
  const first = await panelSweep();
  expect(first.name).toBe('holo-sweep');
  // Lit lines sit between the surface and the content, so plates and text are never crossed.
  expect(first.zIndex).toBe('-1');
  expect(first.litLines).toBe(true);
  // The beam travels down the panel while the overlay itself stays put.
  await expect.poll(async () => (await panelSweep()).band, { timeout: 5000 }).not.toBe(first.band);
  const later = await panelSweep();
  expect(later.transform).toBe(first.transform);
  expect(later.window).toBe(later.band);

  // Floating cards sweep too (they are not clipped like the panel).
  await page.locator('[data-act="collapse"]').click();
  await expect(page.locator('html')).toHaveAttribute('data-window-mode', 'mini');
  const card = await sweep('.mini-bar');
  expect(card.name).toBe('holo-sweep-card');
  expect(card.litLines).toBe(true);
  await expect.poll(async () => (await sweep('.mini-bar')).band, { timeout: 5000 }).not.toBe(card.band);
  expect((await sweep('.mini-bar')).window).not.toBe(card.window);
  // In floating mode the panel shell itself must not sweep on top of the cards.
  expect((await panelSweep()).name).toBe('none');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(page.locator('.mini-bar').evaluate((el) => getComputedStyle(el, '::after').display)).resolves.toBe('none');
});

test.describe('on a phone', () => {
  test.use({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });

  test('the hologram theme lifts its plates, because the mobile panel is opaque and rows have no outline', async ({ page }) => {
    await boot(page, { themeId: HOLO });
    await expect(page.locator('html')).toHaveAttribute('data-platform-style', 'ios-hig');
    expect(await cssToken(page, '--opacity')).toBe('1');
    // Android rows have a transparent border and iOS groups have no separator, so a plate darker than the
    // panel would be invisible there: phones use a lighter one than the desktop's 4, 10, 24.
    expect(await cssToken(page, '--holo-plate')).toBe('22, 36, 64');
    expect(await cssToken(page, '--row-bg-alpha')).toBe('0.72');
  });
});
