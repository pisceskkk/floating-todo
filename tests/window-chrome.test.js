import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPlatform } from '../src/platform/platform.js';
import { createWindowChromeController } from '../src/platform/window-chrome.js';

function createFakeDoc() {
  const styles = new Map();
  return {
    documentElement: {
      dataset: {},
      style: {
        setProperty(name, value) { styles.set(name, String(value)); },
        removeProperty(name) { styles.delete(name); },
        getPropertyValue(name) { return styles.get(name) ?? ''; },
      },
    },
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function createTestState(overrides = {}) {
  return {
    settings: {
      appearance: 'system',
      opacity: 0.7,
      shadowEnabled: true,
      clickThrough: false,
      alwaysOnTop: true,
      showOnDesktop: false,
      customBg: null,
      ...overrides,
    },
  };
}

test('window chrome syncs macOS Liquid Glass in panel/mini, disables in quick, ignores legacy surfaceStyle, and retries after pending', async () => {
  const platform = detectPlatform({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  });
  const doc = createFakeDoc();
  // Even if stale legacy surfaceStyle='flat' is present, macOS defaults automatically to Liquid Glass.
  const state = createTestState({ surfaceStyle: 'flat' });
  const windowUI = { mode: 'panel', transitioning: false };
  const surfaceCalls = [];
  let nextApplied = 'pending'; // Simulate transient degenerate bounds on initial startup.

  const bridge = {
    invoke: () => {},
    appWindow: null,
    setIgnoreCursorEvents: () => {},
    async setWindowSurface(payload) {
      surfaceCalls.push(payload);
      return nextApplied;
    },
  };

  const chrome = createWindowChromeController({
    platform,
    bridge,
    windowUI,
    getState: () => state,
    save: () => {},
    render: () => {},
    doc,
  });

  // 1. First sync returns 'pending' transiently -> cache clears to allow retry, DOM stays flat safely.
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(surfaceCalls.length, 1);
  assert.equal(surfaceCalls[0].liquidGlass, true);
  assert.equal(surfaceCalls[0].surface, 'liquid');
  assert.equal(surfaceCalls[0].radius, 24);
  assert.equal(surfaceCalls[0].opacity, 0.7);
  assert.equal(doc.documentElement.dataset.nativeGlass, 'off');
  assert.equal(doc.documentElement.dataset.surface, 'flat');

  // 2. Retry with identical settings now succeeds with 'liquid'.
  nextApplied = 'liquid';
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(surfaceCalls.length, 2);
  assert.equal(doc.documentElement.dataset.nativeGlass, 'liquid');
  assert.equal(doc.documentElement.dataset.surface, 'liquid');
  assert.equal(chrome.resolvedSurfaceStyle(), 'liquid');
  assert.equal(doc.documentElement.style.getPropertyValue('--opacity'), '0.7');

  // 3. Redundant call with identical settings is deduplicated once applied.
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(surfaceCalls.length, 2);
  assert.equal(doc.documentElement.dataset.surface, 'liquid');

  // 4. Opacity change updates CSS var and syncs native surface without losing Liquid Glass.
  state.settings.opacity = 0.35;
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(surfaceCalls.length, 3);
  assert.equal(surfaceCalls[2].opacity, 0.35);
  assert.equal(doc.documentElement.style.getPropertyValue('--opacity'), '0.35');
  assert.equal(doc.documentElement.dataset.nativeGlass, 'liquid');
  assert.equal(doc.documentElement.dataset.surface, 'liquid');

  // 5. Mini mode uses 18px corner radius with Liquid Glass; quick mode switches to flat without native glass.
  windowUI.mode = 'mini';
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(surfaceCalls.at(-1).liquidGlass, true);
  assert.equal(surfaceCalls.at(-1).radius, 18);
  assert.equal(doc.documentElement.dataset.nativeGlass, 'liquid');

  windowUI.mode = 'quick';
  nextApplied = 'flat';
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(surfaceCalls.at(-1).liquidGlass, false);
  assert.equal(surfaceCalls.at(-1).surface, 'flat');
  assert.equal(doc.documentElement.dataset.surface, 'flat');
  assert.equal(doc.documentElement.dataset.nativeGlass, 'off');
});

test('older macOS without NSGlassEffectView degrades gracefully to flat shadow without resize retry spam', async () => {
  const platform = detectPlatform({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  });
  const doc = createFakeDoc();
  const state = createTestState();
  const windowUI = { mode: 'panel', transitioning: false };
  const calls = [];

  const bridge = {
    invoke: () => {},
    appWindow: null,
    setIgnoreCursorEvents: () => {},
    async setWindowSurface(payload) {
      calls.push(payload);
      return 'flat';
    },
  };

  const chrome = createWindowChromeController({
    platform,
    bridge,
    windowUI,
    getState: () => state,
    save: () => {},
    render: () => {},
    doc,
  });

  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].liquidGlass, true);
  assert.equal(doc.documentElement.dataset.surface, 'flat');
  assert.equal(doc.documentElement.dataset.nativeGlass, 'off');
  assert.equal(chrome.resolvedSurfaceStyle(), 'flat');

  // Subsequent resize events and re-renders do not spam native IPC once macOS < 26 fallback is detected.
  chrome.retryNativeSurfaceOnResize();
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(calls.length, 1);
});

test('resize overlapping in-flight startup request triggers retry once transient pending settles', async () => {
  const platform = detectPlatform({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  });
  const doc = createFakeDoc();
  const state = createTestState();
  const windowUI = { mode: 'panel', transitioning: false };
  const pending = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const bridge = {
    invoke: () => {},
    appWindow: null,
    setIgnoreCursorEvents: () => {},
    setWindowSurface(payload) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const deferred = createDeferred();
      pending.push({ payload, deferred });
      return deferred.promise.finally(() => { inFlight -= 1; });
    },
  };

  const chrome = createWindowChromeController({
    platform,
    bridge,
    windowUI,
    getState: () => state,
    save: () => {},
    render: () => {},
    doc,
  });

  chrome.applyWindowChrome();
  assert.equal(pending.length, 1);
  assert.equal(inFlight, 1);

  chrome.retryNativeSurfaceOnResize();
  assert.equal(pending.length, 1);
  assert.equal(maxInFlight, 1);

  pending[0].deferred.resolve('pending');
  await flushMicrotasks();
  assert.equal(pending.length, 2);
  assert.equal(pending[1].payload.liquidGlass, true);
  assert.equal(maxInFlight, 1);

  pending[1].deferred.resolve('liquid');
  await flushMicrotasks();
  assert.equal(doc.documentElement.dataset.nativeGlass, 'liquid');
  assert.equal(doc.documentElement.dataset.surface, 'liquid');
  assert.equal(inFlight, 0);

  chrome.retryNativeSurfaceOnResize();
  await flushMicrotasks();
  assert.equal(pending.length, 2);
});

test('serialized coalescing keeps native Liquid Glass and DOM in sync across rapid panel -> quick -> panel bursts', async () => {
  const platform = detectPlatform({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  });
  const doc = createFakeDoc();
  const state = createTestState();
  const windowUI = { mode: 'panel', transitioning: false };
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let nativeBackdrop = 'flat';

  const bridge = {
    invoke: () => {},
    appWindow: null,
    setIgnoreCursorEvents: () => {},
    setWindowSurface(payload) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const deferred = createDeferred();
      calls.push({ payload, deferred });
      return deferred.promise.then((applied) => {
        nativeBackdrop = payload.liquidGlass ? applied : 'flat';
        return applied;
      }).finally(() => {
        inFlight -= 1;
      });
    },
  };

  const chrome = createWindowChromeController({
    platform,
    bridge,
    windowUI,
    getState: () => state,
    save: () => {},
    render: () => {},
    doc,
  });

  // Scenario A: Rapid panel -> quick -> panel while initial panel IPC is in flight.
  chrome.applyWindowChrome(); // Dispatches panel #1
  windowUI.mode = 'quick';
  chrome.applyWindowChrome(); // Coalesced in pending slot (quick)
  windowUI.mode = 'panel';
  chrome.applyWindowChrome(); // Overwrites pending slot with final panel

  assert.equal(calls.length, 1);
  assert.equal(maxInFlight, 1);

  calls[0].deferred.resolve('pending');
  await flushMicrotasks();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].payload.liquidGlass, true);
  assert.equal(maxInFlight, 1);

  calls[1].deferred.resolve('liquid');
  await flushMicrotasks();
  assert.equal(nativeBackdrop, 'liquid');
  assert.equal(doc.documentElement.dataset.nativeGlass, 'liquid');
  assert.equal(doc.documentElement.dataset.surface, 'liquid');
  assert.equal(inFlight, 0);

  // Scenario B: Settled panel -> start quick (in flight) -> rapidly switch back to panel before quick settles.
  windowUI.mode = 'quick';
  chrome.applyWindowChrome(); // Dispatches quick #3
  windowUI.mode = 'panel';
  chrome.applyWindowChrome(); // Queued in pending slot; CANNOT race ahead of quick #3!

  assert.equal(calls.length, 3);
  assert.equal(calls[2].payload.liquidGlass, false);
  assert.equal(maxInFlight, 1);

  calls[2].deferred.resolve('flat');
  await flushMicrotasks();
  assert.equal(calls.length, 4);
  assert.equal(calls[3].payload.liquidGlass, true);
  assert.equal(maxInFlight, 1);

  calls[3].deferred.resolve('liquid');
  await flushMicrotasks();
  assert.equal(nativeBackdrop, 'liquid');
  assert.equal(doc.documentElement.dataset.nativeGlass, 'liquid');
  assert.equal(doc.documentElement.dataset.surface, 'liquid');
  assert.equal(maxInFlight, 1);
  assert.equal(inFlight, 0);

  chrome.applyWindowChrome();
  assert.equal(calls.length, 4);
});

test('bridge rejection or synchronous throw never wedges the serialized native surface queue', async () => {
  const platform = detectPlatform({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  });
  const doc = createFakeDoc();
  const state = createTestState({ opacity: 0.7 });
  const windowUI = { mode: 'panel', transitioning: false };
  const calls = [];
  let mode = 'reject';

  const bridge = {
    invoke: () => {},
    appWindow: null,
    setIgnoreCursorEvents: () => {},
    setWindowSurface(payload) {
      const deferred = createDeferred();
      calls.push({ payload, deferred });
      if (mode === 'throw') {
        throw new Error('sync boom');
      }
      return deferred.promise;
    },
  };

  const chrome = createWindowChromeController({
    platform,
    bridge,
    windowUI,
    getState: () => state,
    save: () => {},
    render: () => {},
    doc,
  });

  chrome.applyWindowChrome();
  state.settings.opacity = 0.5;
  chrome.applyWindowChrome(); // Queued behind #0
  assert.equal(calls.length, 1);

  calls[0].deferred.reject(new Error('ipc failure'));
  await flushMicrotasks();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].payload.opacity, 0.5);

  calls[1].deferred.resolve('liquid');
  await flushMicrotasks();
  assert.equal(doc.documentElement.dataset.nativeGlass, 'liquid');
  assert.equal(doc.documentElement.dataset.surface, 'liquid');

  mode = 'throw';
  state.settings.opacity = 0.4;
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(doc.documentElement.dataset.nativeGlass, 'off');
  assert.equal(doc.documentElement.dataset.surface, 'flat');

  mode = 'resolve';
  chrome.applyWindowChrome();
  assert.equal(calls.length, 4);
  calls[3].deferred.resolve('liquid');
  await flushMicrotasks();
  assert.equal(doc.documentElement.dataset.nativeGlass, 'liquid');
  assert.equal(doc.documentElement.dataset.surface, 'liquid');
});

test('Windows and Linux use flat shadow without native glass, ignore legacy surfaceStyle, and gate resize retry', async () => {
  for (const env of [
    { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32', hasTauriInternals: true },
    { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux x86_64', hasTauriInternals: true },
  ]) {
    const platform = detectPlatform(env);
    const doc = createFakeDoc();
    // Stale legacy frosted-glass preference must be completely ignored on Windows/Linux.
    const state = createTestState({ surfaceStyle: 'glass', vibrancy: true });
    const windowUI = { mode: 'panel', transitioning: false };
    const calls = [];

    const bridge = {
      invoke: () => {},
      appWindow: null,
      setIgnoreCursorEvents: () => {},
      async setWindowSurface(payload) {
        calls.push(payload);
        return 'flat';
      },
    };

    const chrome = createWindowChromeController({
      platform,
      bridge,
      windowUI,
      getState: () => state,
      save: () => {},
      render: () => {},
      doc,
    });

    chrome.applyWindowChrome();
    await flushMicrotasks();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].liquidGlass, false);
    assert.equal(calls[0].surface, 'flat');
    assert.equal(doc.documentElement.dataset.surface, 'flat');
    assert.equal(doc.documentElement.dataset.nativeGlass, 'off');

    chrome.retryNativeSurfaceOnResize();
    chrome.applyWindowChrome();
    await flushMicrotasks();
    assert.equal(calls.length, 1);
  }
});

test('failed native glass removal in quick mode is not cached and retries on subsequent apply', async () => {
  const platform = detectPlatform({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  });
  const doc = createFakeDoc();
  const state = createTestState();
  const windowUI = { mode: 'panel', transitioning: false };
  const calls = [];
  let behavior = 'liquid';

  const bridge = {
    invoke: () => {},
    appWindow: null,
    setIgnoreCursorEvents: () => {},
    setWindowSurface(payload) {
      calls.push(payload);
      if (behavior === 'reject') return Promise.reject(new Error('ipc remove failed'));
      if (behavior === 'throw') throw new Error('sync remove failed');
      return Promise.resolve(behavior);
    },
  };

  const chrome = createWindowChromeController({
    platform,
    bridge,
    windowUI,
    getState: () => state,
    save: () => {},
    render: () => {},
    doc,
  });

  // 1. Activate Liquid Glass in panel mode.
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(calls.length, 1);
  assert.equal(doc.documentElement.dataset.nativeGlass, 'liquid');

  // 2. Switch to quick mode; removal rejects -> must NOT cache the failed removal key.
  windowUI.mode = 'quick';
  behavior = 'reject';
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].liquidGlass, false);

  // 3. Subsequent apply in quick mode retries removal; synchronous throw also must NOT cache.
  behavior = 'throw';
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].liquidGlass, false);

  // 4. Subsequent apply retries again and succeeds with 'flat', then caches settled flat state.
  behavior = 'flat';
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(calls.length, 4);
  assert.equal(calls[3].liquidGlass, false);
  assert.equal(calls[3].surface, 'flat');

  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(calls.length, 4);
});

test('opacity slider drag emits zero redundant setWindowSurface IPC on Windows, Linux, and older macOS flat fallback', async () => {
  const environments = [
    { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32', hasTauriInternals: true },
    { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux x86_64', hasTauriInternals: true },
    { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', hasTauriInternals: true },
  ];

  for (const env of environments) {
    const platform = detectPlatform(env);
    const doc = createFakeDoc();
    const state = createTestState({ opacity: 0.7, appearance: 'system' });
    const windowUI = { mode: 'panel', transitioning: false };
    const calls = [];

    const bridge = {
      invoke: () => {},
      appWindow: null,
      setIgnoreCursorEvents: () => {},
      async setWindowSurface(payload) {
        calls.push(payload);
        return 'flat';
      },
    };

    const chrome = createWindowChromeController({
      platform,
      bridge,
      windowUI,
      getState: () => state,
      save: () => {},
      render: () => {},
      doc,
    });

    chrome.applyWindowChrome();
    await flushMicrotasks();
    assert.equal(calls.length, 1);

    // Dragging opacity slider updates --opacity CSS var without firing redundant native IPC.
    for (const nextOpacity of [0.25, 0.42, 0.88, 0.95]) {
      state.settings.opacity = nextOpacity;
      chrome.applyWindowChrome();
      await flushMicrotasks();
      assert.equal(doc.documentElement.style.getPropertyValue('--opacity'), String(nextOpacity));
      assert.equal(calls.length, 1);
    }

    // Theme changes still dispatch native IPC once.
    state.settings.appearance = 'dark';
    chrome.applyWindowChrome();
    await flushMicrotasks();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].theme, 'dark');
  }
});

test('shouldShowShadowToggle stays hidden while macOS Liquid Glass IPC is pending and notifies onSurfaceChange on settle', async () => {
  const macEnv = {
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  };

  // Case 1: macOS 26+ where IPC resolves 'liquid'.
  {
    const deferred = createDeferred();
    let notifications = 0;
    const chrome = createWindowChromeController({
      platform: detectPlatform(macEnv),
      bridge: {
        invoke: () => {},
        appWindow: null,
        setIgnoreCursorEvents: () => {},
        setWindowSurface: () => deferred.promise,
      },
      windowUI: { mode: 'panel', transitioning: false },
      getState: () => createTestState(),
      save: () => {},
      render: () => {},
      onSurfaceChange: () => { notifications += 1; },
      doc: createFakeDoc(),
    });

    chrome.applyWindowChrome();
    assert.equal(chrome.shouldShowShadowToggle(), false);
    deferred.resolve('liquid');
    await flushMicrotasks();
    assert.equal(notifications, 1);
    assert.equal(chrome.shouldShowShadowToggle(), false);
  }

  // Case 2: Older macOS (< 26) where IPC resolves 'flat' fallback.
  {
    const deferred = createDeferred();
    let notifications = 0;
    const chrome = createWindowChromeController({
      platform: detectPlatform(macEnv),
      bridge: {
        invoke: () => {},
        appWindow: null,
        setIgnoreCursorEvents: () => {},
        setWindowSurface: () => deferred.promise,
      },
      windowUI: { mode: 'panel', transitioning: false },
      getState: () => createTestState(),
      save: () => {},
      render: () => {},
      onSurfaceChange: () => { notifications += 1; },
      doc: createFakeDoc(),
    });

    chrome.applyWindowChrome();
    assert.equal(chrome.shouldShowShadowToggle(), false);
    deferred.resolve('flat');
    await flushMicrotasks();
    assert.equal(notifications, 1);
    assert.equal(chrome.shouldShowShadowToggle(), true);
  }
});

test('null, undefined, blank, and whitespace opacity values fall back to 0.70 instead of 0', async () => {
  const platform = detectPlatform({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  });

  for (const invalidOpacity of [null, undefined, '', '   ', '\t\n', NaN, Infinity, false, []]) {
    const doc = createFakeDoc();
    const state = createTestState({ opacity: invalidOpacity });
    const calls = [];
    const chrome = createWindowChromeController({
      platform,
      bridge: {
        invoke: () => {},
        appWindow: null,
        setIgnoreCursorEvents: () => {},
        async setWindowSurface(payload) {
          calls.push(payload);
          return 'liquid';
        },
      },
      windowUI: { mode: 'panel', transitioning: false },
      getState: () => state,
      save: () => {},
      render: () => {},
      doc,
    });

    chrome.applyWindowChrome();
    await flushMicrotasks();
    assert.equal(doc.documentElement.style.getPropertyValue('--opacity'), '0.7');
    assert.equal(calls[0].opacity, 0.7);
  }
});

test('flat-surface theme preset forces dark, skips native Liquid Glass and ignores custom background on macOS', async () => {
  const platform = detectPlatform({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  });
  const doc = createFakeDoc();
  const root = doc.documentElement;
  // The user picked light with a custom background; the preset overrides both.
  const state = createTestState({ appearance: 'light', customBg: '220, 234, 255', themeId: 'cyberpunk-hologram' });
  const windowUI = { mode: 'panel', transitioning: false };
  const surfaceCalls = [];
  const chrome = createWindowChromeController({
    platform,
    bridge: {
      invoke: () => {},
      appWindow: null,
      setIgnoreCursorEvents: () => {},
      async setWindowSurface(payload) {
        surfaceCalls.push(payload);
        return payload.liquidGlass ? 'liquid' : 'flat';
      },
    },
    windowUI,
    getState: () => state,
    save: () => {},
    render: () => {},
    doc,
  });

  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(root.dataset.themePack, 'cyberpunk-hologram');
  assert.equal(root.dataset.theme, 'dark');
  assert.equal(root.dataset.resolvedTheme, 'dark');
  assert.equal(surfaceCalls.length, 1);
  assert.equal(surfaceCalls[0].liquidGlass, false);
  assert.equal(surfaceCalls[0].surface, 'flat');
  assert.equal(surfaceCalls[0].theme, 'dark');
  assert.equal(surfaceCalls[0].customBg, null);
  assert.equal(surfaceCalls[0].opacity, 0.3);
  assert.equal(root.dataset.surface, 'flat');
  assert.equal(root.dataset.nativeGlass, 'off');
  assert.equal(chrome.resolvedSurfaceStyle(), 'flat');
  assert.equal(chrome.shouldShowShadowToggle(), true);
  assert.equal(root.style.getPropertyValue('--panel-top'), '');
  assert.equal(root.style.getPropertyValue('--panel-bottom'), '');
  assert.equal(root.style.getPropertyValue('--opacity'), '0.3');

  // Mini mode would normally get glass as well; the preset keeps it flat.
  windowUI.mode = 'mini';
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(surfaceCalls.at(-1).liquidGlass, false);
  assert.equal(root.dataset.surface, 'flat');
  assert.equal(root.dataset.nativeGlass, 'off');

  // Back on the default preset the user's own choices return untouched.
  state.settings.themeId = 'default';
  windowUI.mode = 'panel';
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(root.dataset.themePack, 'default');
  assert.equal(root.dataset.theme, 'light');
  assert.equal(root.dataset.resolvedTheme, 'light');
  assert.equal(surfaceCalls.at(-1).liquidGlass, true);
  assert.equal(surfaceCalls.at(-1).theme, 'light');
  assert.equal(surfaceCalls.at(-1).customBg, '#dceaff');
  assert.equal(root.style.getPropertyValue('--panel-top'), '220, 234, 255');
  assert.equal(root.style.getPropertyValue('--panel-bottom'), '220, 234, 255');
  assert.equal(root.style.getPropertyValue('--opacity'), '0.7');
  assert.equal(root.dataset.surface, 'liquid');
  assert.equal(root.dataset.nativeGlass, 'liquid');
  assert.equal(chrome.shouldShowShadowToggle(), false);
});

test('opacity resolves per theme preset: remembered value, then preset default, while the default preset keeps the slider value', async () => {
  const platform = detectPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', hasTauriInternals: true });
  const doc = createFakeDoc();
  const root = doc.documentElement;
  const state = createTestState({ themeId: 'cyberpunk-hologram' });
  const calls = [];
  const chrome = createWindowChromeController({
    platform,
    bridge: {
      invoke: () => {},
      appWindow: null,
      setIgnoreCursorEvents: () => {},
      async setWindowSurface(payload) {
        calls.push(payload);
        return 'flat';
      },
    },
    windowUI: { mode: 'panel', transitioning: false },
    getState: () => state,
    save: () => {},
    render: () => {},
    doc,
  });
  const cssOpacity = () => root.style.getPropertyValue('--opacity');

  // Untouched: the preset's own default.
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(cssOpacity(), '0.3');
  assert.equal(calls[0].opacity, 0.3);
  assert.equal(chrome.resolvedOpacity(), 0.3);

  // A value the user slid for this theme wins over the preset default.
  state.settings.themeOpacity = { 'cyberpunk-hologram': 0.55 };
  chrome.applyWindowChrome();
  assert.equal(cssOpacity(), '0.55');

  // Corrupt remembered values are skipped instead of leaking into CSS.
  for (const invalid of ['nope', null, Number.NaN, {}, '']) {
    state.settings.themeOpacity = { 'cyberpunk-hologram': invalid };
    chrome.applyWindowChrome();
    assert.equal(cssOpacity(), '0.3', `themeOpacity ${JSON.stringify(invalid)} must be skipped`);
  }
  state.settings.themeOpacity = 'not-a-map';
  chrome.applyWindowChrome();
  assert.equal(cssOpacity(), '0.3');

  // The default preset ignores remembered values and keeps the global slider value.
  state.settings.themeId = 'default';
  state.settings.themeOpacity = { default: 0.9, 'cyberpunk-hologram': 0.55 };
  state.settings.opacity = 0.42;
  chrome.applyWindowChrome();
  assert.equal(cssOpacity(), '0.42');
  assert.equal(chrome.resolvedOpacity(), 0.42);

  // Switching back restores that theme's remembered value.
  state.settings.themeId = 'cyberpunk-hologram';
  chrome.applyWindowChrome();
  assert.equal(cssOpacity(), '0.55');

  // Unknown ids behave exactly like the default preset.
  state.settings.themeId = 'removed-in-a-later-version';
  chrome.applyWindowChrome();
  assert.equal(root.dataset.themePack, 'default');
  assert.equal(cssOpacity(), '0.42');
});

test('mobile stays fully opaque and still forwards the forced dark theme without a custom background', async () => {
  const platform = detectPlatform({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)', hasTauriInternals: true });
  const doc = createFakeDoc();
  const state = createTestState({ appearance: 'light', customBg: '220, 234, 255', themeId: 'cyberpunk-hologram' });
  const calls = [];
  const chrome = createWindowChromeController({
    platform,
    bridge: {
      invoke: () => {},
      appWindow: null,
      setIgnoreCursorEvents: () => {},
      async setWindowSurface(payload) {
        calls.push(payload);
        return 'flat';
      },
    },
    windowUI: { mode: 'panel', transitioning: false },
    getState: () => state,
    save: () => {},
    render: () => {},
    doc,
  });

  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(doc.documentElement.style.getPropertyValue('--opacity'), '1');
  assert.equal(chrome.resolvedOpacity(), 1);
  assert.equal(doc.documentElement.dataset.themePack, 'cyberpunk-hologram');
  assert.equal(doc.documentElement.dataset.theme, 'dark');
  assert.equal(calls[0].theme, 'dark');
  assert.equal(calls[0].customBg, null);
  assert.equal(doc.documentElement.style.getPropertyValue('--panel-top'), '');
});
