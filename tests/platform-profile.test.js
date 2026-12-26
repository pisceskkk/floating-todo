import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlatformProfile } from '../src/platform/platform-profile.js';
import { detectPlatform, applyPlatformClasses } from '../src/platform/platform.js';
import { createWindowChromeController } from '../src/platform/window-chrome.js';

test('createPlatformProfile returns accurate visualStyle, capabilities, and interaction matrix across all platforms', () => {
  const mac = createPlatformProfile(detectPlatform({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  }));
  assert.equal(mac.id, 'macos');
  assert.equal(mac.family, 'desktop');
  assert.equal(mac.visualStyle, 'macos-glass');
  assert.equal(mac.capabilities.windowControls, true);
  assert.equal(mac.capabilities.liquidGlass, true);
  assert.equal(mac.capabilities.desktopPin, false);
  assert.equal(mac.capabilities.clickThrough, true);
  assert.equal(mac.capabilities.autostart, true);
  assert.equal(mac.capabilities.miniBar, true);
  assert.equal(mac.capabilities.nativeUpdates, true);
  assert.equal(mac.capabilities.backupNative, true);
  assert.equal(mac.capabilities.lanSync, true);
  assert.equal(mac.capabilities.webdavSync, true);
  assert.equal(mac.capabilities.desktopShortcuts, true);
  assert.equal(mac.interaction.shortcutModifier, '⌘');
  assert.equal(mac.interaction.quickCaptureShortcut, '⌘⇧Space');
  assert.equal(mac.interaction.rowActionMode, 'hover-overlay');
  assert.equal(mac.interaction.trayLabel, '菜单栏图标');

  const win = createPlatformProfile(detectPlatform({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    platform: 'Win32',
    hasTauriInternals: true,
  }));
  assert.equal(win.id, 'windows');
  assert.equal(win.family, 'desktop');
  assert.equal(win.visualStyle, 'windows-fluent');
  assert.equal(win.capabilities.windowControls, true);
  assert.equal(win.capabilities.liquidGlass, false);
  assert.equal(win.capabilities.desktopPin, true);
  assert.equal(win.capabilities.miniBar, true);
  assert.equal(win.interaction.shortcutModifier, 'Ctrl');
  assert.equal(win.interaction.quickCaptureShortcut, 'Ctrl+Shift+Space');
  assert.equal(win.interaction.trayLabel, '系统托盘');

  const ios = createPlatformProfile(detectPlatform({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
    hasTauriInternals: true,
  }));
  assert.equal(ios.id, 'ios');
  assert.equal(ios.family, 'mobile');
  assert.equal(ios.visualStyle, 'ios-hig');
  assert.equal(ios.capabilities.windowControls, false);
  assert.equal(ios.capabilities.liquidGlass, false);
  assert.equal(ios.capabilities.desktopPin, false);
  assert.equal(ios.capabilities.clickThrough, false);
  assert.equal(ios.capabilities.autostart, false);
  assert.equal(ios.capabilities.miniBar, false);
  assert.equal(ios.capabilities.nativeUpdates, false);
  assert.equal(ios.capabilities.backupNative, true);
  assert.equal(ios.capabilities.lanSync, true);
  assert.equal(ios.capabilities.webdavSync, true);
  assert.equal(ios.capabilities.desktopShortcuts, false);
  assert.equal(ios.interaction.rowActionMode, 'menu-only');
  assert.equal(ios.interaction.modalPresentation, 'bottom-sheet');

  const android = createPlatformProfile(detectPlatform({
    userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)',
    hasTauriInternals: true,
  }));
  assert.equal(android.id, 'android');
  assert.equal(android.family, 'mobile');
  assert.equal(android.visualStyle, 'android-material');
  assert.equal(android.capabilities.windowControls, false);
  assert.equal(android.capabilities.miniBar, false);
  assert.equal(android.capabilities.lanSync, true);
  assert.equal(android.interaction.rowActionMode, 'menu-only');
  assert.equal(android.interaction.modalPresentation, 'material-dialog');
  assert.equal(android.interaction.toastPlacement, 'snackbar-bottom');

  const web = createPlatformProfile(detectPlatform({
    userAgent: '',
    platform: '',
    hasTauriInternals: false,
    hasTauri: false,
  }));
  assert.equal(web.id, 'web');
  assert.equal(web.family, 'web');
  assert.equal(web.visualStyle, 'web-clean');
  for (const [cap, enabled] of Object.entries(web.capabilities)) {
    assert.equal(enabled, false, `pure web capability ${cap} should be false`);
  }
});

test('applyPlatformClasses writes data-platform-style alongside legacy platform classes', () => {
  const classes = new Set();
  const root = {
    classList: { add: (...names) => { for (const n of names) classes.add(n); } },
    dataset: {},
  };
  applyPlatformClasses(detectPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }), root);
  assert.deepEqual([...classes], ['platform-windows']);
  assert.equal(root.dataset.platformStyle, 'windows-fluent');

  classes.clear();
  root.dataset = {};
  applyPlatformClasses(detectPlatform({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)' }), root);
  assert.deepEqual([...classes].sort(), ['platform-ios', 'platform-mobile']);
  assert.equal(root.dataset.platformStyle, 'ios-hig');
});

test('window chrome writes data-resolved-theme and reacts to prefers-color-scheme changes', () => {
  let dark = true;
  let listener = null;
  const fakeWin = {
    matchMedia(query) {
      assert.equal(query, '(prefers-color-scheme: dark)');
      return {
        get matches() { return dark; },
        addEventListener(type, fn) { if (type === 'change') listener = fn; },
        removeEventListener(type, fn) { if (type === 'change' && listener === fn) listener = null; },
      };
    },
  };
  const styles = new Map();
  const doc = {
    documentElement: {
      dataset: {},
      style: {
        setProperty(k, v) { styles.set(k, String(v)); },
        removeProperty(k) { styles.delete(k); },
      },
    },
  };
  const state = { settings: { appearance: 'system', opacity: 0.7, shadowEnabled: true } };
  const platform = detectPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', hasTauriInternals: false, hasTauri: false });
  const chrome = createWindowChromeController({
    platform,
    bridge: { invoke: null, appWindow: null, setIgnoreCursorEvents: () => {}, setWindowSurface: async () => 'flat' },
    windowUI: { mode: 'panel', transitioning: false },
    getState: () => state,
    save: () => {},
    render: () => {},
    doc,
    win: fakeWin,
  });

  chrome.applyWindowChrome();
  assert.equal(doc.documentElement.dataset.theme, 'system');
  assert.equal(doc.documentElement.dataset.resolvedTheme, 'dark');
  assert.equal(doc.documentElement.dataset.platformStyle, 'windows-fluent');

  // System theme flips to light while appearance === 'system'
  dark = false;
  listener();
  assert.equal(doc.documentElement.dataset.resolvedTheme, 'light');

  // Explicit dark overrides system light
  state.settings.appearance = 'dark';
  chrome.applyWindowChrome();
  assert.equal(doc.documentElement.dataset.resolvedTheme, 'dark');

  chrome.dispose();
  assert.equal(listener, null);
});

test('a theme preset with a forced appearance ignores prefers-color-scheme changes until the default preset returns', () => {
  let dark = true;
  let listener = null;
  const fakeWin = {
    matchMedia() {
      return {
        get matches() { return dark; },
        addEventListener(type, fn) { if (type === 'change') listener = fn; },
        removeEventListener(type, fn) { if (type === 'change' && listener === fn) listener = null; },
      };
    },
  };
  const doc = {
    documentElement: {
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
    },
  };
  const state = { settings: { appearance: 'system', opacity: 0.7, shadowEnabled: true, themeId: 'cyberpunk-hologram' } };
  const platform = detectPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', hasTauriInternals: false, hasTauri: false });
  const chrome = createWindowChromeController({
    platform,
    bridge: { invoke: null, appWindow: null, setIgnoreCursorEvents: () => {}, setWindowSurface: async () => 'flat' },
    windowUI: { mode: 'panel', transitioning: false },
    getState: () => state,
    save: () => {},
    render: () => {},
    doc,
    win: fakeWin,
  });

  chrome.applyWindowChrome();
  assert.equal(doc.documentElement.dataset.themePack, 'cyberpunk-hologram');
  assert.equal(doc.documentElement.dataset.theme, 'dark');
  assert.equal(doc.documentElement.dataset.resolvedTheme, 'dark');

  // The system flips to light while the user preference is still 'system': the preset wins.
  dark = false;
  listener();
  assert.equal(doc.documentElement.dataset.theme, 'dark');
  assert.equal(doc.documentElement.dataset.resolvedTheme, 'dark');

  // Default preset: the stored preference applies again and tracks the system.
  state.settings.themeId = 'default';
  chrome.applyWindowChrome();
  assert.equal(doc.documentElement.dataset.themePack, 'default');
  assert.equal(doc.documentElement.dataset.theme, 'system');
  assert.equal(doc.documentElement.dataset.resolvedTheme, 'light');

  chrome.dispose();
  assert.equal(listener, null);
});
