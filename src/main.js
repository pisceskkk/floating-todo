/* 悬浮待办 · 跨平台前端精简装配入口 (Tauri v2 + Zero-Build Native ES Modules) */
import { DEFAULT_TIME_ZONE } from './shared.js';
import { reorderVisibleItems } from './domain/todo-order.js';
import { dateInZone, shiftDate, setTaskOrder } from './domain/sync-model.js';
import { createDefaultState, dayItems } from './domain/task-actions.js';
import { SyncStore } from './services/sync-store.js';
import { createReminderService } from './services/reminder-service.js';
import { createAppStore } from './state/app-store.js';
import { detectPlatform, applyPlatformClasses, createPlatformBridge } from './platform/platform.js';
import { createWindowController } from './platform/window-controller.js';
import { isCompact } from './platform/window-layout.js';
import { createWindowChromeController } from './platform/window-chrome.js';
import { createMobileViewportController } from './platform/mobile-viewport.js';
import { setupShortcutsAndDeepLinks } from './platform/shortcuts-deeplink.js';
import { showToast, clearToast } from './ui/toast.js';
import { closeTopModal, closeAllModals } from './ui/modal.js';
import { reconcilePanel } from './ui/list-reconciler.js';
import { buildFloatingHtml, buildPanelHtml } from './ui/app-view.js';
import { createClassificationUI } from './ui/classification-ui.js';
import { createDragSortController } from './ui/drag-sort.js';
import { closeMenu, hasOpenMenu } from './ui/row-menu.js';
import { openSettings as openSettingsDialog, syncOpenSettingsSwitches, syncOpenSettingsSurface } from './ui/settings-ui.js';
import { openSyncSettings, confirmImport } from './ui/sync-ui.js';
import { openLanSettings } from './ui/lan-ui.js';
import { createUpdateChecker } from './ui/update-ui.js';
import { bindPanelEvents } from './ui/panel-events.js';

const platform = detectPlatform();
const platformProfile = platform.profile;
applyPlatformClasses(platform);
const bridge = createPlatformBridge({ platform });

const app = document.getElementById('app');
const timeZone = () => syncStore?.doc?.sync?.timeZone || DEFAULT_TIME_ZONE;
const todayStr = (d = new Date()) => dateInZone(timeZone(), d);
const yesterdayStr = () => shiftDate(todayStr(), -1);

/* ---------------- 数据层与状态层 ---------------- */

let store = null;
const syncStore = new SyncStore({
  invoke: (name, args) => bridge.invoke(name, args),
  native: platform.isNative,
  mobile: platform.isMobile,
  onChange: (view) => { if (store) { store.state = view; render(); } },
  onStatus: () => window.dispatchEvent(new Event('todo-sync-status')),
});

let initialState = createDefaultState({ today: todayStr() });
try {
  initialState = await syncStore.init(initialState);
  if (platform.isWindows && initialState.settings.showOnDesktop) {
    initialState.settings.alwaysOnTop = false;
  }
} catch (error) {
  app.textContent = `本地数据库无法打开，已停止写入以保留数据。请重启或恢复备份。${error}`;
  throw error;
}

const classificationUI = createClassificationUI({
  getState: () => store.state,
  save: () => store.save(),
  render,
  openSettings,
});

store = createAppStore({
  initialState,
  syncStore,
  todayStr,
  yesterdayStr,
  onRender: render,
  showToast,
  isFiltered: (item) => classificationUI.filtered(item),
  onClearClassificationFilters: () => {
    classificationUI.filters.project = '';
    classificationUI.filters.tags = [];
  },
});

/* ---------------- 平台窗口与 UI 控制器 ---------------- */

const windowUI = createWindowController({
  api: bridge.windowApi,
  moveToScreen: (x, y) => bridge.setWindowScreenPosition(x, y),
  onChange: () => { updateCompact(false); render(); },
  onError: (error) => {
    console.error('Failed to change floating window', error);
    showToast('窗口切换失败，请重试');
  },
  mobile: platform.isMobile,
});

const chromeUI = createWindowChromeController({
  platform,
  platformProfile,
  bridge,
  windowUI,
  getState: () => store.state,
  save: () => store.saveLocal(),
  render,
  onSurfaceChange: () => syncOpenSettingsSurface(chromeUI.shouldShowShadowToggle()),
});

const updateChecker = createUpdateChecker({
  invoke: bridge.invoke ? (name) => bridge.invoke(name) : null,
  listen: bridge.listen ? (event, handler) => bridge.listen(event, handler) : null,
  openExternal: bridge.openExternal,
  notice: (text) => showToast(text),
});

const mobileViewport = createMobileViewportController({ app, enabled: platform.isMobile });

const dragSort = createDragSortController({
  app,
  getItems: (row) => (row.dataset.kind === 'recurring' ? store.state.recurringItems : dayItems(store.state, row.dataset.day)),
  isFiltered: (item) => classificationUI.filtered(item),
  onDragActivate: () => closeMenu(),
  onCommit: (row, orderedIds) => {
    const list = row.dataset.kind === 'recurring' ? store.state.recurringItems : dayItems(store.state, row.dataset.day);
    const ordered = reorderVisibleItems(list, orderedIds);
    setTaskOrder(syncStore.doc, ordered.map((item) => item.id), row.dataset.row);
    if (row.dataset.kind === 'recurring') store.state.recurringItems = ordered;
    else store.state.itemsByDay[row.dataset.day] = ordered;
    store.save();
    store.state = syncStore.refresh(false);
  },
  onAfterRender: (id, scrollTop) => {
    render();
    const row = [...app.querySelectorAll('[data-row]')].find((el) => /** @type {HTMLElement} */ (el).dataset.row === id);
    if (row) {
      if (scrollTop !== null) row.parentElement.scrollTop = scrollTop;
      /** @type {HTMLElement | null} */ (row.querySelector('.drag-handle'))?.focus({ preventScroll: true });
    }
  },
});

const reminderService = createReminderService({
  getState: () => store.state,
  getTimeZone: timeZone,
  rollOverIfNeeded: () => store.rollOverIfNeeded(),
  save: () => store.save(),
  bridge,
});

/* ---------------- 局部 Keyed 渲染与悬浮窗切换 ---------------- */

function onDragStart(e) {
  if (platform.isMobile || e.button !== 0 || e.target.closest('button, input, select, textarea')) return;
  bridge.startDragging();
}

function restoreFocus(restoreInput) {
  if (restoreInput && !store.focusMain && !store.focusRecur) {
    const field = document.getElementById(restoreInput.id);
    if ((field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) && document.activeElement !== field) {
      field.focus({ preventScroll: true });
      if (restoreInput.start != null) field.setSelectionRange(restoreInput.start, restoreInput.end);
    }
  }
  if (store.focusMain) {
    const mi = document.getElementById('main-input');
    if (mi instanceof HTMLInputElement) { mi.focus({ preventScroll: true }); mi.setSelectionRange(mi.value.length, mi.value.length); }
    store.focusMain = false;
  }
  if (store.focusRecur) {
    document.getElementById('recur-input')?.focus({ preventScroll: true });
    store.focusRecur = false;
  }
}

function render() {
  if (classificationUI.isComposing()) return;
  dragSort.cancel();
  const oldInput = document.activeElement;
  const restoreInput =
    (oldInput instanceof HTMLInputElement || oldInput instanceof HTMLTextAreaElement) &&
    oldInput.matches('#main-input, #quick-input, #recur-input, #memo-input')
      ? { id: oldInput.id, start: oldInput.selectionStart, end: oldInput.selectionEnd }
      : null;

  store.rollOverIfNeeded();
  chromeUI.applyWindowChrome();
  document.documentElement.dataset.windowMode = windowUI.mode;
  document.documentElement.dataset.floating = String(windowUI.floating);
  document.documentElement.dataset.expandX = windowUI.direction.horizontal;
  document.documentElement.dataset.expandY = windowUI.direction.vertical;

  const currentList = app.querySelector('.list');
  if (!windowUI.transitioning && currentList) store.listScrollTop = currentList.scrollTop;

  if (windowUI.floating) {
    app.dataset.renderMode = 'floating';
    app.dataset.compact = 'false';
    app.innerHTML = buildFloatingHtml({
      state: store.state,
      mode: windowUI.mode,
      quickDraft: store.quickDraft,
      quickDay: store.quickDay,
      quickError: store.quickError,
      quickMessage: store.quickMessage,
    });
    app.querySelector('.mini-bar')?.addEventListener('mousedown', onDragStart);
    classificationUI.afterRender();
    if (windowUI.mode === 'quick' && restoreInput?.id === 'quick-input') {
      const field = document.getElementById('quick-input');
      if (field instanceof HTMLInputElement) {
        field.focus();
        if (restoreInput.start != null) field.setSelectionRange(restoreInput.start, restoreInput.end);
      }
    }
    return;
  }

  const panelHtml = buildPanelHtml({
    state: store.state, today: todayStr(), compact: store.compact, isMobile: platform.isMobile,
    platformProfile, classificationUI, draft: store.draft, composerEditId: store.composerEditId,
    recurDraft: store.recurDraft, recurringComposerOpen: store.recurringComposerOpen, recurringCollapsed: store.recurringCollapsed,
  });
  const { fullRender } = reconcilePanel(app, panelHtml, { compact: store.compact, onHeaderMousedown: platform.isMobile ? null : onDragStart });
  const renderedList = app.querySelector('.list');
  if (renderedList && fullRender) renderedList.scrollTop = store.listScrollTop;
  const activeIsComposer = document.activeElement?.matches?.('#main-input, #quick-input, #recur-input');
  classificationUI.afterRender({ preserveAutocomplete: !fullRender && activeIsComposer });
  restoreFocus(restoreInput);
  mobileViewport.sync();
}

async function collapseWindow() {
  if (!platformProfile.capabilities.miniBar) return;
  const listEl = app.querySelector('.list');
  if (listEl) store.listScrollTop = listEl.scrollTop;
  closeMenu(); classificationUI.closeAutocomplete(); clearToast();
  if (await windowUI.setMode('mini')) /** @type {HTMLElement | null} */ (app.querySelector('.mini-count'))?.focus({ preventScroll: true });
}
async function expandWindow() {
  if (platform.isMobile) return;
  classificationUI.closeAutocomplete();
  if (await windowUI.setMode('panel')) /** @type {HTMLElement | null} */ (app.querySelector('[data-act="collapse"]'))?.focus({ preventScroll: true });
}
async function openQuickCapture() {
  if (platform.isMobile) return;
  if (!store.quickDraft.trim()) store.quickDay = store.state.selectedDay;
  store.quickError = ''; store.quickMessage = '';
  if (await windowUI.setMode('quick')) document.getElementById('quick-input')?.focus();
}
async function closeQuickCapture() {
  if (platform.isMobile) return;
  classificationUI.closeAutocomplete();
  if (await windowUI.setMode('mini')) /** @type {HTMLElement | null} */ (app.querySelector('.mini-add'))?.focus({ preventScroll: true });
}
async function toggleRecentTasks() {
  if (platform.isMobile) return;
  const next = windowUI.mode === 'stack' ? 'tasks' : windowUI.mode === 'tasks' ? 'mini' : 'stack';
  if (await windowUI.setMode(next)) /** @type {HTMLElement | null} */ (app.querySelector('.mini-peek'))?.focus({ preventScroll: true });
}

function openSettings() {
  openSettingsDialog({
    getState: () => store.state, platform, platformProfile, bridge, syncStore, classificationUI, showToast, updateChecker,
    resolvedSurfaceStyle: chromeUI.resolvedSurfaceStyle, shouldShowShadowToggle: chromeUI.shouldShowShadowToggle,
    getOpacity: chromeUI.resolvedOpacity,
    save: () => store.save(), saveLocal: () => store.saveLocal(), applyWindowChrome: chromeUI.applyWindowChrome, render,
    openLanSettings, openSyncSettings, confirmImport,
    onImportComplete: () => { store.resetAfterImport(); chromeUI.applyWindowChrome(); render(); },
  });
}

/* ---------------- 事件装配、窗口缩放与生命周期 ---------------- */

bindPanelEvents({
  app, store, windowUI, platformProfile, bridge, classificationUI, render, openSettings,
  collapseWindow, expandWindow, openQuickCapture, closeQuickCapture, toggleRecentTasks,
});

if (!platform.isMobile) {
  document.querySelectorAll('.resize').forEach((h) => {
    h.addEventListener('mousedown', (e) => {
      const me = /** @type {MouseEvent} */ (e);
      if (me.button !== 0 || windowUI.floating || windowUI.transitioning) return;
      me.preventDefault();
      bridge.startResizeDragging(/** @type {HTMLElement} */ (h).dataset.dir);
    });
  });
  document.addEventListener('pointerdown', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (windowUI.mode === 'quick' && !target?.closest('.quick-capture, .mini-bar, .category-suggestions')) {
      closeQuickCapture();
    }
  });
  window.addEventListener('blur', () => {
    setTimeout(() => {
      if (windowUI.mode === 'quick' && !windowUI.transitioning && !document.hasFocus() && document.activeElement?.tagName !== 'SELECT') {
        closeQuickCapture();
      }
    }, 80);
  });
}

function updateCompact(redraw = true) {
  windowUI.observeSize();
  const nextCompact = !platform.isMobile && !windowUI.floating && isCompact({ width: window.innerWidth, height: window.innerHeight });
  const changed = nextCompact !== store.compact;
  store.compact = nextCompact;
  document.documentElement.classList.toggle('compact', nextCompact);
  if (changed && redraw) render();
  if (redraw) chromeUI.retryNativeSurfaceOnResize();
}
window.addEventListener('resize', () => updateCompact());

setupShortcutsAndDeepLinks({
  platform, bridge, windowUI, store, chromeUI, classificationUI, dragSort,
  closeMenu, hasOpenMenu, closeTopModal, closeAllModals,
  openQuickCapture, expandWindow, syncOpenSettingsSwitches, render,
});

updateCompact(false);
render();

const refreshTimer = setInterval(() => render(), 5 * 60 * 1000);
reminderService.start();

syncStore.notice = (text) => showToast(text);
syncStore.canSync = () =>
  !classificationUI.isComposing() &&
  !store.hasPendingMemoSave() &&
  !store.composerEditId &&
  !store.recurEditId &&
  !document.querySelector('.overlay:not(.sync-overlay)');
syncStore.start();
if (platformProfile.capabilities.nativeUpdates) updateChecker.start();

window.addEventListener('pagehide', () => store.flushMemoSave());
document.addEventListener('visibilitychange', () => { if (document.hidden) store.flushMemoSave(); });

let lastStorageError = '';
window.addEventListener('todo-sync-status', () => {
  if (syncStore.storageError && syncStore.storageError !== lastStorageError) {
    showToast(syncStore.error);
  }
  lastStorageError = syncStore.storageError || '';
});

window.addEventListener('beforeunload', () => {
  clearInterval(refreshTimer);
  reminderService.stop();
  store.dispose();
  updateChecker.stop();
  syncStore.stop();
  chromeUI.dispose();
  dragSort.dispose();
  mobileViewport.dispose();
  classificationUI.destroy();
  bridge.dispose();
});
