import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../src/agent-bridge.js';
import { createDefaultState } from '../src/task-actions.js';
import { commitView, newDocument, projectView } from '../src/sync-model.js';
import { rescheduleTask, tasksForDate, reminderTasks } from '../src/agenda.js';
import { dueReminders } from '../src/schedule.js';

const today = '2026-12-19';
const id = 'd8344484-78d0-460b-a119-e8457a5b592d';
function fixture() {
  const state = createDefaultState({ today });
  const store = {
    doc: newDocument(), previous: structuredClone(state), queue: Promise.resolve(),
    commit(current) {
      commitView(this.doc, this.previous, current);
      this.previous = structuredClone(current);
    },
  };
  return { state, store };
}

test('an Agent write is acknowledged after persistence and a replay cannot create a second series', async () => {
  const { state, store } = fixture();
  let unblock;
  store.queue = new Promise((resolve) => { unblock = resolve; });
  const request = { op: 'add', id, text: '每周二下午四点评审 提前10分钟 +研发 #设计' };
  let refreshed = false;
  const pending = handleRequest(request, state, store, () => { refreshed = true; });
  await Promise.resolve();
  assert.equal(refreshed, false);
  unblock();
  const result = await pending;
  assert.equal(refreshed, true);
  assert.deepEqual(result.task, {
    id, title: '评审', date: '2026-12-22', time: '16:00', repeat: 'weekly', leadMinutes: 10, completed: false,
  });
  const view = projectView(store.doc, state, today);
  const replay = await handleRequest(request, view, store);
  assert.equal(replay.duplicate, true);
  assert.equal(view.recurringItems.length, 1);
  const list = (date) => handleRequest({ op: 'list', date }, view, store);
  assert.equal((await list('2026-12-23')).tasks.length, 0);
  assert.deepEqual((await list('2026-12-29')).tasks, [{ ...result.task, date: '2026-12-29' }]);
});

test('CLI schedule flags override parsed defaults and invalid dates do not write', async () => {
  const { state, store } = fixture();
  const request = { op: 'add', id, text: '明天 12:30 开会', date: '2027-02-29', time: '08:04' };
  await assert.rejects(handleRequest(request, state, store));
  assert.equal(store.doc.revisions.length, 0);
  const { task } = await handleRequest({ ...request, date: '2027-03-01' }, state, store);
  assert.equal(task.date, '2027-03-01');
  assert.equal(task.time, '08:04');
  assert.equal(task.title, '开会');
});

test('converting a one-off to a series and back preserves ID and metadata', async () => {
  const { state, store } = fixture();
  await handleRequest({ op: 'add', id, text: '评审 +研发 #设计' }, state, store);
  const original = state.itemsByDay.today[0];
  original.detail = '议程';
  const plan = { date: '2026-12-21', time: '09:23', repeat: 'weekly', leadMinutes: 10 };
  rescheduleTask(state, id, 'today', false, plan);
  store.commit(state);
  const view = projectView(store.doc, state, today);
  assert.equal(tasksForDate(view, today).length, 0);
  assert.equal(tasksForDate(view, '2026-12-28').length, 1);
  rescheduleTask(view, id, 'dayAfterTomorrow', true, { ...plan, repeat: 'none', date: '2027-01-06' });
  store.commit(view);
  const loaded = projectView(store.doc, state, today);
  const [one] = tasksForDate(loaded, '2027-01-06');
  assert.equal(one.id, id);
  assert.equal(one.detail, '议程');
  assert.deepEqual(one.tagIds, original.tagIds);
  assert.equal(one.projectId, original.projectId);
  assert.equal(loaded.recurringItems.length, 0);
});

test('current completion state takes precedence over a previously projected checkbox', () => {
  const { state } = fixture();
  const task = { id, title: '签到', time: '09:00', completed: true, completedDates: [] };
  state.recurringItems.push(task);
  const current = () => dueReminders(reminderTasks(state), today, '09:00');
  assert.equal(current().length, 0);
  task.completed = false;
  task.completedDates.push(today);
  assert.equal(current().length, 1);
});
