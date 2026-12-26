/* Pure task and recurring item domain operations (no DOM or native deps). */
import { SCHEMA_VERSION } from './classification.js';
import { DAY_KEYS, DEFAULT_TIME_ZONE, uid } from '../shared.js';
import { dateInZone, shiftDate } from './sync-model.js';
import { DEFAULT_THEME_ID } from './themes.js';

export const DEFAULT_OPACITY = 0.7;

export function normalizeOpacity(value, fallback = DEFAULT_OPACITY) {
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

export function createDefaultState({
  today = dateInZone(DEFAULT_TIME_ZONE),
} = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    projects: [],
    tags: [],
    colorCounters: { projects: 0, tags: 0 },
    selectedDay: 'today',
    itemsByDay: { today: [], tomorrow: [], dayAfterTomorrow: [] },
    recurringItems: [],
    settings: {
      alwaysOnTop: true,
      showOnDesktop: false,
      opacity: DEFAULT_OPACITY,
      appearance: 'system',
      customBg: null,
      memoEnabled: false,
      clickThrough: false,
      shadowEnabled: true,
      remindersEnabled: true,
      themeId: DEFAULT_THEME_ID,
    },
    memo: { text: '', expanded: false },
    lastActiveDate: today,
  };
}

export function stableSort(arr) {
  return [
    ...arr.filter((item) => !item.completed),
    ...arr.filter((item) => item.completed),
  ];
}

export function dayItems(state, day = state.selectedDay) {
  return state.itemsByDay[day] || [];
}

export function incompleteCount(state, day = state.selectedDay) {
  return dayItems(state, day).filter((item) => !item.completed).length;
}

export function addTask(
  state,
  { title, day = state.selectedDay, time = null, classification = { projectId: null, tagIds: [] }, id = uid(), now = Date.now() },
) {
  const trimmed = String(title ?? '').trim();
  if (!trimmed || !state.itemsByDay[day]) return null;
  const item = {
    id,
    title: trimmed,
    detail: '',
    time,
    completed: false,
    notified: false,
    createdAt: now,
    projectId: classification?.projectId ?? null,
    tagIds: [...(classification?.tagIds ?? [])],
  };
  state.itemsByDay[day].unshift(item);
  return item;
}

export function toggleTask(state, id, day) {
  const arr = state.itemsByDay[day];
  if (!arr) return null;
  const item = arr.find((entry) => entry.id === id);
  if (!item) return null;
  const wasOpen = !item.completed;
  item.completed = !item.completed;
  state.itemsByDay[day] = stableSort(arr);
  return { item, wasOpen };
}

export function deleteTask(state, id, day) {
  const arr = state.itemsByDay[day];
  if (!arr) return false;
  const before = arr.length;
  state.itemsByDay[day] = arr.filter((entry) => entry.id !== id);
  return state.itemsByDay[day].length !== before;
}

/**
 * @param {any} state
 * @param {string} id
 * @param {string} day
 * @param {{ title?: string, detail?: string, time?: string | null, classification?: { projectId?: string | null, tagIds?: string[] } }} [changes]
 */
export function updateTask(state, id, day, { title, detail, time, classification } = {}) {
  const arr = state.itemsByDay[day];
  if (!arr) return null;
  const item = arr.find((entry) => entry.id === id);
  if (!item) return null;
  if (title !== undefined && String(title).trim()) item.title = String(title).trim();
  if (detail !== undefined) item.detail = String(detail).trim();
  if (time !== undefined) {
    const nextTime = time ? String(time).trim() : null;
    if (nextTime !== (item.time ?? null)) {
      item.time = nextTime;
      item.notified = false;
    }
  }
  if (classification) {
    item.projectId = classification.projectId ?? null;
    item.tagIds = [...(classification.tagIds ?? [])];
  }
  return item;
}

export function moveTask(state, id, from, to, todayIso) {
  const source = state.itemsByDay[from];
  const dest = state.itemsByDay[to];
  if (!source || !dest || from === to) return null;
  const idx = source.findIndex((entry) => entry.id === id);
  if (idx < 0) return null;
  const [item] = source.splice(idx, 1);
  item.scheduledDate = shiftDate(todayIso, DAY_KEYS.indexOf(to));
  dest.unshift(item);
  return item;
}

/**
 * @param {any} state
 * @param {string} day
 * @param {(entry: any) => boolean} [predicate]
 */
export function clearCompletedTasks(state, day, predicate = () => true) {
  const arr = state.itemsByDay[day];
  if (!arr) return 0;
  const before = arr.length;
  state.itemsByDay[day] = arr.filter((entry) => !entry.completed || !predicate(entry));
  return before - state.itemsByDay[day].length;
}

export function addRecurringTask(
  state,
  { title, time = null, classification = { projectId: null, tagIds: [] }, id = uid(), now = Date.now() },
) {
  const trimmed = String(title ?? '').trim();
  if (!trimmed) return null;
  const item = {
    id,
    title: trimmed,
    detail: '',
    time,
    completed: false,
    notified: false,
    streak: 0,
    lastDone: null,
    createdAt: now,
    projectId: classification?.projectId ?? null,
    tagIds: [...(classification?.tagIds ?? [])],
  };
  state.recurringItems.unshift(item);
  return item;
}

export function toggleRecurringTask(state, id, todayIso, yesterdayIso) {
  const item = state.recurringItems.find((entry) => entry.id === id);
  if (!item) return null;
  const wasOpen = !item.completed;
  if (!item.completed) {
    item.completed = true;
    item.notified = true;
    if (item.lastDone === todayIso) {
      // Already counted for today.
    } else if (item.lastDone === yesterdayIso) {
      item.streak = (item.streak || 0) + 1;
    } else {
      item.streak = 1;
    }
    item.lastDone = todayIso;
  } else {
    item.completed = false;
    if (item.lastDone === todayIso) {
      item.streak = Math.max(0, (item.streak || 0) - 1);
      item.lastDone = item.streak > 0 ? yesterdayIso : null;
    }
  }
  state.recurringItems = stableSort(state.recurringItems);
  return { item, wasOpen };
}

export function deleteRecurringTask(state, id) {
  const before = state.recurringItems.length;
  state.recurringItems = state.recurringItems.filter((entry) => entry.id !== id);
  return state.recurringItems.length !== before;
}

export function updateRecurringTaskTitle(state, id, title, classification = null, time = undefined) {
  const trimmed = String(title ?? '').trim();
  if (!trimmed) return null;
  const item = state.recurringItems.find((entry) => entry.id === id);
  if (!item) return null;
  item.title = trimmed;
  if (time !== undefined) {
    const nextTime = time ? String(time).trim() : null;
    if (nextTime !== (item.time ?? null)) {
      item.time = nextTime;
      item.notified = false;
    }
  }
  if (classification) {
    item.projectId = classification.projectId ?? null;
    item.tagIds = [...(classification.tagIds ?? [])];
  }
  return item;
}

export function pinTaskAsRecurring(state, id, from) {
  const source = state.itemsByDay[from];
  if (!source) return null;
  const idx = source.findIndex((entry) => entry.id === id);
  if (idx < 0) return null;
  const [item] = source.splice(idx, 1);
  item.completed = false;
  item.streak = item.streak || 0;
  item.lastDone = item.lastDone || null;
  delete item.scheduledDate;
  state.recurringItems.unshift(item);
  return item;
}

export function unpinRecurringTask(state, id, todayIso) {
  const idx = state.recurringItems.findIndex((entry) => entry.id === id);
  if (idx < 0) return null;
  const [item] = state.recurringItems.splice(idx, 1);
  item.completed = false;
  item.scheduledDate = todayIso;
  delete item.streak;
  delete item.lastDone;
  state.itemsByDay.today.unshift(item);
  return item;
}

export function captureTaskDeleteSnapshot(state, id, day) {
  const arr = state.itemsByDay[day];
  if (!arr) return null;
  const index = arr.findIndex((entry) => entry.id === id);
  if (index < 0) return null;
  return {
    kind: 'task',
    day,
    entries: [{ index, item: structuredClone(arr[index]) }],
  };
}

export function captureRecurringDeleteSnapshot(state, id) {
  const index = state.recurringItems.findIndex((entry) => entry.id === id);
  if (index < 0) return null;
  return {
    kind: 'recurring',
    entries: [{ index, item: structuredClone(state.recurringItems[index]) }],
  };
}

/**
 * @param {any} state
 * @param {string} day
 * @param {(entry: any) => boolean} [predicate]
 */
export function captureClearCompletedSnapshot(state, day, predicate = () => true) {
  const arr = state.itemsByDay[day];
  if (!arr) return null;
  const entries = [];
  arr.forEach((entry, index) => {
    if (entry.completed && predicate(entry)) {
      entries.push({ index, item: structuredClone(entry) });
    }
  });
  if (!entries.length) return null;
  return {
    kind: 'clear',
    day,
    entries,
  };
}

export function restoreDeleteSnapshot(state, snapshot) {
  if (!snapshot?.entries?.length) return [];
  const targetList = snapshot.kind === 'recurring'
    ? state.recurringItems
    : state.itemsByDay[snapshot.day];
  if (!targetList) return [];

  const existingIds = new Set(targetList.map((entry) => entry.id));
  const restored = [];
  const sorted = [...snapshot.entries].sort((a, b) => a.index - b.index);
  for (const { index, item } of sorted) {
    if (existingIds.has(item.id)) continue;
    const copy = structuredClone(item);
    const pos = Math.max(0, Math.min(index, targetList.length));
    targetList.splice(pos, 0, copy);
    existingIds.add(copy.id);
    restored.push(copy);
  }
  return restored;
}
