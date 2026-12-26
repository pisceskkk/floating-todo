/* Settings modal driven by PlatformProfile capabilities with debounced local preference persistence. */
import { ICONS, esc, hexToRgb, rgbToHex } from '../shared.js';
import { openModal, renderSwitch, setSwitchState } from './modal.js';
import { normalizeOpacity } from '../domain/task-actions.js';
import { DEFAULT_THEME_ID, THEMES, resolveTheme } from '../domain/themes.js';
import { createPlatformProfile } from '../platform/platform-profile.js';

let openSettingsModal = null;

function switchHtml({ key, label, on, id = '' }) {
  return renderSwitch({ attr: `data-s="${esc(key)}"`, label, on, id });
}

/* Rows that the active preset overrides are hidden while it is active. */
function syncThemeRows(overlay, preset) {
  const appearanceRow = overlay.querySelector('[data-appearance-row]');
  const bgRow = overlay.querySelector('[data-bg-row]');
  if (appearanceRow) appearanceRow.hidden = preset.appearance !== null;
  if (bgRow) bgRow.hidden = !preset.customBg;
}

/* Opacity is remembered per theme so switching themes never overwrites another theme's value. */
function setOpacity(getState, value) {
  const settings = getState().settings;
  const id = resolveTheme(settings.themeId).id;
  if (id === DEFAULT_THEME_ID) settings.opacity = value;
  else {
    // Only a plain object can hold the values: writing to a primitive throws, and an array drops string
    // keys when serialized. Anything else found in storage is replaced.
    const stored = settings.themeOpacity;
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) settings.themeOpacity = {};
    settings.themeOpacity[id] = value;
  }
}

export function syncOpenSettingsSwitches(settings) {
  if (!openSettingsModal) return;
  const { overlay, close } = openSettingsModal;
  if (!overlay.isConnected) {
    openSettingsModal = null;
    return;
  }
  if (settings.clickThrough) {
    close({ restoreFocus: false });
    return;
  }
  setSwitchState(overlay.querySelector('[data-s="clickThrough"]'), settings.clickThrough);
  setSwitchState(overlay.querySelector('[data-s="alwaysOnTop"]'), settings.alwaysOnTop);
  setSwitchState(overlay.querySelector('[data-s="showOnDesktop"]'), settings.showOnDesktop);
}

export function syncOpenSettingsSurface(showShadowToggle) {
  if (!openSettingsModal) return;
  const { overlay } = openSettingsModal;
  if (!overlay.isConnected) {
    openSettingsModal = null;
    return;
  }
  const shadowRow = overlay.querySelector('[data-shadow-row]');
  if (shadowRow) shadowRow.hidden = !showShadowToggle;
}

export function openSettings({
  getState,
  platform,
  platformProfile = platform?.profile || createPlatformProfile(platform),
  bridge,
  syncStore,
  classificationUI,
  showToast = (msg) => classificationUI.showNotice(msg),
  updateChecker,
  resolvedSurfaceStyle,
  shouldShowShadowToggle,
  getOpacity = null,
  save,
  saveLocal = save,
  applyWindowChrome,
  render,
  openLanSettings,
  openSyncSettings,
  confirmImport,
  onImportComplete,
}) {
  const reopen = () => openSettings({
    getState, platform, platformProfile, bridge, syncStore, classificationUI, showToast, updateChecker,
    resolvedSurfaceStyle, shouldShowShadowToggle, getOpacity, save, saveLocal, applyWindowChrome, render,
    openLanSettings, openSyncSettings, confirmImport, onImportComplete,
  });

  const caps = platformProfile.capabilities;
  const interaction = platformProfile.interaction;
  const s = getState().settings;
  const showShadowToggle = typeof shouldShowShadowToggle === 'function'
    ? shouldShowShadowToggle()
    : (caps.windowControls && resolvedSurfaceStyle() === 'flat');
  const preset = resolveTheme(s.themeId);
  const opacity = normalizeOpacity(getOpacity ? getOpacity() : s.opacity);
  const bgHex = s.customBg ? rgbToHex(s.customBg) : '#dceaff';
  const shadowOn = s.shadowEnabled !== false;
  const remindersOn = s.remindersEnabled !== false;
  const showSyncGroup = caps.lanSync || caps.webdavSync || caps.backupNative;
  const showDesktopAlwaysOnTop = caps.windowControls && caps.clickThrough;

  const bodyHtml = `
    <section class="settings-group" aria-labelledby="settings-window-title">
      <h3 id="settings-window-title">${caps.windowControls ? '窗口与行为' : '通用'}</h3>
      ${showDesktopAlwaysOnTop ? `<div class="set-row"><span>始终置顶</span>${switchHtml({ key: 'alwaysOnTop', label: '始终置顶', on: s.alwaysOnTop })}</div>` : ''}
      ${caps.desktopPin ? `<div class="set-row"><span>固定在桌面</span>${switchHtml({ key: 'showOnDesktop', label: '固定在桌面', on: s.showOnDesktop })}</div>` : ''}
      ${caps.clickThrough ? `<div class="set-row"><span>鼠标穿透</span>${switchHtml({ key: 'clickThrough', label: '鼠标穿透', on: s.clickThrough })}</div>` : ''}
      ${caps.autostart ? `<div class="set-row"><span>开机自启动</span>${switchHtml({ key: 'autostart', label: '开机自启动', on: false, id: 'autostart-sw' })}</div>` : ''}
      <div class="set-row"><span>开启备忘录</span>${switchHtml({ key: 'memoEnabled', label: '开启备忘录', on: s.memoEnabled })}</div>
    </section>
    <section class="settings-group" aria-labelledby="settings-appearance-title">
      <h3 id="settings-appearance-title">外观</h3>
      <div>
        <div class="settings-field-label">主题</div>
        <div class="seg-control">
          ${THEMES.map((item) => `<button type="button" class="${item.id === preset.id ? 'on' : ''}" data-theme-id="${item.id}">${esc(item.name)}</button>`).join('')}
        </div>
      </div>
      <div data-appearance-row${preset.appearance === null ? '' : ' hidden'}>
        <div class="settings-field-label">明暗模式</div>
        <div class="seg-control">
          <button type="button" class="${s.appearance === 'system' ? 'on' : ''}" data-ap="system">跟随系统</button>
          <button type="button" class="${s.appearance === 'light' ? 'on' : ''}" data-ap="light">浅色</button>
          <button type="button" class="${s.appearance === 'dark' ? 'on' : ''}" data-ap="dark">深色</button>
        </div>
      </div>
      <div class="set-row" data-bg-row${preset.customBg ? '' : ' hidden'}><span>背景色</span>
        <div class="set-row-actions">
          <input type="color" id="bg-color" aria-label="自定义背景色" value="${bgHex}"/>
          <button type="button" class="link-btn ${s.customBg ? '' : 'muted'}" data-s="resetBg">恢复默认</button>
        </div>
      </div>
      ${caps.windowControls ? `<div>
        <div class="set-row"><span>透明度</span><span class="set-muted" data-opacity-label>${Math.round(opacity * 100)}%</span></div>
        <input type="range" id="op-range" aria-label="透明度" min="0.2" max="0.95" step="0.01" value="${opacity}"/>
      </div>
      <div class="set-row" data-shadow-row ${showShadowToggle ? '' : 'hidden'}><span>窗口阴影</span>${switchHtml({ key: 'shadowEnabled', label: '窗口阴影', on: shadowOn })}</div>` : ''}
    </section>
    <section class="settings-group" aria-labelledby="settings-categories-title">
      <h3 id="settings-categories-title">分类</h3>
      <button type="button" class="data-btn" data-s="categories"><span>项目与标签</span><span aria-hidden="true">›</span></button>
    </section>
    ${showSyncGroup ? `<section class="settings-group" aria-labelledby="settings-sync-title">
      <h3 id="settings-sync-title">同步与备份</h3>
      ${caps.lanSync ? '<button type="button" class="data-btn" data-s="lan"><span>多端局域网同步</span><span aria-hidden="true">›</span></button>' : ''}
      ${caps.webdavSync ? '<button type="button" class="data-btn" data-s="sync"><span>WebDAV 同步</span><span aria-hidden="true">›</span></button>' : ''}
      ${caps.backupNative ? `<div class="set-row">
        <button type="button" class="data-btn" data-s="export">${ICONS.download}<span>导出备份</span></button>
        <button type="button" class="data-btn" data-s="import">${ICONS.upload}<span>导入备份</span></button>
      </div>` : ''}
    </section>` : ''}
    ${caps.nativeUpdates ? '<section class="settings-group" data-update-panel></section>' : ''}
    <section class="settings-group" aria-labelledby="settings-notifications-title">
      <h3 id="settings-notifications-title">通知</h3>
      <div class="set-row"><span>到点提醒</span>${switchHtml({ key: 'remindersEnabled', label: '到点提醒', on: remindersOn })}</div>
    </section>`;

  let localSaveTimer = null;
  let localSaveDirty = false;
  function flushLocalSave() {
    clearTimeout(localSaveTimer);
    localSaveTimer = null;
    if (!localSaveDirty) return;
    localSaveDirty = false;
    saveLocal();
  }
  function scheduleLocalSave() {
    localSaveDirty = true;
    clearTimeout(localSaveTimer);
    localSaveTimer = setTimeout(flushLocalSave, 200);
  }

  const modalHandle = openModal({
    title: '设置',
    bodyHtml,
    closeAttr: 'data-s="close"',
    onClose: () => {
      flushLocalSave();
      if (openSettingsModal === modalHandle) openSettingsModal = null;
    },
  });
  openSettingsModal = modalHandle;
  const { overlay, close } = modalHandle;

  async function handleExport() {
    try {
      const json = JSON.stringify(syncStore.backup(getState()), null, 2);
      const result = await bridge.exportData(json);
      if (result === null || result === false) return;
      if (typeof result === 'string' && result) {
        showToast(platform.isMobile ? '备份已导出，请保存或分享文件' : '备份已导出');
      } else if (result === true) {
        showToast('备份已导出');
      }
    } catch (error) {
      showToast('导出失败：' + String(error?.message || error));
    }
  }

  async function handleImport() {
    try {
      const content = await bridge.importData();
      if (!content) return;
      const parsed = JSON.parse(content);
      const revisions = await syncStore.prepareImport(parsed);
      const counts = syncStore.previewImport(revisions);
      close({ restoreFocus: false });
      confirmImport(counts, async () => {
        await syncStore.import(revisions);
        onImportComplete();
      });
    } catch (error) {
      showToast('导入失败：' + String(error?.message || error));
    }
  }

  overlay.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    const themeBtn = /** @type {HTMLElement | null} */ (target?.closest('button[data-theme-id]'));
    if (themeBtn && overlay.contains(themeBtn)) {
      const next = resolveTheme(themeBtn.dataset.themeId);
      getState().settings.themeId = next.id;
      overlay.querySelectorAll('button[data-theme-id]').forEach((b) => { b.classList.toggle('on', b === themeBtn); });
      syncThemeRows(overlay, next);
      // Each theme remembers its own opacity, so the slider jumps with the theme switch.
      const value = normalizeOpacity(getOpacity ? getOpacity() : getState().settings.opacity);
      if (opRange) opRange.value = String(value);
      const opacityLabel = overlay.querySelector('[data-opacity-label]');
      if (opacityLabel) opacityLabel.textContent = `${Math.round(value * 100)}%`;
      saveLocal();
      applyWindowChrome();
      return;
    }
    const sw = /** @type {HTMLElement | null} */ (target?.closest('[data-s]'));
    if (sw) {
      const key = sw.dataset.s;
      const state = getState();
      if (key === 'close') return;

      if (key === 'alwaysOnTop') {
        state.settings.alwaysOnTop = !state.settings.alwaysOnTop;
        if (state.settings.alwaysOnTop) state.settings.showOnDesktop = false;
        setSwitchState(sw, state.settings.alwaysOnTop);
        setSwitchState(overlay.querySelector('[data-s="showOnDesktop"]'), state.settings.showOnDesktop);
      } else if (key === 'showOnDesktop') {
        state.settings.showOnDesktop = !state.settings.showOnDesktop;
        if (state.settings.showOnDesktop) state.settings.alwaysOnTop = false;
        setSwitchState(sw, state.settings.showOnDesktop);
        setSwitchState(overlay.querySelector('[data-s="alwaysOnTop"]'), state.settings.alwaysOnTop);
      } else if (key === 'shadowEnabled') {
        state.settings.shadowEnabled = state.settings.shadowEnabled === false;
        setSwitchState(sw, state.settings.shadowEnabled);
      } else if (key === 'memoEnabled') {
        state.settings.memoEnabled = !state.settings.memoEnabled;
        if (state.settings.memoEnabled) state.memo.expanded = true;
        setSwitchState(sw, state.settings.memoEnabled);
      } else if (key === 'resetBg') {
        state.settings.customBg = null;
        const colorInput = /** @type {HTMLInputElement | null} */ (overlay.querySelector('#bg-color'));
        if (colorInput) colorInput.value = '#dceaff';
        sw.classList.add('muted');
        clearTimeout(localSaveTimer);
        localSaveTimer = null;
        localSaveDirty = false;
        saveLocal();
        applyWindowChrome();
        return;
      } else if (key === 'clickThrough') {
        state.settings.clickThrough = !state.settings.clickThrough;
        setSwitchState(sw, state.settings.clickThrough);
        saveLocal();
        if (state.settings.clickThrough) {
          close({ restoreFocus: false });
          const tray = interaction.trayLabel || '菜单栏图标';
          showToast(`已开启鼠标穿透，可从${tray}「切换鼠标穿透」关闭`);
        }
        applyWindowChrome();
        return;
      } else if (key === 'autostart') {
        bridge.toggleAutostart().then((next) => {
          if (next !== null && overlay.isConnected) setSwitchState(sw, next);
        });
        return;
      } else if (key === 'lan') {
        close({ restoreFocus: false });
        openLanSettings(syncStore, reopen);
        return;
      } else if (key === 'sync') {
        close({ restoreFocus: false });
        openSyncSettings(syncStore, reopen);
        return;
      } else if (key === 'remindersEnabled') {
        state.settings.remindersEnabled = state.settings.remindersEnabled === false;
        setSwitchState(sw, state.settings.remindersEnabled);
      } else if (key === 'export') {
        handleExport();
        return;
      } else if (key === 'categories') {
        close({ restoreFocus: false });
        classificationUI.openManager('projects', reopen);
        return;
      } else if (key === 'import') {
        handleImport();
        return;
      }
      saveLocal();
      applyWindowChrome();
      render();
      return;
    }

    const ap = /** @type {HTMLElement | null} */ (target?.closest('button[data-ap]'));
    if (ap && overlay.contains(ap)) {
      const state = getState();
      state.settings.appearance = ap.dataset.ap;
      overlay.querySelectorAll('button[data-ap]').forEach((b) => { b.classList.toggle('on', b === ap); });
      saveLocal();
      applyWindowChrome();
    }
  });

  const opRange = /** @type {HTMLInputElement | null} */ (overlay.querySelector('#op-range'));
  opRange?.addEventListener('input', (e) => {
    const value = normalizeOpacity(/** @type {HTMLInputElement} */ (e.target).value);
    setOpacity(getState, value);
    const labelEl = overlay.querySelector('[data-opacity-label]');
    if (labelEl) labelEl.textContent = `${Math.round(value * 100)}%`;
    applyWindowChrome();
    scheduleLocalSave();
  });
  opRange?.addEventListener('change', flushLocalSave);

  const bgColor = /** @type {HTMLInputElement | null} */ (overlay.querySelector('#bg-color'));
  bgColor?.addEventListener('input', (e) => {
    const state = getState();
    const rgb = hexToRgb(/** @type {HTMLInputElement} */ (e.target).value);
    if (!rgb) return;
    state.settings.customBg = rgb;
    overlay.querySelector('[data-s="resetBg"]')?.classList.remove('muted');
    applyWindowChrome();
    scheduleLocalSave();
  });
  bgColor?.addEventListener('change', flushLocalSave);

  const updatePanel = overlay.querySelector('[data-update-panel]');
  if (updatePanel) updateChecker.mount(updatePanel);

  if (caps.autostart) {
    bridge.isAutostartEnabled().then((enabled) => {
      if (overlay.isConnected) setSwitchState(overlay.querySelector('#autostart-sw'), enabled);
    });
  }
}
