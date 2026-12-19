/* 悬浮待办 · 跨平台前端编排入口 (Tauri v2 + Native ES Modules) */
import { parseClassification, resolveClassification, editText } from './classification.js';
import { createClassificationUI } from './classification-ui.js';
import { reorderVisibleItems } from './todo-order.js';
import { createWindowController } from './window-controller.js';
import { isCompact } from './window-layout.js';
import { SyncStore } from './sync-store.js';
import { dateInZone, shiftDate, setTaskOrder, dateForDay, dayKey } from './sync-model.js';
import { parseSchedule, dueReminders } from './schedule.js';
import { openScheduleEditor } from './schedule-ui.js';
import { createEntry, parseEntry, reminderTasks, repeatingOn, tasksForDate, rescheduleTask } from './agenda.js';
import { startAgentBridge } from './agent-bridge.js';
import { openSyncSettings, confirmImport } from './sync-ui.js';
import { openLanSettings } from './lan-ui.js';
import { createUpdateChecker } from './update-ui.js';
import { DAY_KEYS, DAY_TITLE, DEFAULT_TIME_ZONE } from './shared.js';
import { detectPlatform, applyPlatformClasses, createPlatformBridge } from './platform.js';
import { nowHHMM, parseTime } from './task-parser.js';
import {
  createDefaultState,
  dayItems,
  toggleTask,
  deleteTask,
  updateTask,
  moveTask,
  clearCompletedTasks,
  addRecurringTask,
  toggleRecurringTask,
  deleteRecurringTask,
  updateRecurringTaskTitle,
  pinTaskAsRecurring,
  unpinRecurringTask,
} from './task-actions.js';
import { closeTopModal, closeAllModals } from './modal.js';
import { createDragSortController } from './drag-sort.js';
import { createMobileViewportController } from './mobile-viewport.js';
import { createWindowChromeController } from './window-chrome.js';
import { buildFloatingHtml, buildPanelHtml, celebrate } from './app-view.js';
import {
  openRowMenu,
  closeMenu,
  hasOpenMenu,
  openDetailEditor,
  openSettings as openSettingsDialog,
  syncOpenSettingsSwitches,
  syncOpenSettingsSurface,
} from './settings-ui.js';

const platform = detectPlatform();
applyPlatformClasses(platform);
const bridge = createPlatformBridge({ platform });

let syncStore = null;
let memoSaveTimer = null;

const timeZone = () => syncStore?.doc?.sync?.timeZone || DEFAULT_TIME_ZONE;
const todayStr = (d = new Date()) => dateInZone(timeZone(), d);
const yesterdayStr = () => shiftDate(todayStr(), -1);

/* ---------------- 状态初始化与持久化 ---------------- */

let state = createDefaultState({ today: todayStr() });
syncStore = new SyncStore({
  invoke: (name, args) => bridge.invoke(name, args),
  native: platform.isNative,
  mobile: platform.isMobile,
  onChange: (view) => { state = view; render(); },
  onStatus: () => window.dispatchEvent(new Event('todo-sync-status')),
});

try {
  state = await syncStore.init(state);
  if (platform.isWindows && state.settings.showOnDesktop) {
    state.settings.alwaysOnTop = false;
  }
} catch (error) {
  document.getElementById('app').textContent = `本地数据库无法打开，已停止写入以保留数据。请重启或恢复备份。${error}`;
  throw error;
}

function save() {
  clearTimeout(memoSaveTimer);
  memoSaveTimer = null;
  syncStore.commit(state);
}

/* 跨天只更新展示，历史完成状态和删除记录留在数据库中。 */
function rollOverIfNeeded() {
  if (state.lastActiveDate !== todayStr()) {
    save();
    state = syncStore.refresh(false);
    if (draftPlan?.date < state.lastActiveDate) draftPlan = null;
    if (quickPlan?.date < state.lastActiveDate) quickPlan = null;
    if (!DAY_KEYS.includes(quickDay)) quickDay = dayKey(quickDay, state.lastActiveDate);
  }
}

/* ---------------- 控制器与交互状态 ---------------- */

const app = document.getElementById('app');

const classificationUI = createClassificationUI({
  getState: () => state,
  save,
  render,
  openSettings,
});

const windowUI = createWindowController({
  api: bridge.windowApi,
  moveToScreen: (x, y) => bridge.setWindowScreenPosition(x, y),
  onChange: () => { updateCompact(false); render(); },
  onError: (error) => {
    console.error('Failed to change floating window', error);
    classificationUI.showNotice('窗口切换失败，请重试');
  },
  mobile: platform.isMobile,
});

const chromeUI = createWindowChromeController({
  platform,
  bridge,
  windowUI,
  getState: () => state,
  save,
  render,
  onSurfaceChange: () => syncOpenSettingsSurface(chromeUI.shouldShowShadowToggle()),
});

const updateChecker = createUpdateChecker({
  invoke: bridge.invoke ? (name) => bridge.invoke(name) : null,
  listen: bridge.listen ? (event, handler) => bridge.listen(event, handler) : null,
  openExternal: bridge.openExternal,
  notice: (text) => classificationUI.showNotice(text),
});

const mobileViewport = createMobileViewportController({
  app,
  enabled: platform.isMobile,
});

let compact = false;
let draft = '';
let draftPlan = null;
let quickPlan = null;
let composerEditId = null;
let composerEditDay = null;
let recurDraft = '';
let recurringComposerOpen = false;
let recurEditId = null;
let focusMain = false;
let focusRecur = false;
let quickDraft = '';
let quickDay = state.selectedDay;
let quickError = '';
let quickMessage = '';
let listScrollTop = 0;

function clearEditIfMatches(id) {
  if (composerEditId === id) { composerEditId = null; composerEditDay = null; draft = ''; }
  if (recurEditId === id) { recurEditId = null; recurDraft = ''; }
}

/* ---------------- 拖拽排序控制器 ---------------- */

function dragItems(row) {
  return row.dataset.kind === 'recurring' ? state.recurringItems : dayItems(state, row.dataset.day);
}

const dragSort = createDragSortController({
  app,
  getItems: (row) => {
    if (row.dataset.kind !== 'recurring') return dragItems(row);
    const date = dateForDay(row.dataset.day, state.lastActiveDate);
    return tasksForDate(state, date).filter((item) => item.recurring);
  },
  isFiltered: (item) => classificationUI.filtered(item),
  onDragActivate: () => closeMenu(),
  onCommit: (row, orderedIds) => {
    // Reorder the actual series, not the per-date copies rendered by the panel.
    // Today's checkbox cannot determine another day's drag group.
    const ordered = reorderVisibleItems(dragItems(row), orderedIds, row.dataset.kind !== 'recurring');
    setTaskOrder(syncStore.doc, ordered.map((item) => item.id), row.dataset.row);
    if (row.dataset.kind === 'recurring') state.recurringItems = ordered;
    else state.itemsByDay[row.dataset.day] = ordered;
    save();
    state = syncStore.refresh(false);
  },
  onAfterRender: (id, scrollTop) => {
    render();
    const row = [...app.querySelectorAll('[data-row]')].find((el) => el.dataset.row === id);
    if (row) {
      if (scrollTop !== null) row.parentElement.scrollTop = scrollTop;
      row.querySelector('.drag-handle')?.focus({ preventScroll: true });
    }
  },
});

/* ---------------- 视图渲染 ---------------- */

function restoreFocus(restoreInput) {
  if (restoreInput && !focusMain && !focusRecur) {
    const field = document.getElementById(restoreInput.id);
    if (field) {
      field.focus({ preventScroll: true });
      if (restoreInput.start != null) field.setSelectionRange(restoreInput.start, restoreInput.end);
    }
  }
  if (focusMain) {
    const mi = document.getElementById('main-input');
    if (mi) { mi.focus({ preventScroll: true }); mi.setSelectionRange(mi.value.length, mi.value.length); }
    focusMain = false;
  }
  if (focusRecur) {
    const ri = document.getElementById('recur-input');
    if (ri) ri.focus({ preventScroll: true });
    focusRecur = false;
  }
}

function render() {
  if (classificationUI.isComposing()) return;
  dragSort.cancel();
  const oldInput = document.activeElement;
  const restoreInput = oldInput?.matches?.('#main-input, #quick-input, #recur-input, #memo-input')
    ? { id: oldInput.id, start: oldInput.selectionStart, end: oldInput.selectionEnd }
    : null;
  rollOverIfNeeded();
  chromeUI.applyWindowChrome();
  document.documentElement.dataset.windowMode = windowUI.mode;
  document.documentElement.dataset.floating = String(windowUI.floating);
  document.documentElement.dataset.expandX = windowUI.direction.horizontal;
  document.documentElement.dataset.expandY = windowUI.direction.vertical;

  const currentList = app.querySelector('.list');
  if (!windowUI.transitioning && currentList) listScrollTop = currentList.scrollTop;

  if (windowUI.floating) {
    app.innerHTML = buildFloatingHtml({ state, mode: windowUI.mode, quickDraft, quickDay, quickError, quickMessage, quickPlan });
    app.querySelector('.mini-bar')?.addEventListener('mousedown', onDragStart);
    classificationUI.afterRender();
    if (windowUI.mode === 'quick' && restoreInput?.id === 'quick-input') {
      const field = document.getElementById('quick-input');
      if (field) {
        field.focus();
        if (restoreInput.start != null) field.setSelectionRange(restoreInput.start, restoreInput.end);
      }
    }
    return;
  }

  app.innerHTML = buildPanelHtml({
    state,
    today: todayStr(),
    compact,
    isMobile: platform.isMobile,
    classificationUI,
    draft,
    draftPlan,
    composerEditId,
    recurDraft,
    recurringComposerOpen,
  });
  const renderedList = app.querySelector('.list');
  if (renderedList) renderedList.scrollTop = listScrollTop;
  classificationUI.afterRender();
  restoreFocus(restoreInput);
  if (!platform.isMobile) {
    app.querySelector('.header')?.addEventListener('mousedown', onDragStart);
  }
  mobileViewport.sync();
}

/* ---------------- 悬浮模式与提交逻辑 ---------------- */

function onDragStart(e) {
  if (platform.isMobile || e.button !== 0 || e.target.closest('button, input, select, textarea')) return;
  bridge.startDragging();
}

async function collapseWindow() {
  if (platform.isMobile) return;
  const listEl = app.querySelector('.list');
  if (listEl) listScrollTop = listEl.scrollTop;
  closeMenu();
  classificationUI.closeAutocomplete();
  document.querySelector('.classification-notice')?.remove();
  if (await windowUI.setMode('mini')) app.querySelector('.mini-count')?.focus({ preventScroll: true });
}

async function expandWindow() {
  if (platform.isMobile) return;
  classificationUI.closeAutocomplete();
  if (await windowUI.setMode('panel')) app.querySelector('[data-act="collapse"]')?.focus({ preventScroll: true });
}

async function openQuickCapture() {
  if (platform.isMobile) return;
  if (!quickDraft.trim() && !quickPlan) quickDay = state.selectedDay;
  quickError = '';
  quickMessage = '';
  if (await windowUI.setMode('quick')) document.getElementById('quick-input')?.focus();
}

async function closeQuickCapture() {
  if (platform.isMobile) return;
  classificationUI.closeAutocomplete();
  if (await windowUI.setMode('mini')) app.querySelector('.mini-add')?.focus({ preventScroll: true });
}

async function toggleRecentTasks() {
  if (platform.isMobile) return;
  const next = windowUI.mode === 'stack' ? 'tasks' : windowUI.mode === 'tasks' ? 'mini' : 'stack';
  if (await windowUI.setMode(next)) app.querySelector('.mini-peek')?.focus({ preventScroll: true });
}

function chooseDay(day) {
  state.selectedDay = day;
  listScrollTop = 0;
  app.querySelector('.list')?.scrollTo(0, 0);
  if (draftPlan) draftPlan.date = dateForDay(day, state.lastActiveDate);
}

function visitMonth() {
  classificationUI.closeAutocomplete();
  openScheduleEditor({
    dateOnly: true,
    today: state.lastActiveDate,
    date: dateForDay(state.selectedDay, state.lastActiveDate),
    isMarked: (date) => tasksForDate(state, date).some((task) => !task.completed),
    onSave: ({ date }) => {
      chooseDay(dayKey(date, state.lastActiveDate));
      save();
      render();
    },
  });
}

function openTaskPlan(task, day, recurring) {
  if (!task) return;
  const today = state.lastActiveDate;
  openScheduleEditor({
    today,
    date: task.scheduledDate || dateForDay(day, today),
    time: task.time,
    repeat: recurring ? task.repeat || 'daily' : 'none',
    leadMinutes: task.leadMinutes || 0,
    title: recurring ? '编辑重复安排' : '日期与提醒',
    onSave: (plan) => {
      rollOverIfNeeded();
      const result = rescheduleTask(state, task.id, day, recurring, plan);
      if (!result) { classificationUI.showNotice('任务已变化，请重新打开'); return; }
      if (result.moved) setTaskOrder(syncStore.doc, result.destination.map((t) => t.id), task.id);
      clearEditIfMatches(task.id);
      chooseDay(result.key);
      save();
      render();
      checkReminders();
    },
  });
}

async function openDraftPlan(quick) {
  classificationUI.closeAutocomplete();
  const today = state.lastActiveDate;
  const day = quick ? quickDay : state.selectedDay;
  let parsed;
  try {
    parsed = parseSchedule(quick ? quickDraft : draft, today, dateForDay(day, today));
  } catch (error) {
    if (quick) { quickError = error.message; render(); }
    else classificationUI.showNotice(error.message);
    return;
  }
  if (quick && !await windowUI.setMode('planning')) return;
  const restore = async () => {
    if (quick) {
      await windowUI.setMode('quick');
      document.getElementById('quick-input')?.focus();
    } else { focusMain = true; render(); }
  };
  openScheduleEditor({
    ...parsed, ...(quick ? quickPlan : draftPlan), today, title: '日期与提醒',
    onCancel: restore,
    onSave: (plan) => {
      const key = dayKey(plan.date, state.lastActiveDate);
      if (quick) {
        quickDraft = parsed.title;
        quickPlan = plan;
        quickDay = key;
        quickError = '';
      } else {
        draft = parsed.title;
        draftPlan = plan;
        chooseDay(key);
      }
      restore();
    },
  });
}

function toggleOccurrence(id, day = 'today') {
  const today = state.lastActiveDate;
  const date = dateForDay(day, today);
  if (date === today) return toggleRecurringTask(state, id, today, yesterdayStr());
  const item = state.recurringItems.find((t) => t.id === id);
  if (!item || !repeatingOn(item, date)) return null;
  const dates = new Set(item.completedDates);
  const wasOpen = !dates.delete(date);
  if (wasOpen) dates.add(date);
  item.completedDates = [...dates].sort();
  return { item, wasOpen };
}

async function commitQuick() {
  if (!quickDraft.trim() || classificationUI.isComposing()) return;
  rollOverIfNeeded();
  const today = state.lastActiveDate;
  let plan;
  try {
    plan = parseEntry(quickDraft, today, dateForDay(quickDay, today), quickPlan || {});
    createEntry(state, plan);
  } catch (error) { quickError = error.message; render(); return; }
  save();
  quickPlan = null;
  quickDraft = '';
  quickError = '';
  quickMessage = '已添加到' + (DAY_TITLE[dayKey(plan.date, today)] || plan.date);
  await closeQuickCapture();
}

function commitMain() {
  const t = draft.trim();
  if (!t) return;
  const parsed = parseClassification(t);
  let savedTask;
  rollOverIfNeeded();
  if (composerEditId) {
    if (!parsed.title) { classificationUI.showNotice('请填写任务标题'); return; }
    const existing = state.itemsByDay[composerEditDay]?.find((it) => it.id === composerEditId);
    if (!existing) { cancelEdit(); return; }
    savedTask = updateTask(state, composerEditId, composerEditDay, {
      title: parsed.title,
      classification: resolveClassification(state, parsed.tokens),
    });
    composerEditId = null;
    composerEditDay = null;
    save();
  } else {
    const today = state.lastActiveDate;
    try {
      const plan = parseEntry(t, today, dateForDay(state.selectedDay, today), draftPlan || {});
      savedTask = createEntry(state, plan);
      draftPlan = null;
      if (dayKey(plan.date, today) !== state.selectedDay) chooseDay(dayKey(plan.date, today));
    } catch (error) { classificationUI.showNotice(error.message); return; }
    save();
  }
  draft = '';
  focusMain = true;
  render();
  if (savedTask && !classificationUI.filtered(savedTask)) {
    classificationUI.showNotice('任务已保存，当前筛选未包含它', true);
  }
}

function startEdit(id, day) {
  const it = state.itemsByDay[day]?.find((i) => i.id === id);
  if (!it) return;
  state.selectedDay = day;
  composerEditId = id;
  composerEditDay = day;
  draftPlan = null;
  draft = editText(state, it);
  focusMain = true;
  render();
}

function cancelEdit() {
  composerEditId = null;
  composerEditDay = null;
  draft = '';
  focusMain = true;
  render();
}

function commitRecur() {
  const t = recurDraft.trim();
  if (!t) return;
  const classified = parseClassification(t);
  if (!classified.title) { classificationUI.showNotice('请填写任务标题'); return; }
  let savedTask;
  rollOverIfNeeded();
  if (recurEditId) {
    const existing = state.recurringItems.find((it) => it.id === recurEditId);
    if (existing) {
      savedTask = updateRecurringTaskTitle(state, recurEditId, classified.title, resolveClassification(state, classified.tokens));
      if (savedTask) save();
    }
    recurEditId = null;
  } else {
    const parsed = parseTime(classified.title);
    const time = parsed ? parsed.time : null;
    const title = parsed ? classified.title.replace(parsed.match, ' ').replace(/\s+/g, ' ').trim() : classified.title;
    if (!title) { classificationUI.showNotice('请填写任务标题'); return; }
    savedTask = addRecurringTask(state, { title, time, classification: resolveClassification(state, classified.tokens) });
    if (savedTask) save();
  }
  recurDraft = '';
  focusRecur = true;
  render();
  if (savedTask && !classificationUI.filtered(savedTask)) {
    classificationUI.showNotice('任务已保存，当前筛选未包含它', true);
  }
}

function startRecurEdit(id) {
  const it = state.recurringItems.find((i) => i.id === id);
  if (!it) return;
  recurringComposerOpen = true;
  recurEditId = id;
  recurDraft = editText(state, it);
  focusRecur = true;
  render();
}

function openSettings() {
  openSettingsDialog({
    getState: () => state,
    platform,
    bridge,
    syncStore,
    classificationUI,
    updateChecker,
    resolvedSurfaceStyle: chromeUI.resolvedSurfaceStyle,
    shouldShowShadowToggle: chromeUI.shouldShowShadowToggle,
    save,
    applyWindowChrome: chromeUI.applyWindowChrome,
    render,
    openLanSettings,
    openSyncSettings,
    confirmImport,
    onImportComplete: () => {
      classificationUI.filters.project = '';
      classificationUI.filters.tags = [];
      draft = '';
      draftPlan = quickPlan = null;
      recurDraft = '';
      composerEditId = null;
      composerEditDay = null;
      recurEditId = null;
      chromeUI.applyWindowChrome();
      render();
    },
  });
}

/* ---------------- 提醒通知 ---------------- */

let checkingReminders = false;

function collectReminders() {
  return dueReminders(reminderTasks(state), state.lastActiveDate, nowHHMM(timeZone()), syncStore.doc.receipts);
}

async function checkReminders() {
  if (checkingReminders) return;
  checkingReminders = true;
  try {
    const before = state.lastActiveDate;
    rollOverIfNeeded();
    if (before !== state.lastActiveDate) render();
    if (state.settings.remindersEnabled === false || !collectReminders().length) return;
    // Permission prompts may stay open across edits, midnight or a sync.
    if (!await bridge.ensureNotifyPermission() || state.settings.remindersEnabled === false) return;
    rollOverIfNeeded();
    let sent = false;
    for (const item of collectReminders()) {
      const options = {
        title: item.leadMinutes ? '悬浮待办 · 提前提醒' : '悬浮待办 · 到点提醒',
        body: (item.date === state.lastActiveDate ? '' : '明天 ') + item.time + '　' + item.title,
      };
      try {
        // Await native acceptance before consuming this occurrence's receipt.
        if (platform.isNative) await bridge.invoke('plugin:notification|notify', { options });
        else await bridge.sendNotification(options);
        syncStore.doc.receipts[item.key] = true;
        sent = true;
      } catch (error) {
        console.error('发送本机提醒失败', error);
      }
    }
    if (sent) await syncStore.persist();
  } catch (error) {
    console.error('检查提醒失败', error);
  } finally {
    checkingReminders = false;
  }
}

/* ---------------- DOM 事件委托 ---------------- */

function mutateAndRender(fn) {
  rollOverIfNeeded();
  const result = fn();
  if (result) save();
  render();
  return result;
}

app.addEventListener('click', (e) => {
  if (e.target.closest('[data-class-ui]')) return;
  const link = e.target.closest('a[data-link]');
  if (link) { e.preventDefault(); bridge.openExternal(link.dataset.link); return; }

  const el = e.target.closest('[data-act]');
  if (!el) return;
  const { act, id, day } = el.dataset;

  switch (act) {
    case 'day':
      chooseDay(day);
      save();
      render();
      break;
    case 'more-date': visitMonth(); break;
    case 'draft-time': openDraftPlan(false); break;
    case 'quick-time': openDraftPlan(true); break;
    case 'clear-time': draftPlan = null; focusMain = true; render(); break;
    case 'schedule-item': {
      const recurring = el.dataset.recurring === 'true';
      const list = recurring ? state.recurringItems : dayItems(state, day);
      openTaskPlan(list.find((it) => it.id === id), day, recurring);
      break;
    }
    case 'toggle': {
      const res = mutateAndRender(() => toggleTask(state, id, day));
      if (res?.wasOpen) celebrate(el);
      break;
    }
    case 'rtoggle': {
      const res = mutateAndRender(() => toggleOccurrence(id, day));
      if (res?.wasOpen) celebrate(el);
      break;
    }
    case 'del':
      mutateAndRender(() => { const ok = deleteTask(state, id, day); if (ok) clearEditIfMatches(id); return ok; });
      break;
    case 'rdel':
      mutateAndRender(() => { const ok = deleteRecurringTask(state, id); if (ok) clearEditIfMatches(id); return ok; });
      break;
    case 'unpin':
      mutateAndRender(() => {
        const item = unpinRecurringTask(state, id, todayStr());
        if (!item) return null;
        clearEditIfMatches(id);
        setTaskOrder(syncStore.doc, state.itemsByDay.today.map((t) => t.id), item.id);
        return item;
      });
      break;
    case 'clear':
      mutateAndRender(() => {
        const removed = clearCompletedTasks(state, day, (item) => classificationUI.filtered(item));
        if (removed && composerEditId && composerEditDay === day && !state.itemsByDay[day].some((t) => t.id === composerEditId)) {
          clearEditIfMatches(composerEditId);
        }
        return removed;
      });
      break;
    case 'edit': startEdit(id, day); break;
    case 'redit': startRecurEdit(id); break;
    case 'submit': commitMain(); break;
    case 'canceledit': cancelEdit(); break;
    case 'raddtoggle': recurringComposerOpen = !recurringComposerOpen; focusRecur = recurringComposerOpen; render(); break;
    case 'raddsubmit': commitRecur(); break;
    case 'expand': expandWindow(); break;
    case 'peek': toggleRecentTasks(); break;
    case 'mini-complete': {
      const task = state.itemsByDay[day]?.find((item) => item.id === id);
      if (el.dataset.recurring === 'true') mutateAndRender(() => toggleOccurrence(id, day));
      else if (task && !task.completed) mutateAndRender(() => toggleTask(state, id, day));
      else render();
      (app.querySelector('.mini-complete') || app.querySelector('.mini-peek'))?.focus({ preventScroll: true });
      break;
    }
    case 'collapse': collapseWindow(); break;
    case 'quick-toggle': windowUI.mode === 'quick' ? closeQuickCapture() : openQuickCapture(); break;
    case 'quick-close': closeQuickCapture(); break;
    case 'quick-submit': commitQuick(); break;
    case 'settings': openSettings(); break;
    case 'memotoggle': state.memo.expanded = !state.memo.expanded; save(); render(); break;
    case 'menu': {
      const task = state.itemsByDay[day]?.find((i) => i.id === id);
      openRowMenu({
        id,
        day,
        anchorEl: el,
        task,
        onAction: (m) => {
          if (m === 'edit') startEdit(id, day);
          else if (m === 'schedule') openTaskPlan(task, day, false);
          else if (m === 'detail') {
            openDetailEditor({
              day,
              task,
              classificationUI,
              onSave: ({ title, detail, metadata }) => mutateAndRender(() => updateTask(state, id, day, { title, detail, classification: metadata })),
            });
          } else if (m === 'categories') classificationUI.openTaskCategories(task);
          else if (m === 'pin') {
            mutateAndRender(() => {
              const item = pinTaskAsRecurring(state, id, day);
              if (!item) return null;
              clearEditIfMatches(id);
              setTaskOrder(syncStore.doc, state.recurringItems.map((t) => t.id), item.id);
              return item;
            });
          } else if (m === 'del') {
            mutateAndRender(() => { const ok = deleteTask(state, id, day); if (ok) clearEditIfMatches(id); return ok; });
          } else if (m.startsWith('move:')) {
            const dest = m.slice(5);
            mutateAndRender(() => {
              const item = moveTask(state, id, day, dest, todayStr());
              if (!item) return null;
              clearEditIfMatches(id);
              setTaskOrder(syncStore.doc, state.itemsByDay[dest].map((t) => t.id), item.id);
              return item;
            });
          }
        },
      });
      break;
    }
  }
});

app.addEventListener('input', (e) => {
  if (e.target.id === 'quick-input') {
    quickDraft = e.target.value;
    quickError = '';
    const submitBtn = app.querySelector('[data-act="quick-submit"]');
    if (submitBtn) submitBtn.disabled = !quickDraft.trim();
    const errEl = app.querySelector('.quick-error');
    if (errEl) errEl.hidden = true;
  } else if (e.target.id === 'main-input') {
    draft = e.target.value;
    app.querySelector('[data-act="submit"]')?.classList.toggle('off', !draft.trim());
  } else if (e.target.id === 'recur-input') {
    recurDraft = e.target.value;
  } else if (e.target.id === 'memo-input') {
    state.memo.text = e.target.value;
    clearTimeout(memoSaveTimer);
    memoSaveTimer = setTimeout(save, 400);
  }
});

app.addEventListener('change', (e) => {
  if (e.target.id !== 'quick-day') return;
  quickDay = e.target.value;
  if (quickPlan) quickPlan.date = dateForDay(quickDay, state.lastActiveDate);
});
app.addEventListener('scroll', (e) => {
  if (!windowUI.transitioning && e.target.matches?.('.list')) listScrollTop = e.target.scrollTop;
}, true);
app.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    if (e.target.id === 'quick-input') { e.preventDefault(); commitQuick(); }
    else if (e.target.id === 'main-input') { e.preventDefault(); commitMain(); }
    else if (e.target.id === 'recur-input') { e.preventDefault(); commitRecur(); }
  }
  if (e.key === 'Escape' && e.target.id === 'main-input') {
    if (composerEditId) cancelEdit();
    else if (!platform.isMobile) collapseWindow();
    else e.target.blur();
  }
  if (e.key === 'Escape' && windowUI.mode === 'quick') { e.preventDefault(); closeQuickCapture(); }
});
app.addEventListener('focusout', (e) => { if (e.target.id === 'memo-input' && memoSaveTimer) save(); });
document.addEventListener('keydown', async (e) => {
  if (e.key === 'Escape' && ['stack', 'tasks'].includes(windowUI.mode)) {
    e.preventDefault();
    if (await windowUI.setMode('mini')) app.querySelector('.mini-peek')?.focus({ preventScroll: true });
  }
});

/* ---------------- 桌面窗口缩放、悬浮收起 ---------------- */

if (!platform.isMobile) {
  document.querySelectorAll('.resize').forEach((h) => {
    h.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || windowUI.floating || windowUI.transitioning) return;
      e.preventDefault();
      bridge.startResizeDragging(h.dataset.dir);
    });
  });
  document.addEventListener('pointerdown', (event) => {
    if (windowUI.mode === 'quick' && !event.target.closest('.quick-capture, .mini-bar, .category-suggestions')) {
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
  const changed = nextCompact !== compact;
  compact = nextCompact;
  document.documentElement.classList.toggle('compact', nextCompact);
  if (changed && redraw) render();
  if (redraw) chromeUI.retryNativeSurfaceOnResize();
}
window.addEventListener('resize', () => updateCompact());

/* ---------------- 全局快捷键、Deep Link 与 Android 返回键 ---------------- */

async function triggerQuickCapture() {
  closeMenu();
  closeAllModals({ restoreFocus: false });
  if (windowUI.floating) { await openQuickCapture(); return; }
  if (compact) await expandWindow();
  focusMain = true;
  render();
  setTimeout(() => {
    const mi = document.getElementById('main-input');
    if (mi) { mi.focus({ preventScroll: true }); mi.select(); }
  }, 60);
}

function handleDeepLink(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'floatingtodo:') return false;
    const action = (url.hostname || url.pathname.replace(/^\/+/, '')).toLowerCase();
    if (action === 'quick-capture') { triggerQuickCapture(); return true; }
    if (action === 'open') {
      const day = url.searchParams.get('day');
      if (DAY_KEYS.includes(day)) { state.selectedDay = day; save(); }
      closeMenu();
      closeAllModals({ restoreFocus: false });
      render();
      return true;
    }
  } catch { /* ignore malformed URLs */ }
  return false;
}

window.__floatingTodoHandleBack = () => {
  if (classificationUI.hasAutocomplete()) { classificationUI.closeAutocomplete(); return true; }
  if (hasOpenMenu()) { closeMenu(); return true; }
  if (closeTopModal()) return true;
  if (dragSort.isDragging()) { dragSort.cancel(); return true; }
  if (composerEditId) { cancelEdit(); return true; }
  if (recurEditId) { recurEditId = null; recurDraft = ''; render(); return true; }
  if (recurringComposerOpen) { recurringComposerOpen = false; recurDraft = ''; render(); return true; }
  return false;
};

bridge.setupDeepLinks(handleDeepLink);

if (!platform.isMobile) {
  bridge.listen?.('quick-capture', () => { triggerQuickCapture(); });
  bridge.listen?.('toggle-passthrough', () => {
    state.settings.clickThrough = !state.settings.clickThrough;
    save();
    syncOpenSettingsSwitches(state.settings);
    chromeUI.applyWindowChrome();
  });
  bridge.listen?.('toggle-desktop-mode', () => {
    if (!platform.isWindows) return;
    state.settings.showOnDesktop = !state.settings.showOnDesktop;
    if (state.settings.showOnDesktop) state.settings.alwaysOnTop = false;
    save();
    syncOpenSettingsSwitches(state.settings);
    render();
  });
}

/* ---------------- 启动与生命周期清理 ---------------- */

updateCompact(false);
render();

const refreshTimer = setInterval(() => render(), 5 * 60 * 1000);
const reminderTimer = setInterval(checkReminders, 10 * 1000);
checkReminders();

syncStore.notice = (text) => classificationUI.showNotice(text);
syncStore.canSync = () =>
  !classificationUI.isComposing() &&
  !memoSaveTimer &&
  !composerEditId &&
  !recurEditId &&
  !document.querySelector('.overlay:not(.sync-overlay)');
syncStore.start();
let agent;
if (platform.isWindows && platform.isNative) {
  agent = startAgentBridge({
    invoke: bridge.invoke,
    store: syncStore,
    getVersion: () => window.__TAURI__.app.getVersion(),
    getState: () => { rollOverIfNeeded(); return state; },
    getWindow: () => ({
      mode: windowUI.mode, width: innerWidth, height: innerHeight,
      topmost: state.settings.alwaysOnTop, opacity: state.settings.opacity,
    }),
    changed: () => { render(); checkReminders(); },
    canProcess: () => !dragSort.isDragging() && !classificationUI.isComposing() && !syncStore.busy && !syncStore.lanBusy,
  });
  bridge.listen?.('agenda-inbox', agent.poll);
  bridge.listen?.('agenda-minute', checkReminders);
}

if (!platform.isMobile) updateChecker.start();

window.addEventListener('pagehide', () => { if (memoSaveTimer) save(); });
document.addEventListener('visibilitychange', () => { if (document.hidden && memoSaveTimer) save(); });

let lastStorageError = '';
window.addEventListener('todo-sync-status', () => {
  if (syncStore.storageError && syncStore.storageError !== lastStorageError) {
    classificationUI.showNotice(syncStore.error);
  }
  lastStorageError = syncStore.storageError || '';
});

window.addEventListener('beforeunload', () => {
  clearInterval(refreshTimer);
  clearInterval(reminderTimer);
  clearTimeout(memoSaveTimer);
  agent?.stop();
  updateChecker.stop();
  syncStore.stop();
  dragSort.dispose();
  mobileViewport.dispose();
  classificationUI.destroy();
  bridge.dispose();
});
