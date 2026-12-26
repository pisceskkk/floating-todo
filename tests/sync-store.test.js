import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncStore } from '../src/services/sync-store.js';
import { writeRevision, currentEntities, conflicts, dateInZone } from '../src/domain/sync-model.js';

const snapshot = () => ({
  selectedDay: 'today',
  projects: [],
  tags: [],
  colorCounters: { projects: 0, tags: 0 },
  itemsByDay: { today: [], tomorrow: [], dayAfterTomorrow: [] },
  recurringItems: [],
  settings: {},
  memo: { text: '', expanded: false },
  lastActiveDate: dateInZone(),
});

const task = (id) => ({
  id,
  kind: 'one_off',
  title: id,
  detail: '',
  scheduledDate: dateInZone(),
  time: null,
  completed: false,
  createdAt: 1,
  projectId: null,
  tagIds: [],
});

function server() {
  const dirs = new Set(['']);
  const files = new Map();
  return {
    dirs,
    files,
    dropNextUpload: false,
    failStorage: false,
    bridge() {
      let local = null;
      return async (name, args = {}) => {
        if (name === 'storage_load') return local;
        if (name === 'storage_save') {
          if (this.failStorage) throw new Error('disk full');
          local = args.json;
          return;
        }
        if (name === 'sync_set_password') return;
        assert.equal(name, 'dav_request');
        const { path, method, body } = args;
        if (method === 'MKCOL') {
          const exists = dirs.has(path);
          dirs.add(path);
          return { status: exists ? 405 : 201 };
        }
        if (method === 'PUT') {
          if (files.has(path)) return { status: 412 };
          files.set(path, body);
          if (this.dropNextUpload && path.includes('/changes/')) {
            this.dropNextUpload = false;
            throw new Error('connection lost after server commit');
          }
          return { status: 201 };
        }
        if (method === 'GET') return { status: files.has(path) ? 200 : 404, body: files.get(path) || '' };
        if (method === 'PROPFIND') {
          const entries = [...dirs, ...files.keys()]
            .filter((p) => p !== path && p.startsWith(path) && !p.slice(path.length).replace(/\/$/, '').includes('/'))
            .map((p) => ({ path: p, collection: dirs.has(p) }));
          return { status: dirs.has(path) ? 207 : 404, entries };
        }
        throw new Error('unexpected request');
      };
    },
  };
}

async function device(remote, options = {}) {
  const store = new SyncStore({ native: true, invoke: remote.bridge(), ...options });
  await store.init(snapshot());
  Object.assign(store.doc.sync, { url: 'https://example.test/dav/', username: 'test', spaceId: 'test' });
  return store;
}

test('two devices exchange edits through immutable WebDAV batches and converge', async () => {
  const remote = server(), a = await device(remote), b = await device(remote);
  writeRevision(a.doc, 'task', 'a', task('a'));
  writeRevision(b.doc, 'task', 'b', task('b'));
  await Promise.all([a.sync(true), b.sync(true)]);
  await a.sync(true);
  await b.sync(true);
  assert.ok(currentEntities(a.doc).has('task:b'));
  assert.ok(currentEntities(b.doc).has('task:a'));
  assert.equal(a.doc.outbox.length, 0);
  assert.equal(b.doc.outbox.length, 0);
  writeRevision(a.doc, 'task', 'a', { ...task('a'), title: 'from A' }, { now: Date.now() + 100 });
  writeRevision(b.doc, 'task', 'a', { ...task('a'), title: 'from B' }, { now: Date.now() + 200 });
  await a.sync(true);
  await b.sync(true);
  await a.sync(true);
  assert.equal(conflicts(a.doc).length, 1);
  assert.equal(conflicts(b.doc).length, 1);
  assert.equal(currentEntities(a.doc).get('task:a').payload.title, 'from B');
});

test('interrupted upload survives restart and retries the same batch without duplicates', async () => {
  const remote = server(), a = await device(remote);
  writeRevision(a.doc, 'task', 'a', task('a'));
  remote.dropNextUpload = true;
  await assert.rejects(a.sync(true));
  const batch = a.doc.pendingBatch.batchId;
  const resumed = new SyncStore({ native: true, invoke: a.invoke });
  await resumed.init(snapshot());
  assert.equal(resumed.doc.pendingBatch.batchId, batch);
  await resumed.sync(true);
  assert.equal(resumed.doc.outbox.length, 0);
  assert.equal([...remote.files.keys()].filter((p) => p.endsWith(batch + '.json')).length, 1);
});

test('local persistence failure prevents upload and recovers on explicit retry', async () => {
  const remote = server(), a = await device(remote);
  writeRevision(a.doc, 'task', 'a', task('a'));
  remote.failStorage = true;
  await assert.rejects(a.sync(true));
  assert.equal(remote.files.size, 0);
  remote.failStorage = false;
  await a.sync(true);
  assert.equal(a.doc.outbox.length, 0);
});

test('corrupted remote batch is rejected without consuming pending edits', async () => {
  const remote = server(), a = await device(remote), b = await device(remote);
  writeRevision(a.doc, 'task', 'a', task('a'));
  await a.sync(true);
  const path = [...remote.files.keys()].find((p) => p.includes('/changes/'));
  const batch = JSON.parse(remote.files.get(path));
  batch.revisions[0].payload.text = 'tampered';
  remote.files.set(path, JSON.stringify(batch));
  const count = b.doc.outbox.length;
  await assert.rejects(b.sync(true), /校验/);
  assert.equal(b.doc.outbox.length, count);
});

test('new local edits made during upload remain queued and are eventually uploaded', async () => {
  const remote = server(), a = await device(remote), bridge = a.invoke;
  let injected = false;
  writeRevision(a.doc, 'task', 'initial', task('initial'));
  a.invoke = async (name, args) => {
    if (!injected && name === 'dav_request' && args.method === 'PUT' && args.path.includes('/changes/')) {
      injected = true;
      writeRevision(a.doc, 'task', 'during', task('during'));
    }
    return bridge(name, args);
  };
  await a.sync(true);
  const b = await device(remote);
  await b.sync(true);
  assert.ok(currentEntities(b.doc).has('task:during'));
  assert.equal(a.doc.outbox.length, 0);
});

test('the first UI edit after initialization is tracked independently from the baseline', async () => {
  const remote = server(), store = new SyncStore({ native: true, invoke: remote.bridge() });
  const view = await store.init(snapshot());
  view.itemsByDay.today.push(task('first'));
  store.commit(view);
  await store.queue;
  assert.ok(currentEntities(store.doc).has('task:first'));
  const restarted = new SyncStore({ native: true, invoke: store.invoke });
  const loaded = await restarted.init(snapshot());
  assert.equal(loaded.itemsByDay.today[0].id, 'first');
});

test('LAN arrivals merge with edits made during fetch and relay through WebDAV', async () => {
  const remote = server();
  const a = await device(remote), b = await device(remote), c = await device(remote);
  writeRevision(a.doc, 'task', 'lan-task', task('lan-task'));
  b.doc.lan = { enabled: true, name: 'B' };
  let release;
  const native = b.invoke;
  b.invoke = (name, args) => name === 'lan_pull' ? new Promise((resolve) => { release = resolve; }) : native(name, args);
  const incoming = b.syncLan();
  while (!release) await new Promise((resolve) => setTimeout(resolve, 0));
  writeRevision(b.doc, 'task', 'local-task', task('local-task'));
  release(structuredClone(a.doc.revisions));
  await incoming;
  clearTimeout(b.lanTimer);
  assert.equal(currentEntities(b.doc).get('task:local-task').payload.title, 'local-task');
  assert.equal(currentEntities(b.doc).get('task:lan-task').payload.title, 'lan-task');
  assert.ok(b.doc.outbox.includes(a.doc.revisions[0].revisionId));
  await b.sync(true);
  await c.sync(true);
  assert.equal(currentEntities(c.doc).get('task:lan-task').payload.title, 'lan-task');
});

test('LAN defers incoming records while editing and rejects an invalid batch atomically', async () => {
  const remote = server();
  const a = await device(remote), b = await device(remote);
  writeRevision(a.doc, 'task', 'incoming', task('incoming'));
  b.doc.lan = { enabled: true };
  const native = b.invoke;
  let editing = false;
  b.canSync = () => !editing;
  b.invoke = async (name, args) => {
    if (name !== 'lan_pull') return native(name, args);
    editing = true;
    return a.doc.revisions;
  };
  await b.syncLan();
  assert.equal(b.doc.revisions.length, 0);
  editing = false;
  b.invoke = async (name, args) => name === 'lan_pull' ? [...a.doc.revisions, { revisionId: 'invalid' }] : native(name, args);
  await assert.rejects(b.syncLan());
  assert.equal(b.doc.revisions.length, 0);
});

test('LAN persistence failure prevents next fetch until durable retry succeeds', async () => {
  const remote = server();
  const a = await device(remote);
  a.doc.lan = { enabled: true };
  const native = a.invoke;
  let pulls = 0;
  a.invoke = (name, args) => {
    if (name === 'lan_pull') { pulls++; return []; }
    return native(name, args);
  };
  remote.failStorage = true;
  await assert.rejects(a.persist());
  await assert.rejects(a.syncLan());
  assert.equal(pulls, 0);
  remote.failStorage = false;
  await a.syncLan();
  assert.equal(pulls, 1);
});

test('LAN notification during an active pull schedules a second pass', async () => {
  const remote = server();
  const store = new SyncStore({ invoke: remote.bridge(), native: true, lanDebounceMs: 10 });
  await store.init(snapshot());
  store.doc.lan = { enabled: true, name: 'test' };
  let release;
  let pulls = 0;
  store.invoke = async (name) => {
    if (name === 'lan_pull') {
      pulls++;
      if (pulls === 1) return new Promise((resolve) => { release = resolve; });
      return [];
    }
  };
  const running = store.syncLan();
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  store.scheduleLan();
  release([]);
  await running;
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(pulls, 2);
  clearTimeout(store.lanTimer);
});

test('reloadFromDisk adopts external widget changes when localGeneration advances', async () => {
  let saved = null, generation = 0;
  const invoke = async (name, args) => {
    if (name === 'storage_load') return saved;
    if (name === 'storage_save') {
      const doc = JSON.parse(args.json);
      doc.localGeneration = ++generation;
      saved = JSON.stringify(doc);
      return generation;
    }
    return null;
  };
  let latestView = null;
  const store = new SyncStore({ invoke, native: true, onChange: (view) => { latestView = view; } });
  const initial = await store.init(snapshot());
  assert.equal(store.persistedGeneration, 1);

  const diskDoc = JSON.parse(saved);
  diskDoc.revisions.push({
    revisionId: 'widget-rev-1',
    entityType: 'task',
    entityId: 'wt-1',
    parentRevisionIds: [],
    deviceId: diskDoc.deviceId,
    modifiedAt: Date.now(),
    logicalCounter: 0,
    deleted: false,
    payload: { id: 'wt-1', kind: 'one_off', title: '小部件新增', detail: '', time: null, completed: false, createdAt: 100, scheduledDate: initial.lastActiveDate, projectId: null, tagIds: [] },
  });
  diskDoc.outbox.push('widget-rev-1');
  diskDoc.localGeneration = ++generation;
  saved = JSON.stringify(diskDoc);

  const reloaded = await store.reloadFromDisk();
  assert.equal(reloaded, true);
  assert.equal(store.persistedGeneration, 2);
  assert.equal(latestView.itemsByDay.today.length, 1);
  assert.equal(latestView.itemsByDay.today[0].title, '小部件新增');
  assert.equal(await store.reloadFromDisk(), false);
  clearTimeout(store.timer);
});

test('mobile visibilitychange pauses LAN on background and resumes with preserved irohEnabled and relayUrl', async () => {
  let saved = null, generation = 0;
  const calls = [];
  const invoke = async (name, args) => {
    calls.push({ name, args });
    if (name === 'storage_load') return saved;
    if (name === 'storage_save') {
      const doc = JSON.parse(args.json);
      doc.localGeneration = ++generation;
      saved = JSON.stringify(doc);
      return generation;
    }
    if (name === 'lan_device_name') return 'iPhone';
    if (name === 'lan_start') return { enabled: true };
    if (name === 'lan_stop') return null;
    if (name === 'lan_poll') return null;
    if (name === 'lan_pull') return [];
    return null;
  };
  const store = new SyncStore({ invoke, native: true, mobile: true });
  await store.init(snapshot());
  await store.configureLan(true, 'My iPhone', false, 'https://relay.example.com');
  calls.length = 0;

  await store.handleVisibilityChange(true);
  assert.ok(calls.some((c) => c.name === 'lan_stop'));
  assert.equal(store.lanPausedForBackground, true);

  calls.length = 0;
  await store.handleVisibilityChange(false);
  const startCall = calls.find((c) => c.name === 'lan_start');
  assert.ok(startCall);
  assert.deepEqual(startCall.args, {
    name: 'My iPhone',
    irohEnabled: false,
    relayUrl: 'https://relay.example.com',
  });
  assert.ok(calls.some((c) => c.name === 'lan_poll'));
  assert.equal(store.lanPausedForBackground, false);
  clearTimeout(store.lanTimer);
  clearTimeout(store.timer);
});

test('mobile visibilitychange flushes pending storage_save queue before calling lan_stop', async () => {
  let saved = null, generation = 0;
  let releaseSave = null;
  const order = [];
  const invoke = async (name, args) => {
    if (name === 'storage_load') return saved;
    if (name === 'storage_save') {
      if (releaseSave === 'defer') {
        await new Promise((resolve) => { releaseSave = resolve; });
      }
      const doc = JSON.parse(args.json);
      doc.localGeneration = ++generation;
      saved = JSON.stringify(doc);
      order.push('storage_save');
      return generation;
    }
    if (name === 'lan_start') return { enabled: true };
    if (name === 'lan_stop') { order.push('lan_stop'); return null; }
    if (name === 'lan_pull') return [];
    return null;
  };
  const store = new SyncStore({ invoke, native: true, mobile: true });
  const view = await store.init(snapshot());
  await store.configureLan(true, 'My iPhone', true, '');
  order.length = 0;

  // Start an in-flight storage_save, then background the app.
  releaseSave = 'defer';
  view.itemsByDay.today.push(task('bg-flush'));
  store.commit(view);
  const hiding = store.handleVisibilityChange(true);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(order, []);

  // Completing storage_save unblocks lan_stop in strict order.
  releaseSave();
  await hiding;
  assert.deepEqual(order, ['storage_save', 'lan_stop']);
  clearTimeout(store.lanTimer);
  clearTimeout(store.timer);
});

test('persist auto-recovers from external widget localGeneration conflict without losing either edit', async () => {
  let saved = null, generation = 0;
  const invoke = async (name, args) => {
    if (name === 'storage_load') return saved;
    if (name === 'storage_save') {
      if (args.expectedGeneration !== generation) {
        throw new Error('另一个应用实例已修改数据，请关闭重复实例并重新打开应用');
      }
      const doc = JSON.parse(args.json);
      doc.localGeneration = ++generation;
      saved = JSON.stringify(doc);
      return generation;
    }
    return null;
  };
  let refreshedView = null;
  const store = new SyncStore({ invoke, native: true, onChange: (view) => { refreshedView = view; } });
  const view = await store.init(snapshot());
  assert.equal(store.persistedGeneration, 1);

  // External widget writes directly to SQLite while app still holds generation 1.
  const diskDoc = JSON.parse(saved);
  diskDoc.revisions.push({
    revisionId: 'widget-toggle-rev',
    entityType: 'task',
    entityId: 'widget-task',
    parentRevisionIds: [],
    deviceId: diskDoc.deviceId,
    modifiedAt: Date.now(),
    logicalCounter: 0,
    deleted: false,
    payload: { id: 'widget-task', kind: 'one_off', title: '小部件任务', detail: '', time: null, completed: true, createdAt: 50, scheduledDate: view.lastActiveDate, projectId: null, tagIds: [] },
  });
  diskDoc.outbox.push('widget-toggle-rev');
  diskDoc.localGeneration = ++generation;
  saved = JSON.stringify(diskDoc);

  // App commits its own new task before reloadFromDisk() runs.
  view.itemsByDay.today.push(task('app-task'));
  store.commit(view);
  await store.queue;

  assert.equal(store.storageError, null);
  assert.equal(store.persistedGeneration, 3);
  assert.ok(currentEntities(store.doc).has('task:widget-task'));
  assert.ok(currentEntities(store.doc).has('task:app-task'));
  assert.ok(store.doc.outbox.includes('widget-toggle-rev'));
  assert.ok(refreshedView.itemsByDay.today.some((t) => t.id === 'widget-task'));
  assert.ok(refreshedView.itemsByDay.today.some((t) => t.id === 'app-task'));
  clearTimeout(store.timer);
});

test('push prunes orphan outbox revision IDs instead of looping infinitely', async () => {
  const remote = server();
  const a = await device(remote);
  writeRevision(a.doc, 'task', 'valid', task('valid'));
  a.doc.outbox.unshift('missing-orphan-id-1', 'missing-orphan-id-2');
  await a.sync(true);
  assert.equal(a.doc.outbox.length, 0);
  const b = await device(remote);
  await b.sync(true);
  assert.ok(currentEntities(b.doc).has('task:valid'));
});

test('handleFocus reloads from disk and polls LAN immediately while cooling down WebDAV syncs', async () => {
  const remote = server();
  let syncCalls = 0;
  let lanPolls = 0;
  let loads = 0;
  const baseInvoke = remote.bridge();
  const store = new SyncStore({
    native: true,
    focusSyncCooldownMs: 60000,
    invoke: async (name, args) => {
      if (name === 'storage_load') loads++;
      if (name === 'lan_poll') { lanPolls++; return null; }
      return baseInvoke(name, args);
    },
  });
  await store.init(snapshot());
  store.doc.sync.enabled = true;
  store.doc.lan = { enabled: true, name: 'mac' };
  store.sync = async () => { syncCalls++; };
  loads = 0;

  store.handleFocus();
  store.handleFocus();
  store.handleFocus();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(syncCalls, 1);
  assert.equal(lanPolls, 3);
  assert.equal(loads, 3);

  // Respect retryAt backoff even after cooldown passes.
  store.lastFocusSyncAt = 0;
  store.retryAt = Date.now() + 60000;
  store.handleFocus();
  assert.equal(syncCalls, 1);
  clearTimeout(store.lanTimer);
  clearTimeout(store.timer);
});

test('SyncStore.init migrates and cleans legacy persisted frosted-glass/surfaceStyle preferences', async () => {
  const remote = server();
  const bridge = remote.bridge();
  // Seed storage with a legacy v3 document that had surfaceStyle='glass' and vibrancy=true persisted.
  const first = new SyncStore({ native: true, invoke: bridge });
  await first.init(snapshot());
  const legacyDoc = structuredClone(first.doc);
  legacyDoc.local.settings = { appearance: 'light', opacity: 0.7, surfaceStyle: 'glass', vibrancy: true };
  await bridge('storage_save', { json: JSON.stringify(legacyDoc) });

  const migrated = new SyncStore({ native: true, invoke: bridge });
  const loaded = await migrated.init(snapshot());
  assert.equal('surfaceStyle' in loaded.settings, false);
  assert.equal('vibrancy' in loaded.settings, false);
  assert.equal('surfaceStyle' in migrated.doc.local.settings, false);
  assert.equal('vibrancy' in migrated.doc.local.settings, false);

  const persisted = JSON.parse(await bridge('storage_load'));
  assert.equal('surfaceStyle' in persisted.local.settings, false);
  assert.equal('vibrancy' in persisted.local.settings, false);
});

test('SyncStore.init legacy migration preserves concurrent opacity update on generation conflict', async () => {
  const remote = server();
  const seedBridge = remote.bridge();
  const seed = new SyncStore({ native: true, invoke: seedBridge });
  await seed.init(snapshot());
  const initialDoc = structuredClone(seed.doc);
  initialDoc.localGeneration = 1;
  initialDoc.local.settings = {
    appearance: 'light',
    opacity: 0.38,
    surfaceStyle: 'glass',
    vibrancy: true,
    backdropStyle: 'hud',
    glassStyle: 'frosted',
  };

  let saved = JSON.stringify(initialDoc);
  let generation = 1;
  let injectedConflict = false;
  let saveAttempts = 0;

  const invoke = async (name, args = {}) => {
    if (name === 'storage_load') return saved;
    if (name === 'storage_save') {
      saveAttempts += 1;
      if (!injectedConflict) {
        injectedConflict = true;
        // Simulate another writer advancing disk to gen=2 with a newer 91% opacity before migration saves.
        const concurrent = JSON.parse(saved);
        concurrent.local.settings = {
          appearance: 'dark',
          opacity: 0.91,
          surfaceStyle: 'glass',
          vibrancy: true,
        };
        concurrent.localGeneration = ++generation;
        saved = JSON.stringify(concurrent);
      }
      if (args.expectedGeneration !== generation) {
        throw new Error('另一个应用实例已修改数据，请关闭重复实例并重新打开应用');
      }
      const doc = JSON.parse(args.json);
      doc.localGeneration = ++generation;
      saved = JSON.stringify(doc);
      return generation;
    }
    return null;
  };

  const store = new SyncStore({ native: true, invoke });
  const loaded = await store.init(snapshot());
  assert.equal(saveAttempts, 2);
  assert.equal(store.persistedGeneration, 3);
  assert.equal(loaded.settings.opacity, 0.91);
  assert.equal(loaded.settings.appearance, 'dark');
  for (const key of ['surfaceStyle', 'vibrancy', 'backdropStyle', 'glassStyle']) {
    assert.equal(key in loaded.settings, false);
    assert.equal(key in store.doc.local.settings, false);
  }
  const persisted = JSON.parse(saved);
  assert.equal(persisted.local.settings.opacity, 0.91);
  assert.equal(persisted.local.settings.appearance, 'dark');
  for (const key of ['surfaceStyle', 'vibrancy', 'backdropStyle', 'glassStyle']) {
    assert.equal(key in persisted.local.settings, false);
  }

  // Sub-case: concurrent writer already removed legacy keys while updating opacity.
  let savedClean = JSON.stringify(initialDoc);
  let cleanGen = 1;
  let cleanInjected = false;
  let cleanSaves = 0;
  const invokeAlreadyClean = async (name, args = {}) => {
    if (name === 'storage_load') return savedClean;
    if (name === 'storage_save') {
      cleanSaves += 1;
      if (!cleanInjected) {
        cleanInjected = true;
        const concurrent = JSON.parse(savedClean);
        concurrent.local.settings = { appearance: 'dark', opacity: 0.91 };
        concurrent.localGeneration = ++cleanGen;
        savedClean = JSON.stringify(concurrent);
      }
      if (args.expectedGeneration !== cleanGen) {
        throw new Error('generation conflict');
      }
      const doc = JSON.parse(args.json);
      doc.localGeneration = ++cleanGen;
      savedClean = JSON.stringify(doc);
      return cleanGen;
    }
    return null;
  };
  const storeClean = new SyncStore({ native: true, invoke: invokeAlreadyClean });
  const loadedClean = await storeClean.init(snapshot());
  assert.equal(cleanSaves, 1);
  assert.equal(storeClean.persistedGeneration, 2);
  assert.equal(loadedClean.settings.opacity, 0.91);
  assert.equal('surfaceStyle' in loadedClean.settings, false);
});

test('SyncStore.init legacy migration handles concurrent revision conflict without TypeError and saves migration', async () => {
  const remote = server();
  const seedBridge = remote.bridge();
  const seed = new SyncStore({ native: true, invoke: seedBridge });
  const initSnap = snapshot();
  await seed.init(initSnap);
  const initialDoc = structuredClone(seed.doc);
  initialDoc.localGeneration = 1;
  initialDoc.local.settings = { appearance: 'light', opacity: 0.7, surfaceStyle: 'glass', vibrancy: true };

  let saved = JSON.stringify(initialDoc);
  let generation = 1;
  let injectedConflict = false;
  let prematureOnChange = false;

  const invoke = async (name, args = {}) => {
    if (name === 'storage_load') return saved;
    if (name === 'storage_save') {
      if (!injectedConflict) {
        injectedConflict = true;
        const concurrent = JSON.parse(saved);
        concurrent.revisions.push({
          revisionId: 'widget-migration-rev',
          entityType: 'task',
          entityId: 'widget-during-migration',
          parentRevisionIds: [],
          deviceId: concurrent.deviceId,
          modifiedAt: Date.now(),
          logicalCounter: 0,
          deleted: false,
          payload: {
            id: 'widget-during-migration',
            kind: 'one_off',
            title: '迁移并发任务',
            detail: '',
            time: null,
            completed: false,
            createdAt: 100,
            scheduledDate: initSnap.lastActiveDate,
            projectId: null,
            tagIds: [],
          },
        });
        concurrent.outbox.push('widget-migration-rev');
        concurrent.localGeneration = ++generation;
        saved = JSON.stringify(concurrent);
      }
      if (args.expectedGeneration !== generation) {
        throw new Error('另一个应用实例已修改数据，请关闭重复实例并重新打开应用');
      }
      const doc = JSON.parse(args.json);
      doc.localGeneration = ++generation;
      saved = JSON.stringify(doc);
      return generation;
    }
    return null;
  };

  const store = new SyncStore({
    native: true,
    invoke,
    onChange: () => { prematureOnChange = true; },
  });
  const loaded = await store.init(initSnap);
  assert.equal(prematureOnChange, false);
  assert.equal(store.persistedGeneration, 3);
  assert.equal(store.storageError, null);
  assert.ok(loaded.itemsByDay.today.some((t) => t.id === 'widget-during-migration'));
  assert.equal('surfaceStyle' in loaded.settings, false);
  assert.equal('vibrancy' in loaded.settings, false);

  const persisted = JSON.parse(saved);
  assert.equal('surfaceStyle' in persisted.local.settings, false);
  assert.equal('vibrancy' in persisted.local.settings, false);
  assert.ok(persisted.revisions.some((r) => r.revisionId === 'widget-migration-rev'));
  assert.ok(persisted.outbox.includes('widget-migration-rev'));
});

test('commitLocal persists doc.local preferences without running Revision DAG diff or triggering WebDAV schedule', async () => {
  const remote = server();
  const store = new SyncStore({ native: true, invoke: remote.bridge() });
  const view = await store.init(snapshot());
  store.doc.sync.enabled = true;
  const initialRevisions = store.doc.revisions.length;
  const initialOutbox = store.doc.outbox.length;

  let scheduled = false;
  const origSchedule = store.schedule.bind(store);
  store.schedule = () => { scheduled = true; origSchedule(); };

  view.settings.opacity = 0.42;
  view.settings.appearance = 'dark';
  view.settings.customBg = '20, 30, 40';
  view.settings.themeId = 'cyberpunk-hologram';
  view.settings.themeOpacity = { 'cyberpunk-hologram': 0.36 };
  view.selectedDay = 'tomorrow';
  view.memo.expanded = true;

  store.commitLocal(view);
  await store.queue;

  assert.equal(scheduled, false);
  assert.equal(store.doc.revisions.length, initialRevisions);
  assert.equal(store.doc.outbox.length, initialOutbox);
  assert.equal(store.doc.local.settings.opacity, 0.42);
  assert.equal(store.doc.local.settings.appearance, 'dark');
  assert.equal(store.doc.local.settings.customBg, '20, 30, 40');
  assert.equal(store.doc.local.settings.themeId, 'cyberpunk-hologram');
  assert.deepEqual(store.doc.local.settings.themeOpacity, { 'cyberpunk-hologram': 0.36 });
  assert.equal(store.doc.local.selectedDay, 'tomorrow');
  assert.equal(store.doc.local.memoExpanded, true);

  // Verify persisted on disk and survives fresh reload
  const reloaded = new SyncStore({ native: true, invoke: store.invoke });
  const loadedView = await reloaded.init(snapshot());
  assert.equal(loadedView.settings.opacity, 0.42);
  assert.equal(loadedView.settings.appearance, 'dark');
  assert.equal(loadedView.settings.themeId, 'cyberpunk-hologram');
  assert.deepEqual(loadedView.settings.themeOpacity, { 'cyberpunk-hologram': 0.36 });
  assert.equal(loadedView.selectedDay, 'tomorrow');
  assert.equal(loadedView.memo.expanded, true);
});
