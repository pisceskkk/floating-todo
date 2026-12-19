import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultState } from '../src/task-actions.js';
import { categoryCount, removeCategory } from '../src/classification.js';
import { dueReminders } from '../src/schedule.js';
import { SyncStore } from '../src/sync-store.js';
import {
  commitView, currentEntities, dateForDay, dayKey, exportDocument, importRevisionsAsEdits,
  mergeRevisions, newDocument, projectView, shiftDate, writeRevision,
} from '../src/sync-model.js';

const today = '2028-02-25';
const future = '2028-02-29';
const blank = () => createDefaultState({ today });
const task = (id, extra = {}) => ({
  id, title: id, detail: '', time: '00:07', completed: false, createdAt: 10,
  projectId: null, tagIds: [], ...extra,
});
const project = (doc, date = today) => projectView(doc, blank(), date);

test('ISO dates become relative without copying, deleting or moving the stored task', () => {
  const doc = newDocument(), view = blank();
  view.selectedDay = future;
  view.itemsByDay[future] = [task('leap', { leadMinutes: 10 })];
  commitView(doc, blank(), view);
  const count = doc.revisions.length;
  for (const [i, expected] of [future, future, 'dayAfterTomorrow', 'tomorrow', 'today', 'today'].entries()) {
    const base = shiftDate(today, i);
    const state = project(doc, base);
    assert.equal(dayKey(future, base), expected);
    assert.equal(dateForDay(expected, base), base > future ? base : future);
    assert.equal(state.selectedDay, expected);
    assert.equal(Object.values(state.itemsByDay).flat().length, 1);
    const [entry] = state.itemsByDay[expected];
    assert.equal(entry.scheduledDate, future);
    assert.equal(entry.leadMinutes, 10);
  }
  assert.equal(doc.revisions.length, count);
  assert.throws(() => dayKey('2027-02-29', today));
  assert.throws(() => dateForDay('__proto__', today));
  doc.local.selectedDay = '2029-05-01';
  assert.deepEqual(project(doc).itemsByDay['2029-05-01'], []);
  doc.local.selectedDay = 'constructor';
  assert.equal(project(doc).selectedDay, 'today');
});

test('editing and removing categories includes distant tasks after a reload', () => {
  const doc = newDocument(), initial = blank();
  initial.projects.push({ id: 'p', name: '项目', color: '#123456' });
  initial.itemsByDay[future] = [task('far', { projectId: 'p' })];
  commitView(doc, blank(), initial);
  const before = project(doc), view = structuredClone(before);
  assert.equal(categoryCount(view, 'projects', 'p'), 1);
  removeCategory(view, 'projects', 'p', true);
  commitView(doc, before, view);
  assert.equal(currentEntities(doc).get('task:far').deleted, true);
});

test('recurrence and advance time survive backup and merge; check-ins remain separate per date', () => {
  const doc = newDocument(), view = blank();
  for (const repeat of ['daily', 'weekdays', 'weekly', 'monthly']) {
    view.recurringItems.push(task(repeat, { scheduledDate: future, repeat, leadMinutes: 10 }));
  }
  commitView(doc, blank(), view);
  const before = project(doc), edited = structuredClone(before);
  const monthly = edited.recurringItems.find(t => t.id === 'monthly');
  monthly.completedDates = [future, '2028-03-29'];
  commitView(doc, before, edited);
  const changed = structuredClone(edited);
  changed.recurringItems.find(t => t.id === 'monthly').completedDates = ['2028-03-29'];
  commitView(doc, edited, changed);
  const peer = newDocument();
  mergeRevisions(peer, doc.revisions.slice().reverse());
  const restored = newDocument();
  importRevisionsAsEdits(restored, exportDocument(peer, project(peer)).syncData.revisions);
  for (const d of [doc, peer, restored]) {
    assert.equal(currentEntities(d).get('completion:monthly/' + future).payload.completed, false);
    assert.equal('completedDates' in currentEntities(d).get('task:monthly').payload, false);
    for (const t of project(d, '2028-03-29').recurringItems) {
      assert.equal(t.repeat, t.id);
      assert.equal(t.scheduledDate, future);
      assert.equal(t.leadMinutes, 10);
      assert.equal(t.completed, t.id === 'monthly');
      assert.deepEqual(t.completedDates, t.id === 'monthly' ? ['2028-03-29'] : []);
    }
  }
});

test('legacy daily payloads and historical completions remain unchanged after unrelated edits', () => {
  const doc = newDocument();
  writeRevision(doc, 'task', 'old', task('old', { kind: 'daily', scheduledDate: null }));
  const previous = shiftDate(today, -1);
  writeRevision(doc, 'completion', 'old/' + previous, { taskId: 'old', date: previous, completed: true });
  const before = project(doc), next = structuredClone(before);
  next.selectedDay = future;
  commitView(doc, before, next);
  assert.equal(doc.revisions.length, 2);
  assert.deepEqual(project(doc).recurringItems[0].completedDates, [previous]);
  next.recurringItems[0].completed = true;
  commitView(doc, before, next);
  assert.equal(project(doc).recurringItems[0].streak, 2);
});

test('invalid schedules cannot partially merge into a device', () => {
  const source = newDocument();
  const order = writeRevision(source, 'order', 'x', { position: 1 });
  const valid = writeRevision(source, 'task', 'x', task('x', { kind: 'daily', repeat: 'weekly', scheduledDate: today }));
  for (const bad of [
    { repeat: 'invalid' }, { repeat: 'none' }, { kind: 'one_off' },
    { scheduledDate: '2028-02-30' }, { scheduledDate: null },
    { leadMinutes: -1 }, { leadMinutes: 1.5 }, { leadMinutes: 1441 }, { time: null, leadMinutes: 10 },
  ]) {
    const doc = newDocument();
    assert.throws(() => mergeRevisions(doc, [order, { ...valid, payload: { ...valid.payload, ...bad } }]));
    assert.equal(doc.revisions.length, 0);
  }
});

test('local generation recovery preserves both advance and due receipts without syncing them', async () => {
  let disk = newDocument();
  const invoke = async (name, args) => {
    if (name === 'storage_load') return JSON.stringify(disk);
    assert.equal(name, 'storage_save');
    const generation = disk.localGeneration ?? 0;
    if (args.expectedGeneration !== generation) throw new Error('concurrent writer');
    disk = { ...JSON.parse(args.json), localGeneration: generation + 1 };
    return disk.localGeneration;
  };
  const store = new SyncStore({ native: true, invoke });
  await store.init(blank());
  const items = [task('midnight', { scheduledDate: future, leadMinutes: 10 })];
  const [early] = dueReminders(items, shiftDate(future, -1), '23:57', {});
  const [due] = dueReminders(items, future, '00:07', { [early.key]: true });
  assert.notEqual(early.key, due.key);
  disk.receipts[early.key] = true;
  disk.localGeneration = 1;
  store.doc.receipts[due.key] = true;
  await store.persist();
  const restarted = new SyncStore({ native: true, invoke });
  await restarted.init(blank());
  assert.deepEqual(restarted.doc.receipts, { [early.key]: true, [due.key]: true });
  assert.deepEqual(dueReminders(items, future, '00:07', restarted.doc.receipts), []);
  assert.deepEqual(restarted.doc.outbox, []);
  assert.equal('receipts' in restarted.backup(restarted.view).syncData, false);
});
