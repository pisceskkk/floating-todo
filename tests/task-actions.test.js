import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_OPACITY,
  normalizeOpacity,
  createDefaultState,
  addTask,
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
  captureTaskDeleteSnapshot,
  captureRecurringDeleteSnapshot,
  captureClearCompletedSnapshot,
  restoreDeleteSnapshot,
} from '../src/domain/task-actions.js';

test('createDefaultState initializes 70% opacity, shadowEnabled, remindersEnabled, the default theme, and omits legacy surfaceStyle', () => {
  const s = createDefaultState({ today: '2026-10-20' });
  assert.equal(s.settings.opacity, 0.7);
  assert.equal('surfaceStyle' in s.settings, false);
  assert.equal(s.settings.shadowEnabled, true);
  assert.equal(s.settings.remindersEnabled, true);
  assert.equal(s.settings.themeId, 'default');
  assert.equal('themeOpacity' in s.settings, false);
  assert.equal(s.lastActiveDate, '2026-10-20');
});

test('normalizeOpacity guards null, undefined, blank strings, booleans, and non-finite values', () => {
  assert.equal(DEFAULT_OPACITY, 0.7);
  for (const invalid of [null, undefined, '', '   ', '\t\n', false, true, [], {}, NaN, Infinity, -Infinity, 'abc']) {
    assert.equal(normalizeOpacity(invalid), 0.7);
  }
  assert.equal(normalizeOpacity(0.2), 0.2);
  assert.equal(normalizeOpacity('0.35'), 0.35);
  assert.equal(normalizeOpacity(' 0.85 '), 0.85);
  assert.equal(normalizeOpacity(0.95), 0.95);
});

test('task CRUD, move, toggle stable-sort, and filtered clearCompleted work cleanly', () => {
  const s = createDefaultState({ today: '2026-10-20' });
  const a = addTask(s, { id: 'a', title: ' 任务 A ', day: 'today', time: '09:00', classification: { projectId: 'p1', tagIds: ['t1'] } });
  const b = addTask(s, { id: 'b', title: '任务 B', day: 'today' });
  assert.equal(addTask(s, { title: '   ', day: 'today' }), null);
  assert.deepEqual(s.itemsByDay.today.map((t) => t.id), ['b', 'a']);

  const toggled = toggleTask(s, 'b', 'today');
  assert.equal(toggled.wasOpen, true);
  assert.deepEqual(s.itemsByDay.today.map((t) => t.id), ['a', 'b']);

  updateTask(s, 'a', 'today', { title: ' 任务 A2 ', detail: ' 详情 ' });
  assert.equal(a.title, '任务 A2');
  assert.equal(a.detail, '详情');

  // clearCompleted respects filter predicate
  assert.equal(clearCompletedTasks(s, 'today', (item) => item.id === 'a'), 0);
  assert.equal(clearCompletedTasks(s, 'today', () => true), 1);
  assert.deepEqual(s.itemsByDay.today.map((t) => t.id), ['a']);

  const moved = moveTask(s, 'a', 'today', 'tomorrow', '2026-10-20');
  assert.equal(moved.scheduledDate, '2026-10-21');
  assert.equal(s.itemsByDay.today.length, 0);
  assert.equal(s.itemsByDay.tomorrow[0].id, 'a');

  assert.equal(deleteTask(s, 'a', 'tomorrow'), true);
  assert.equal(deleteTask(s, 'missing', 'tomorrow'), false);
  assert.equal(b.completed, true);
});

test('recurring toggle streak tracking, title update validation, and pin/unpin transitions', () => {
  const s = createDefaultState({ today: '2026-10-20' });
  const h = addRecurringTask(s, { id: 'h', title: '喝水', time: '08:00' });
  h.streak = 3;
  h.lastDone = '2026-10-19';

  // Complete today continues streak from yesterday
  let res = toggleRecurringTask(s, 'h', '2026-10-20', '2026-10-19');
  assert.equal(res.wasOpen, true);
  assert.equal(h.streak, 4);
  assert.equal(h.lastDone, '2026-10-20');

  // Untoggle restores yesterday streak
  res = toggleRecurringTask(s, 'h', '2026-10-20', '2026-10-19');
  assert.equal(res.wasOpen, false);
  assert.equal(h.streak, 3);
  assert.equal(h.lastDone, '2026-10-19');

  // Empty title update returns null without modifying title
  assert.equal(updateRecurringTaskTitle(s, 'h', '   '), null);
  assert.equal(h.title, '喝水');
  assert.ok(updateRecurringTaskTitle(s, 'h', '多喝水'));
  assert.equal(h.title, '多喝水');

  // Unpinning converts recurring habit cleanly to today's one-off task
  const unpinned = unpinRecurringTask(s, 'h', '2026-10-20');
  assert.equal(unpinned.scheduledDate, '2026-10-20');
  assert.equal(unpinned.completed, false);
  assert.equal('streak' in unpinned, false);
  assert.equal('lastDone' in unpinned, false);
  assert.equal(s.recurringItems.length, 0);
  assert.equal(s.itemsByDay.today[0].id, 'h');

  // Pinning resets completed and removes scheduledDate
  s.itemsByDay.today[0].completed = true;
  const pinned = pinTaskAsRecurring(s, 'h', 'today');
  assert.equal(pinned.completed, false);
  assert.equal('scheduledDate' in pinned, false);
  assert.equal(s.recurringItems[0].id, 'h');
  assert.equal(deleteRecurringTask(s, 'h'), true);
});

test('reminder time can be updated or cleared and resets notified only on change', () => {
  const s = createDefaultState({ today: '2026-10-20' });
  const t = addTask(s, { id: 't1', title: '开会', day: 'today', time: '09:00' });
  t.notified = true;

  // Editing title without specifying time keeps time and notified intact.
  updateTask(s, 't1', 'today', { title: '团队开会' });
  assert.equal(t.time, '09:00');
  assert.equal(t.notified, true);

  // Updating reminder time resets notified flag.
  updateTask(s, 't1', 'today', { time: '16:30' });
  assert.equal(t.time, '16:30');
  assert.equal(t.notified, false);

  // Clearing reminder time sets time to null.
  t.notified = true;
  updateTask(s, 't1', 'today', { time: null });
  assert.equal(t.time, null);
  assert.equal(t.notified, false);

  const h = addRecurringTask(s, { id: 'h1', title: '运动', time: '07:30' });
  h.notified = true;
  updateRecurringTaskTitle(s, 'h1', '夜跑', null, '20:00');
  assert.equal(h.title, '夜跑');
  assert.equal(h.time, '20:00');
  assert.equal(h.notified, false);
});

test('undo delete snapshots restore single task, recurring habit with streak, and batch clear-completed at original positions', () => {
  const s = createDefaultState({ today: '2026-10-20' });
  addTask(s, { id: 't3', title: '第三', day: 'today' });
  addTask(s, { id: 't2', title: '第二', day: 'today', time: '14:00' });
  addTask(s, { id: 't1', title: '第一', day: 'today' });
  assert.deepEqual(s.itemsByDay.today.map((t) => t.id), ['t1', 't2', 't3']);

  // Delete middle task and restore at exact original index.
  const snapSingle = captureTaskDeleteSnapshot(s, 't2', 'today');
  deleteTask(s, 't2', 'today');
  assert.deepEqual(s.itemsByDay.today.map((t) => t.id), ['t1', 't3']);
  const restoredSingle = restoreDeleteSnapshot(s, snapSingle);
  assert.equal(restoredSingle.length, 1);
  assert.deepEqual(s.itemsByDay.today.map((t) => t.id), ['t1', 't2', 't3']);
  assert.equal(s.itemsByDay.today[1].time, '14:00');

  // Re-applying snapshot is idempotent (no duplicate).
  assert.equal(restoreDeleteSnapshot(s, snapSingle).length, 0);

  // Delete recurring habit with streak and restore intact.
  const h = addRecurringTask(s, { id: 'h1', title: '喝水' });
  h.streak = 5;
  h.lastDone = '2026-10-20';
  h.completed = true;
  const snapRecur = captureRecurringDeleteSnapshot(s, 'h1');
  deleteRecurringTask(s, 'h1');
  assert.equal(s.recurringItems.length, 0);
  restoreDeleteSnapshot(s, snapRecur);
  assert.equal(s.recurringItems.length, 1);
  assert.equal(s.recurringItems[0].streak, 5);
  assert.equal(s.recurringItems[0].completed, true);

  // Batch clear completed and restore all removed items cleanly in exact pre-clear order.
  toggleTask(s, 't1', 'today');
  toggleTask(s, 't3', 'today');
  const orderBeforeClear = s.itemsByDay.today.map((t) => t.id);
  const snapClear = captureClearCompletedSnapshot(s, 'today');
  assert.equal(clearCompletedTasks(s, 'today'), 2);
  assert.deepEqual(s.itemsByDay.today.map((t) => t.id), ['t2']);
  restoreDeleteSnapshot(s, snapClear);
  assert.deepEqual(s.itemsByDay.today.map((t) => t.id), orderBeforeClear);
});
