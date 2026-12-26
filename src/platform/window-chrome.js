/* Window chrome, native surface/theme sync (macOS Liquid Glass,
 * Windows/Linux theme, iOS/Android status bar & backing color), and Windows desktop mode. */
import { rgbToHex } from '../shared.js';
import { normalizeOpacity } from '../domain/task-actions.js';
import { DEFAULT_THEME_ID, resolveTheme } from '../domain/themes.js';
import { createPlatformProfile } from './platform-profile.js';

export function createWindowChromeController({
  platform,
  platformProfile = platform?.profile || createPlatformProfile(platform),
  bridge,
  windowUI,
  getState,
  save,
  render,
  onSurfaceChange = () => {},
  doc = document,
  win = typeof window !== 'undefined' ? window : null,
}) {
  let appliedWindowMode = null;
  let pendingWindowMode = null;
  let windowModeTask = Promise.resolve();
  let lastNativeSurfaceKey = null;
  let nativeSurfaceInFlight = false;
  let inFlightSurfaceKey = null;
  let pendingNativeSurface = null;
  let pendingNativeSurfaceRetry = false;
  let nativeGlassUnsupported = false;
  const prefersDarkMedia = win?.matchMedia?.('(prefers-color-scheme: dark)') ?? null;

  function resolveEffectiveTheme(appearance) {
    if (appearance === 'dark') return 'dark';
    if (appearance === 'light') return 'light';
    return prefersDarkMedia?.matches ? 'dark' : 'light';
  }

  function activePreset(settings = getState()?.settings) {
    return resolveTheme(settings?.themeId);
  }

  /* The appearance actually applied: a preset's forced appearance wins over the user's preference. */
  function effectiveAppearance(settings) {
    return activePreset(settings).appearance || settings?.appearance || 'system';
  }

  function applyResolvedTheme(appearance) {
    const root = doc.documentElement;
    if (!root?.dataset) return;
    root.dataset.resolvedTheme = resolveEffectiveTheme(appearance);
  }

  const onColorSchemeChange = () => {
    const appearance = effectiveAppearance(getState()?.settings);
    applyResolvedTheme(appearance);
    if (appearance === 'system') syncNativeSurface();
  };
  if (prefersDarkMedia) {
    if (typeof prefersDarkMedia.addEventListener === 'function') {
      prefersDarkMedia.addEventListener('change', onColorSchemeChange);
    } else if (typeof prefersDarkMedia.addListener === 'function') {
      prefersDarkMedia.addListener(onColorSchemeChange);
    }
  }

  function wantsNativeLiquidGlass() {
    // Presets that declare a flat surface never attach native glass.
    if (activePreset().surface === 'flat') return false;
    if (
      !platformProfile.capabilities.liquidGlass ||
      platform.isMobile ||
      !platform.isNative ||
      !bridge.invoke ||
      nativeGlassUnsupported
    ) {
      return false;
    }
    const mode = windowUI.mode;
    return mode === 'panel' || mode === 'mini';
  }

  function shouldShowShadowToggle() {
    if (!platformProfile.capabilities.windowControls || platform.isMobile) return false;
    return !wantsNativeLiquidGlass();
  }

  function resolvedSurfaceStyle() {
    if (wantsNativeLiquidGlass() && doc.documentElement.dataset.nativeGlass === 'liquid') {
      return 'liquid';
    }
    return 'flat';
  }

  /* Preset opacity: the value remembered for that preset, else the preset's own default.
   * The default preset keeps using the user's global opacity slider value. */
  function resolvedOpacity(settings = getState()?.settings) {
    if (platform.isMobile) return 1;
    const preset = activePreset(settings);
    if (preset.id !== DEFAULT_THEME_ID) {
      const remembered = settings?.themeOpacity?.[preset.id];
      if (Number.isFinite(remembered)) return remembered;
      if (Number.isFinite(preset.opacity)) return preset.opacity;
    }
    return normalizeOpacity(settings?.opacity);
  }

  function buildNativeSurfaceRequest() {
    const settings = getState().settings;
    const preset = activePreset(settings);
    const mode = platform.isMobile ? 'panel' : windowUI.mode;
    const liquidGlass = wantsNativeLiquidGlass();
    const surface = liquidGlass ? 'liquid' : 'flat';
    const radius = mode === 'mini' ? 18 : 24;
    const inset = 12;
    const theme = effectiveAppearance(settings);
    const opacity = resolvedOpacity(settings);
    const customBg = preset.customBg && settings.customBg ? rgbToHex(settings.customBg, null) : null;
    const key = liquidGlass
      ? `${liquidGlass}|${surface}|${theme}|${mode}|${radius}|${inset}|${opacity.toFixed(2)}|${customBg ?? ''}`
      : `${liquidGlass}|${surface}|${theme}|${platform.isMobile ? (customBg ?? '') : ''}`;
    return {
      key,
      payload: { liquidGlass, surface, theme, radius, inset, opacity, customBg },
    };
  }

  function dispatchNativeSurface(req) {
    const root = doc.documentElement;
    nativeSurfaceInFlight = true;
    inFlightSurfaceKey = req.key;
    pendingNativeSurfaceRetry = false;

    let surfacePromise;
    try {
      surfacePromise = Promise.resolve(bridge.setWindowSurface(req.payload));
    } catch {
      surfacePromise = Promise.resolve('off');
    }

    surfacePromise
      .catch(() => 'off')
      .then((applied) => {
        nativeSurfaceInFlight = false;
        inFlightSurfaceKey = null;

        if (pendingNativeSurface) {
          const next = pendingNativeSurface;
          pendingNativeSurface = null;
          if (!platform.isNative || !bridge.invoke) {
            lastNativeSurfaceKey = null;
            pendingNativeSurfaceRetry = false;
            root.dataset.nativeGlass = 'off';
            root.dataset.surface = 'flat';
            return;
          }
          if (!platform.isMobile && windowUI.transitioning) {
            lastNativeSurfaceKey = null;
            pendingNativeSurfaceRetry = false;
            return;
          }
          dispatchNativeSurface(next);
          return;
        }

        if (applied === 'liquid' && req.payload.liquidGlass) {
          nativeGlassUnsupported = false;
          root.dataset.nativeGlass = 'liquid';
          root.dataset.surface = 'liquid';
          lastNativeSurfaceKey = req.key;
          pendingNativeSurfaceRetry = false;
          onSurfaceChange();
          return;
        }

        root.dataset.nativeGlass = 'off';
        root.dataset.surface = 'flat';

        if (applied === 'pending' || applied === 'off') {
          lastNativeSurfaceKey = null;
          onSurfaceChange();
          if (pendingNativeSurfaceRetry) {
            pendingNativeSurfaceRetry = false;
            if (platform.isMac && req.payload.liquidGlass && !windowUI.transitioning && wantsNativeLiquidGlass()) {
              syncNativeSurface();
            }
          }
          return;
        }

        if (platform.isMac && req.payload.liquidGlass && applied === 'flat') {
          nativeGlassUnsupported = true;
          lastNativeSurfaceKey = buildNativeSurfaceRequest().key;
          pendingNativeSurfaceRetry = false;
          onSurfaceChange();
          return;
        }

        lastNativeSurfaceKey = applied === 'flat' ? req.key : null;
        pendingNativeSurfaceRetry = false;
        onSurfaceChange();
      });
  }

  function syncNativeSurface() {
    const root = doc.documentElement;
    if (!platform.isNative || !bridge.invoke) {
      pendingNativeSurface = null;
      pendingNativeSurfaceRetry = false;
      lastNativeSurfaceKey = null;
      root.dataset.nativeGlass = 'off';
      root.dataset.surface = 'flat';
      return;
    }
    if (!platform.isMobile && windowUI.transitioning) return;

    const req = buildNativeSurfaceRequest();
    if (nativeSurfaceInFlight) {
      if (pendingNativeSurface) {
        if (pendingNativeSurface.key === req.key) return;
      } else if (inFlightSurfaceKey === req.key) {
        return;
      }
      pendingNativeSurface = req;
      pendingNativeSurfaceRetry = false;
      return;
    }

    if (lastNativeSurfaceKey === req.key) return;
    dispatchNativeSurface(req);
  }

  function retryNativeSurfaceOnResize() {
    if (!platform.isMac || !platform.isNative || !bridge.invoke) return;
    if (windowUI.transitioning) return;
    if (!wantsNativeLiquidGlass()) return;
    if (nativeSurfaceInFlight) {
      pendingNativeSurfaceRetry = true;
      return;
    }
    if (doc.documentElement.dataset.nativeGlass !== 'liquid') {
      lastNativeSurfaceKey = null;
      syncNativeSurface();
    }
  }

  function applyWindowMode() {
    if (platform.isMobile || !bridge.appWindow) return;
    const settings = getState().settings;
    const requestedMode =
      platform.isWindows && settings.showOnDesktop
        ? 'desktop'
        : settings.alwaysOnTop
          ? 'topmost'
          : 'normal';
    if (appliedWindowMode === requestedMode || pendingWindowMode === requestedMode) return;

    pendingWindowMode = requestedMode;
    windowModeTask = windowModeTask
      .then(async () => {
        if (pendingWindowMode !== requestedMode) return;

        if (requestedMode === 'desktop') {
          await bridge.setAlwaysOnTop(false);
          await bridge.setDesktopMode(true);
        } else {
          if (platform.isWindows) await bridge.setDesktopMode(false);
          await bridge.setAlwaysOnTop(requestedMode === 'topmost');
        }

        appliedWindowMode = requestedMode;
        if (pendingWindowMode === requestedMode) pendingWindowMode = null;
      })
      .catch((error) => {
        console.error('Failed to update window mode', error);
        if (pendingWindowMode === requestedMode) pendingWindowMode = null;
        appliedWindowMode = null;
        const current = getState();
        if (requestedMode === 'desktop' && current.settings.showOnDesktop) {
          current.settings.showOnDesktop = false;
          save();
          render();
        }
      });
  }

  function applyWindowChrome() {
    const root = doc.documentElement;
    const settings = getState().settings;
    const preset = activePreset(settings);
    const surface = resolvedSurfaceStyle();
    const opacity = resolvedOpacity(settings);
    const appearance = effectiveAppearance(settings);
    root.dataset.themePack = preset.id;
    root.dataset.theme = appearance;
    root.dataset.resolvedTheme = resolveEffectiveTheme(appearance);
    root.dataset.platformStyle = platformProfile.visualStyle;
    root.dataset.surface = surface;
    root.dataset.shadow = settings.shadowEnabled !== false ? 'on' : 'off';
    root.style.setProperty('--opacity', String(opacity));
    if (preset.customBg && settings.customBg) {
      root.style.setProperty('--panel-top', settings.customBg);
      root.style.setProperty('--panel-bottom', settings.customBg);
    } else {
      root.style.removeProperty('--panel-top');
      root.style.removeProperty('--panel-bottom');
    }
    syncNativeSurface();
    if (!platform.isMobile) {
      bridge.setIgnoreCursorEvents(!!settings.clickThrough);
      applyWindowMode();
    }
  }

  function dispose() {
    if (!prefersDarkMedia) return;
    if (typeof prefersDarkMedia.removeEventListener === 'function') {
      prefersDarkMedia.removeEventListener('change', onColorSchemeChange);
    } else if (typeof prefersDarkMedia.removeListener === 'function') {
      prefersDarkMedia.removeListener(onColorSchemeChange);
    }
  }

  return {
    resolvedSurfaceStyle,
    resolvedOpacity,
    shouldShowShadowToggle,
    applyWindowChrome,
    retryNativeSurfaceOnResize,
    dispose,
  };
}
