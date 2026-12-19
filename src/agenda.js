import { parseSchedule, nextOccurrence, occursOn } from './schedule.js';
import { dayKey, dateForDay, DAY_KEYS } from './sync-model.js';
import { uid } from './shared.js';
import { parseClassification, resolveClassification } from './classification.js';

export const REPEATS = { none:'不重复', daily:'每天', weekdays:'工作日', weekly:'每周', monthly:'每月' };
export function validatePlan(plan, today) {
  const {date, time, repeat, leadMinutes} = plan;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || nextOccurrence(date,'none',date) !== date) throw new Error('请选择有效日期');
  if (date < today) throw new Error('请选择今天或以后的日期');
  if (time != null && (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) throw new Error('时间格式应为 00:00 至 23:59');
  if (typeof repeat !== 'string' || !Object.hasOwn(REPEATS, repeat)) throw new Error('重复方式无效');
  if (!Number.isInteger(leadMinutes) || leadMinutes < 0 || leadMinutes > 1440) throw new Error('提前分钟数应为 0 到 1440');
  if (leadMinutes && !time) throw new Error('提前提醒需要指定时间');
}
export function parseEntry(text, today, fallback, overrides = {}) {
  if (typeof text !== 'string' || text.length > 4096) throw new Error('请提供 4096 字以内的待办文本');
  const {title, tokens} = parseClassification(text.trim());
  const p = parseSchedule(title, today, fallback);
  for (const field of ['date','time','repeat','leadMinutes']) {
    if (overrides[field] !== undefined) p[field] = overrides[field];
  }
  validatePlan(p, today);
  if (p.repeat === 'weekdays') p.date = nextOccurrence(p.date,p.repeat,p.date);
  return {...p, tokens};
}
export function createEntry(state, p, id = uid()) {
  if (!p.title?.trim()) throw new Error('请填写任务标题');
  const t = {
    id, title:p.title.trim(), detail:'', time:p.time, scheduledDate:p.date,
    repeat:p.repeat, leadMinutes:p.leadMinutes, completed:false, notified:false,
    createdAt:Date.now(), ...resolveClassification(state,p.tokens),
  };
  if (p.repeat === 'none') {
    const day = dayKey(p.date,state.lastActiveDate);
    (state.itemsByDay[day] ??= []).unshift(t);
  } else {
    t.completedDates = []; t.streak = 0;
    state.recurringItems.unshift(t);
  }
  return t;
}
export const repeatingOn = (task,date) => occursOn(task.scheduledDate || '1970-01-01',task.repeat || 'daily',date);
export const completedOn = (task,date,today) => date === today ? task.completed : !!task.completedDates?.includes(date);
// Keep the same task ID, metadata and per-occurrence completion history when
// editing a series. Only moving across lists needs a new sort position.
export function rescheduleTask(state, id, day, recurring, plan) {
  const today = state.lastActiveDate;
  const source = recurring ? state.recurringItems : state.itemsByDay[day];
  const index = source?.findIndex((item) => item.id === id) ?? -1;
  if (index === -1) return null;
  const task = source[index];
  const willRepeat = plan.repeat !== 'none';
  const date = willRepeat ? nextOccurrence(plan.date, plan.repeat, today)
    : plan.date < today ? today : plan.date;
  if (!date) return null;
  const key = dayKey(date, today);
  const destination = willRepeat ? state.recurringItems : (state.itemsByDay[key] ??= []);
  if (recurring && !willRepeat) {
    task.completed = completedOn(task, date, today);
    delete task.completedDates;
    delete task.streak;
    delete task.lastDone;
  }
  if (!recurring && willRepeat) {
    Object.assign(task, { completed: false, completedDates: [], streak: 0, lastDone: null });
  }
  Object.assign(task, {
    scheduledDate: willRepeat ? plan.date : date, time: plan.time,
    repeat: plan.repeat, leadMinutes: plan.leadMinutes, notified: false,
  });
  if (source !== destination) {
    source.splice(index, 1);
    destination.unshift(task);
  }
  return { key, destination, moved: source !== destination };
}

export function tasksForDate(state, date) {
  const today = state.lastActiveDate;
  const day = dayKey(date,today);
  const tasks = state.itemsByDay[day] || [];
  const recurring = state.recurringItems.filter((t) => (date === today || t.repeat) && repeatingOn(t, date));
  return [...tasks.map(t=>({...t,day,recurring:false})), ...recurring.map(t=>({
    ...t,day,recurring:true,completed:completedOn(t,date,today)
  }))];
}
export function upcoming(state) {
  const today = state.lastActiveDate;
  const dates = new Set([...DAY_KEYS,...Object.keys(state.itemsByDay)].map(day=>dateForDay(day,today)));
  for (const task of state.recurringItems) {
    const next = nextOccurrence(task.scheduledDate || today, task.repeat || 'daily',today);
    if (next) dates.add(next);
  }
  const seen = new Set();
  const rows = [];
  for (const date of [...dates].sort()) {
    for (const task of tasksForDate(state, date)) {
      if (task.completed || (task.recurring && !task.repeat) || seen.has(task.id)) continue;
      seen.add(task.id);
      rows.push({...task,date});
      if (rows.length === 3) return rows;
    }
  }
  return rows;
}
export function reminderTasks(state) {
  // An advance reminder can be at most one day early. Avoid scanning every
  // future bucket on every timer tick and use the live checkbox for today.
  const today = state.lastActiveDate;
  const once = ['today', 'tomorrow'].flatMap((day) => state.itemsByDay[day].map((task) => ({
    ...task, scheduledDate: task.scheduledDate || dateForDay(day, today), repeat: 'none',
  })));
  const recurring = state.recurringItems.map((task) => {
    const completedDates = new Set(task.completedDates);
    if (task.completed) completedDates.add(today);
    else completedDates.delete(today);
    return {
      ...task, repeat: task.repeat || 'daily', scheduledDate: task.scheduledDate || today,
      completedDates: [...completedDates],
    };
  });
  return [...once, ...recurring];
}
export function summarize(task, date = task.scheduledDate) {
  return {id:task.id,title:task.title,date,time:task.time || null,
    repeat:task.repeat || (task.kind === 'daily' ? 'daily' : 'none'),
    leadMinutes:task.leadMinutes || 0,completed:!!task.completed};
}
