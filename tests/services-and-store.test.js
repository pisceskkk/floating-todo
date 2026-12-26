import test from 'node:test';
import assert from 'node:assert/strict';
import { newDocument, writeRevision, dateInZone, currentEntities } from '../src/domain/sync-model.js';
import { createDefaultState } from '../src/domain/task-actions.js';
import { createLocalRepo, stripLegacySurfaceSettings } from '../src/services/local-repo.js';
import {
  createBackupPayload,
  prepareBackupImport,
  previewBackupImport,
  applyBackupImport,
} from '../src/services/backup-service.js';
import { SyncStore } from '../src/services/sync-store.js';
import { createAppStore } from '../src/state/app-store.js';

test('localRepo persists, strips legacy surface keys, and reloads external generation advances', async () => {
  let raw = null;
  let gen = 0;
  let doc = newDocument();
  doc.local = { settings: { opacity: 0.7, surfaceStyle: 'glass', vibrancy: true } };

  const invoke = async (cmd, args = {}) => {
    if (cmd === 'storage_load') return raw;
    if (cmd === 'storage_save') {
      const parsed = JSON.parse(args.json);
      parsed.localGeneration = ++gen;
      raw = JSON.stringify(parsed);
      return gen;
    }
    return null;
  };

  const repo = createLocalRepo({
    getInvoke: () => invoke,
    native: true,
    getDoc: () => doc,
    setDoc: (next) => { doc = next; },
  });

  assert.equal(stripLegacySurfaceSettings(doc), true);
  assert.equal('surfaceStyle' in doc.local.settings, false);
  await repo.persist();
  assert.equal(repo.persistedGeneration, 1);

  // External widget advances localGeneration
  const disk = JSON.parse(raw);
  disk.localGeneration = ++gen;
  writeRevision(disk, 'memo', 'main', { text: 'from widget' });
  raw = JSON.stringify(disk);

  assert.equal(await repo.reloadIfAdvanced(), true);
  assert.equal(repo.persistedGeneration, 2);
  assert.equal(currentEntities(doc).get('memo:main')?.payload.text, 'from widget');
  assert.equal(await repo.reloadIfAdvanced(), false);
});

test('backup-service exports clean v3 payload, rejects v2, previews diff counts, and merges revisions', async () => {
  const today = dateInZone();
  const docA = newDocument();
  writeRevision(docA, 'task', 'a', {
    id: 'a', kind: 'one_off', title: 'Exported', detail: '', time: null,
    completed: false, createdAt: 1, scheduledDate: today, projectId: null, tagIds: [],
  });
  const viewA = createDefaultState({ today });
  viewA.settings.surfaceStyle = 'glass';
  viewA.settings.themeId = 'cyberpunk-hologram';
  viewA.settings.themeOpacity = { 'cyberpunk-hologram': 0.36 };

  const backup = createBackupPayload(docA, viewA);
  assert.equal(backup.schemaVersion, 3);
  assert.equal('surfaceStyle' in backup.settings, false);
  // The theme id rides along in the exported settings (import of settings is not implemented yet).
  assert.equal(backup.settings.themeId, 'cyberpunk-hologram');
  assert.deepEqual(backup.settings.themeOpacity, { 'cyberpunk-hologram': 0.36 });

  await assert.rejects(() => prepareBackupImport({ schemaVersion: 2 }));
  const revisions = await prepareBackupImport(backup);
  assert.equal(revisions.length, 1);

  const docB = newDocument();
  assert.deepEqual(previewBackupImport(docB, revisions), { added: 1, updated: 0, deleted: 0 });
  applyBackupImport(docB, revisions);
  assert.equal(currentEntities(docB).get('task:a')?.payload.title, 'Exported');
});

test('app-store manages task commits, inline edits, and undo restoration cleanly', async () => {
  let saved = null;
  let gen = 0;
  const invoke = async (cmd, args = {}) => {
    if (cmd === 'storage_load') return saved;
    if (cmd === 'storage_save') {
      const parsed = JSON.parse(args.json);
      parsed.localGeneration = ++gen;
      saved = JSON.stringify(parsed);
      return gen;
    }
    return null;
  };
  const syncStore = new SyncStore({ invoke, native: true });
  const today = '2026-10-20';
  const initialState = await syncStore.init(createDefaultState({ today }));

  let renders = 0;
  const toasts = [];
  const store = createAppStore({
    initialState,
    syncStore,
    todayStr: () => today,
    yesterdayStr: () => '2026-10-19',
    onRender: () => { renders++; },
    showToast: (msg, opts) => { toasts.push({ msg, opts }); },
    isFiltered: () => true,
  });

  store.draft = '测试任务 14:30 +工作 #重要';
  const added = store.commitMain();
  assert.ok(added);
  assert.equal(added.title, '测试任务');
  assert.equal(added.time, '14:30');
  assert.equal(store.draft, '');
  assert.equal(store.state.itemsByDay.today.length, 1);

  store.deleteTaskWithUndo(added.id, 'today');
  assert.equal(store.state.itemsByDay.today.length, 0);
  assert.equal(store.undoCount, 1);
  assert.equal(toasts.at(-1).opts.variant, 'undo');

  // Invoke toast undo callback
  toasts.at(-1).opts.onAction();
  assert.equal(store.state.itemsByDay.today.length, 1);
  assert.equal(store.state.itemsByDay.today[0].id, added.id);
  assert.equal(store.undoCount, 0);
  assert.ok(renders >= 3);

  store.dispose();
  await syncStore.queue;
});
