// Versioned domain model (v3). No network or UI dependencies.
import { DAY_KEYS, DEFAULT_TIME_ZONE } from './shared.js';

export const PROTOCOL_VERSION = 1;
export const LEGACY_SURFACE_SETTING_KEYS = ['surfaceStyle', 'vibrancy', 'backdropStyle', 'glassStyle'];
export { DAY_KEYS };
const clone = value => structuredClone(value);
export function sanitizeLocalSettings(settings) {
  if (!settings || typeof settings !== 'object') return {};
  const clean = clone(settings);
  for (const key of LEGACY_SURFACE_SETTING_KEYS) delete clean[key];
  return clean;
}
const compareText = (a, b) => a === b ? 0 : a < b ? -1 : 1;
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
export async function digest(value) {
  const bytes = new TextEncoder().encode(typeof value === 'string' ? value : canonical(value));
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('');
}
export function dateInZone(zone = DEFAULT_TIME_ZONE, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = type => parts.find(p => p.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
export function isoDate(value) {
  const [y, m, d] = String(value).split('-').map(Number);
  if (!y || !m || !d) throw new Error('日期格式不正确');
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
export function shiftDate(value, days) {
  const d = new Date(isoDate(value) + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10);
}
// Near dates keep their original UI keys. A distant date has just one ISO
// bucket and is projected into a near bucket when the calendar advances.
export function dayKey(date, today) {
  if (!validDate(date) || !validDate(today)) throw new Error('无效的待办日期');
  const offset = (Date.parse(date) - Date.parse(today)) / 86400000;
  return DAY_KEYS[Math.max(0, offset)] ?? date;
}
export function dateForDay(day, today) {
  const index = DAY_KEYS.indexOf(day);
  if (index >= 0) return shiftDate(today, index);
  if (!validDate(day)) throw new Error('无效的待办日期');
  return day;
}
export function newDocument() {
  return { schemaVersion: 3, protocolVersion: PROTOCOL_VERSION, deviceId: crypto.randomUUID(), revisions: [], outbox: [], knownObjects: {}, clock: [0, 0], local: {}, receipts: {}, sync: { enabled: false, spaceId: 'default', timeZone: DEFAULT_TIME_ZONE, url: '', username: '', lastSuccess: null } };
}
export const entityKey = r => `${r.entityType}:${r.entityId}`;
export function compareRevision(a, b) {
  return a.modifiedAt - b.modifiedAt || a.logicalCounter - b.logicalCounter || compareText(a.deviceId, b.deviceId) || compareText(a.revisionId, b.revisionId);
}
export function categoryAliases(doc) {
  const parent = new Map(), names = new Map();
  const root = key => { while (parent.has(key)) key = parent.get(key); return key; };
  for (const r of doc.revisions) if (['projects', 'tags'].includes(r.entityType)) {
    const key = entityKey(r), name = r.entityType + ':' + r.payload.name.trim().normalize('NFKC').toLowerCase();
    if (names.has(name)) {
      const a = root(key), b = root(names.get(name));
      if (a !== b) parent.set([a, b].sort()[1], [a, b].sort()[0]);
    } else names.set(name, key);
  }
  return new Map(doc.revisions.filter(r => ['projects', 'tags'].includes(r.entityType)).map(r => [entityKey(r), root(entityKey(r))]));
}
export function entityHeads(doc) {
  const aliases = categoryAliases(doc);
  const keyOf = r => aliases.get(entityKey(r)) || entityKey(r);
  const byId = new Map(doc.revisions.map(r => [r.revisionId, r]));
  const valid = new Set(), dependencies = new Map(), children = new Map(), ready = [];
  for (const r of doc.revisions) {
    let missing = 0;
    for (const id of r.parentRevisionIds) {
      missing++;
      if (byId.has(id) && keyOf(byId.get(id)) === keyOf(r)) {
        if (!children.has(id)) children.set(id, []);
        children.get(id).push(r.revisionId);
      }
    }
    dependencies.set(r.revisionId, missing);
    if (!missing) ready.push(r.revisionId);
  }
  // Topological traversal avoids recursion limits for long histories and keeps
  // cyclic/incomplete graphs pending until their dependencies are available.
  for (let i = 0; i < ready.length; i++) {
    const id = ready[i]; valid.add(id);
    for (const child of children.get(id) || []) {
      dependencies.set(child, dependencies.get(child) - 1);
      if (dependencies.get(child) === 0) ready.push(child);
    }
  }
  const parents = new Set(doc.revisions.filter(r => valid.has(r.revisionId)).flatMap(r => r.parentRevisionIds));
  const groups = new Map();
  for (const r of doc.revisions) if (valid.has(r.revisionId) && !parents.has(r.revisionId)) {
    const key = keyOf(r); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(r);
  }
  for (const list of groups.values()) list.sort(compareRevision);
  return groups;
}
export function currentEntities(doc) {
  return new Map([...entityHeads(doc)].map(([key, heads]) => [key, heads.at(-1)]));
}
const revisionState = r => canonical([r.deleted, ['projects', 'tags'].includes(r.entityType) ? { ...r.payload, id: null } : r.payload]);
export function conflicts(doc) {
  return [...entityHeads(doc)].filter(([, heads]) => heads.length > 1 && new Set(heads.map(revisionState)).size > 1)
    .map(([key, heads]) => ({ key, heads, winner: heads.at(-1) }));
}
export function writeRevision(doc, type, id, payload, { deleted = false, resolve = false, now = Date.now() } = {}) {
  const aliases = categoryAliases(doc);
  const key = aliases.get(`${type}:${id}`) || `${type}:${id}`;
  if (['projects', 'tags'].includes(type)) { id = key.slice(type.length + 1); payload = { ...payload, id }; }
  const heads = entityHeads(doc).get(key) || [];
  const winner = heads.at(-1);
  if (!resolve && winner && winner.deleted === deleted && canonical(winner.payload) === canonical(payload)) return null;
  const time = Math.max(now, doc.clock[0]);
  const counter = time === doc.clock[0] ? doc.clock[1] + 1 : 0;
  doc.clock = [time, counter];
  const r = { revisionId: crypto.randomUUID(), entityType: type, entityId: id, parentRevisionIds: (resolve ? heads : winner ? heads.filter(r => revisionState(r) === revisionState(winner)) : []).map(r => r.revisionId), deviceId: doc.deviceId, modifiedAt: time, logicalCounter: counter, deleted, payload: clone(payload) };
  validateRevision(r); doc.revisions.push(r); doc.outbox.push(r.revisionId); return r;
}
const text = v => typeof v === 'string';
const validDate = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
export function validateRevision(r) {
  if (!r || !text(r.revisionId) || !r.revisionId || !text(r.entityId) || !r.entityId || !text(r.deviceId) || !Array.isArray(r.parentRevisionIds) || !r.parentRevisionIds.every(text) || !Number.isSafeInteger(r.modifiedAt) || r.modifiedAt < 0 || r.modifiedAt > 8640000000000000 || !Number.isSafeInteger(r.logicalCounter) || r.logicalCounter < 0 || typeof r.deleted !== 'boolean') throw new Error('同步版本格式不正确');
  const p = r.payload;
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('同步内容格式不正确');
  switch (r.entityType) {
    case 'task':
      if (p.id !== r.entityId || !text(p.title) || !text(p.detail) || !['daily', 'one_off'].includes(p.kind) || typeof p.completed !== 'boolean' || !Array.isArray(p.tagIds) || !p.tagIds.every(text) || !(p.projectId === null || text(p.projectId)) || !Number.isFinite(p.createdAt) || !(p.time === null || (text(p.time) && /^([01]\d|2[0-3]):[0-5]\d$/.test(p.time))) || (p.kind === 'one_off' && !validDate(p.scheduledDate))) throw new Error('同步任务格式不正确');
      // In v3 a repeating task still owns one 'daily' identity. Legacy daily
      // tasks have no repeat field and no start date.
      if (p.repeat != null && !(p.kind === 'daily' ? ['daily', 'weekdays', 'weekly', 'monthly'] : ['none']).includes(p.repeat)) throw new Error('重复方式无效');
      if (p.kind === 'daily' && (p.scheduledDate != null || (p.repeat && p.repeat !== 'daily')) && !validDate(p.scheduledDate)) throw new Error('重复开始日期无效');
      if (p.leadMinutes != null && (!Number.isInteger(p.leadMinutes) || p.leadMinutes < 0 || p.leadMinutes > 1440 || (p.leadMinutes && !p.time))) throw new Error('提前提醒分钟数无效');
      if (p.legacyStreak && (!validDate(p.legacyStreak.date) || !Number.isSafeInteger(p.legacyStreak.count) || p.legacyStreak.count < 0)) throw new Error('历史打卡基线格式不正确');
      break;
    case 'projects': case 'tags':
      if (p.id !== r.entityId || !text(p.name) || !p.name.trim() || !/^#[0-9a-f]{6}$/i.test(p.color)) throw new Error('同步分类格式不正确'); break;
    case 'completion':
      if (!text(p.taskId) || !validDate(p.date) || typeof p.completed !== 'boolean' || r.entityId !== `${p.taskId}/${p.date}`) throw new Error('打卡记录格式不正确'); break;
    case 'order': if (!Number.isFinite(p.position)) throw new Error('排序格式不正确'); break;
    case 'memo': if (!text(p.text)) throw new Error('备忘录格式不正确'); break;
    default: throw new Error('不支持的同步实体');
  }
}
export function mergeRevisions(doc, incoming) {
  if (!Array.isArray(incoming) || incoming.length > 50000) throw new Error('同步批次过大或格式不正确');
  const known = new Map(doc.revisions.map(r => [r.revisionId, r]));
  const added = [];
  for (const r of incoming) {
    validateRevision(r);
    if (known.has(r.revisionId)) {
      if (canonical(known.get(r.revisionId)) !== canonical(r)) throw new Error('同一版本 ID 的内容发生变化');
    } else { known.set(r.revisionId, r); added.push(clone(r)); }
  }
  // Commit only after the complete batch has passed validation.
  doc.revisions.push(...added);
  for (const r of added) if (r.modifiedAt > doc.clock[0] || (r.modifiedAt === doc.clock[0] && r.logicalCounter > doc.clock[1])) doc.clock = [r.modifiedAt, r.logicalCounter];
  return added.length;
}
function taskPayload(task, kind, date) {
  const repeating = kind === 'daily';
  return {
    id: task.id, kind, title: task.title, detail: task.detail || '', time: task.time || null,
    completed: repeating ? false : !!task.completed, createdAt: task.createdAt || 0,
    scheduledDate: repeating ? task.scheduledDate ?? null : isoDate(task.scheduledDate || date),
    ...(repeating && task.repeat ? { repeat: task.repeat } : {}),
    ...(task.time && task.leadMinutes ? { leadMinutes: task.leadMinutes } : {}),
    projectId: task.projectId || null, tagIds: [...(task.tagIds || [])].sort(),
    ...(task.legacyStreak ? { legacyStreak: task.legacyStreak } : {}),
  };
}
function viewEntities(view) {
  const map = new Map();
  const put = (type, id, payload) => map.set(`${type}:${id}`, { type, id, payload });
  for (const kind of ['projects', 'tags']) for (const entry of view[kind]) put(kind, entry.id, { id: entry.id, name: entry.name, color: entry.color });
  const base = isoDate(view.lastActiveDate);
  for (const [day, tasks] of Object.entries(view.itemsByDay)) {
    const date = dateForDay(day, base);
    for (const task of tasks) put('task', task.id, taskPayload(task, 'one_off', date));
  }
  for (const task of view.recurringItems) {
    put('task', task.id, taskPayload(task, 'daily', null));
  }
  if (view.memo.text || view.memo.persisted) put('memo', 'main', { text: view.memo.text });
  return map;
}
function localFromView(view) {
  return { settings: sanitizeLocalSettings(view.settings), selectedDay: view.selectedDay, memoExpanded: view.memo.expanded, colorCounters: clone(view.colorCounters) };
}
// The completion log is independent of the series. Change only the dates
// toggled by the user; removing a series must not cancel historical check-ins.
function commitCompletions(doc, before, after) {
  const previous = new Map(before.recurringItems.map(task => [task.id, task]));
  const previousDay = isoDate(before.lastActiveDate);
  const today = isoDate(after.lastActiveDate);
  for (const task of after.recurringItems) {
    const old = previous.get(task.id);
    const was = new Set(old?.completedDates);
    // Existing actions and legacy views use completed for today.
    if (old?.completed) was.add(previousDay);
    else was.delete(previousDay);
    const done = new Set(task.completedDates ?? was);
    if (task.completed) done.add(today);
    else done.delete(today);
    for (const date of new Set([...was, ...done])) {
      const completed = done.has(date);
      if (completed === was.has(date)) continue;
      writeRevision(doc, 'completion', `${task.id}/${date}`, { taskId: task.id, date, completed });
    }
  }
}
export function commitView(doc, before, after) {
  const previous = viewEntities(before), next = viewEntities(after);
  for (const [key, value] of next) if (!previous.has(key) || canonical(previous.get(key).payload) !== canonical(value.payload)) writeRevision(doc, value.type, value.id, value.payload);
  for (const [key, value] of previous) if (!next.has(key)) writeRevision(doc, value.type, value.id, value.payload, { deleted: true });
  commitCompletions(doc, before, after);
  // New tasks sort first, without generating edits for every existing task.
  const current = currentEntities(doc);
  const positions = [...current.values()].filter(r => r.entityType === 'order' && !r.deleted).map(r => r.payload.position);
  let min = Math.min(0, ...positions);
  const newTasks = [...next].filter(([key, v]) => v.type === 'task' && !previous.has(key)).map(([, v]) => v);
  for (const value of newTasks.reverse()) writeRevision(doc, 'order', value.id, { position: --min });
  doc.local = localFromView(after);
  const date = isoDate(after.lastActiveDate);
  for (const task of [...after.itemsByDay.today, ...after.recurringItems]) {
    if (task.notified && task.time) doc.receipts[`${task.id}/${date}/${task.time}`] = true;
  }
}
export function setTaskOrder(doc, ids, movedId) {
  const current = currentEntities(doc);
  const pos = id => current.get(`order:${id}`)?.payload.position ?? 0;
  const index = ids.indexOf(movedId); if (index < 0) return;
  const left = index ? pos(ids[index - 1]) : null, right = index < ids.length - 1 ? pos(ids[index + 1]) : null;
  const value = left === null ? (right ?? 0) - 1 : right === null ? left + 1 : (left + right) / 2;
  const misordered = ids.some((id, i) => i > 0 && (id === movedId ? value : pos(id)) <= (ids[i - 1] === movedId ? value : pos(ids[i - 1])));
  if (misordered || (left !== null && value <= left) || (right !== null && value >= right)) {
    ids.forEach((id, i) => writeRevision(doc, 'order', id, { position: i }));
  } else writeRevision(doc, 'order', movedId, { position: value });
}
export function projectView(doc, base, today = dateInZone(doc.sync.timeZone)) {
  const view = clone(base), current = currentEntities(doc);
  Object.assign(view, { schemaVersion: 3, itemsByDay: { today: [], tomorrow: [], dayAfterTomorrow: [] }, recurringItems: [], projects: [], tags: [], lastActiveDate: today });
  view.settings = sanitizeLocalSettings(view.settings);
  if (doc.local.settings) view.settings = { ...view.settings, ...sanitizeLocalSettings(doc.local.settings) };
  const selected = doc.local.selectedDay || view.selectedDay;
  view.selectedDay = DAY_KEYS.includes(selected) ? selected : validDate(selected) ? dayKey(selected, today) : 'today';
  view.itemsByDay[view.selectedDay] ??= [];
  const memoEntity = current.get('memo:main');
  view.memo = { text: memoEntity?.payload.text || '', expanded: !!doc.local.memoExpanded, persisted: !!memoEntity };
  const identityAliases = categoryAliases(doc);
  const aliases = new Map([...identityAliases].map(([key, value]) => [key, value.slice(value.indexOf(':') + 1)]));
  for (const kind of ['projects', 'tags']) {
    const groups = new Map();
    for (const r of current.values()) if (r.entityType === kind) {
      const id = aliases.get(`${kind}:${r.entityId}`) || r.entityId;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(r);
    }
    for (const [id, list] of groups) { list.sort(compareRevision); const winner = list.at(-1); if (!winner.deleted) view[kind].push({ ...winner.payload, id }); }
    view[kind].sort((a, b) => compareText(a.id, b.id));
  }
  const liveProject = new Set(view.projects.map(x => x.id)), liveTags = new Set(view.tags.map(x => x.id));
  const completions = new Map(), completedByTask = new Map();
  for (const r of current.values()) {
    if (r.entityType !== 'completion' || r.deleted) continue;
    const { taskId, date, completed } = r.payload;
    completions.set(r.entityId, completed);
    if (!completed) continue;
    if (!completedByTask.has(taskId)) completedByTask.set(taskId, []);
    completedByTask.get(taskId).push(date);
  }
  for (const r of current.values()) {
    if (r.entityType !== 'task' || r.deleted) continue;
    const task = clone(r.payload), project = aliases.get(`projects:${task.projectId}`) || task.projectId;
    task.projectId = liveProject.has(project) ? project : null;
    task.tagIds = [...new Set(task.tagIds.map(id => aliases.get(`tags:${id}`) || id).filter(id => liveTags.has(id)))];
    task.notified = !!doc.receipts[`${task.id}/${today}/${task.time}`];
    if (task.kind === 'daily') {
      task.completedDates = (completedByTask.get(task.id) || []).sort();
      task.completed = completions.get(`${task.id}/${today}`) || false;
      let day = task.completed ? today : shiftDate(today, -1), streak = 0;
      while (completions.get(`${task.id}/${day}`)) { streak++; day = shiftDate(day, -1); }
      if (task.legacyStreak && !completions.has(`${task.id}/${day}`)) {
        const start = shiftDate(task.legacyStreak.date, 1 - task.legacyStreak.count);
        if (day >= start && day <= task.legacyStreak.date) {
          const cancelled = [...completions].filter(([key, done]) => !done && key.startsWith(task.id + '/') && key.slice(task.id.length + 1) >= start && key.slice(task.id.length + 1) <= day)
            .map(([key]) => key.slice(task.id.length + 1)).sort().at(-1);
          streak += Math.round((Date.parse(day) - Date.parse(cancelled || start)) / 86400000) + (cancelled ? 0 : 1);
        }
      }
      task.streak = streak; task.lastDone = streak ? (task.completed ? today : shiftDate(today, -1)) : null;
      view.recurringItems.push(task);
    } else {
      if (task.scheduledDate < today && task.completed) continue;
      const key = dayKey(task.scheduledDate, today);
      (view.itemsByDay[key] ??= []).push(task);
    }
  }
  const position = t => current.get(`order:${t.id}`)?.payload.position ?? -t.createdAt;
  for (const list of [...Object.values(view.itemsByDay), view.recurringItems]) list.sort((a, b) => Number(a.completed) - Number(b.completed) || position(a) - position(b) || b.createdAt - a.createdAt || compareText(a.id, b.id));
  view.colorCounters = { projects: Math.max(doc.local.colorCounters?.projects || 0, view.projects.length), tags: Math.max(doc.local.colorCounters?.tags || 0, view.tags.length) };
  return view;
}
export function resolveConflict(doc, key, revision, payload = revision.payload) {
  const heads = entityHeads(doc).get(key) || [];
  if (!heads.some(r => r.revisionId === revision.revisionId)) throw new Error('冲突状态已变化，请重新打开');
  return writeRevision(doc, revision.entityType, revision.entityId, payload, { deleted: revision.deleted, resolve: true });
}
export function exportDocument(doc, view) {
  const exported = clone(view);
  if (exported.settings) exported.settings = sanitizeLocalSettings(exported.settings);
  delete exported.memo?.persisted;
  return { ...exported, schemaVersion: 3, syncData: { protocolVersion: PROTOCOL_VERSION, revisions: clone(doc.revisions), timeZone: doc.sync.timeZone } };
}
export function importRevisionsAsEdits(doc, revisions) {
  const source = newDocument(); mergeRevisions(source, revisions);
  for (const r of currentEntities(source).values()) writeRevision(doc, r.entityType, r.entityId, r.payload, { deleted: r.deleted, resolve: true });
}
