import { PROTOCOL_VERSION, LEGACY_SURFACE_SETTING_KEYS, sanitizeLocalSettings, canonical, digest, projectView, commitView, mergeRevisions, conflicts, exportDocument, currentEntities, importRevisionsAsEdits, newDocument } from './sync-model.js';

const CACHE_KEY = 'floating-todo/v3-preview';
const DEFAULT_FOCUS_SYNC_COOLDOWN_MS = 30000;

export class SyncStore {
  constructor({
    invoke,
    native = false,
    mobile = false,
    onChange = () => {},
    onStatus = () => {},
    focusSyncCooldownMs = DEFAULT_FOCUS_SYNC_COOLDOWN_MS,
    lanDebounceMs = 250,
  }) {
    this.invoke = invoke;
    this.native = native;
    this.mobile = mobile;
    this.onChange = onChange;
    this.onStatus = onStatus;
    this.focusSyncCooldownMs = focusSyncCooldownMs;
    this.lanDebounceMs = lanDebounceMs;
    this.queue = Promise.resolve();
    this.error = '';
    this.busy = false;
    this.timer = null;
    this.retryAt = 0;
    this.failures = 0;
    this.persistedGeneration = 0;
    this.lanPausedForBackground = false;
    this.lastFocusSyncAt = 0;
  }

  _stripLegacySurfaceSettings(doc) {
    let removed = false;
    if (doc?.local?.settings && typeof doc.local.settings === 'object') {
      for (const key of LEGACY_SURFACE_SETTING_KEYS) {
        if (key in doc.local.settings) {
          delete doc.local.settings[key];
          removed = true;
        }
      }
    }
    return removed;
  }

  async init(defaults) {
    this.base = structuredClone(defaults);
    const saved = this.native ? await this.invoke('storage_load') : localStorage.getItem(CACHE_KEY);
    if (saved) {
      this.doc = JSON.parse(saved);
      this.persistedGeneration = this.doc.localGeneration || 0;
      if (this.doc.schemaVersion !== 3 || this.doc.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error('本地数据库来自不支持的版本');
      }
      const check = newDocument();
      mergeRevisions(check, this.doc.revisions);
      if (this._stripLegacySurfaceSettings(this.doc)) {
        await this._persistLegacySettingsMigration().catch(() => {});
      }
    } else {
      this.doc = newDocument();
      this.doc.local = {
        settings: sanitizeLocalSettings(defaults.settings),
        selectedDay: defaults.selectedDay,
        memoExpanded: defaults.memo.expanded,
        colorCounters: structuredClone(defaults.colorCounters),
      };
      await this.persist();
    }
    this.view = projectView(this.doc, this.base);
    return structuredClone(this.view);
  }

  async _saveNativeMigrationWithRecovery() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const json = JSON.stringify(this.doc);
      try {
        const generation = await this.invoke('storage_save', { json, expectedGeneration: this.persistedGeneration });
        this.persistedGeneration = generation ?? this.persistedGeneration + 1;
        return;
      } catch (error) {
        // Reload the latest validated disk state on generation conflict and reapply ONLY
        // the 4 legacy surface-key deletions so concurrent opacity or task edits are preserved.
        const saved = await this.invoke('storage_load').catch(() => null);
        if (!saved) throw error;
        let disk;
        try {
          disk = JSON.parse(saved);
        } catch {
          throw error;
        }
        const diskGen = disk?.localGeneration || 0;
        if (
          diskGen <= this.persistedGeneration ||
          disk.schemaVersion !== 3 ||
          disk.protocolVersion !== PROTOCOL_VERSION
        ) {
          throw error;
        }
        const check = newDocument();
        try {
          mergeRevisions(check, disk.revisions);
        } catch {
          throw error;
        }
        const stillHasLegacy = this._stripLegacySurfaceSettings(disk);
        this.doc = disk;
        this.persistedGeneration = diskGen;
        this.refresh(false);
        if (!stillHasLegacy) return;
      }
    }
    throw new Error('本地保存冲突过多，请稍后重试');
  }

  _persistLegacySettingsMigration() {
    const run = this.queue.catch(() => {}).then(async () => {
      if (this.native) {
        await this._saveNativeMigrationWithRecovery();
      } else {
        localStorage.setItem(CACHE_KEY, JSON.stringify(this.doc));
      }
      this.storageError = null;
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async _saveNativeWithRecovery() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const json = JSON.stringify(this.doc);
      try {
        const generation = await this.invoke('storage_save', { json, expectedGeneration: this.persistedGeneration });
        this.persistedGeneration = generation ?? this.persistedGeneration + 1;
        return;
      } catch (error) {
        // Recover automatically when an external local writer (such as a Home Screen widget)
        // advanced localGeneration in SQLite before reloadFromDisk() ran.
        const saved = await this.invoke('storage_load').catch(() => null);
        if (!saved) throw error;
        let disk;
        try {
          disk = JSON.parse(saved);
        } catch {
          throw error;
        }
        const diskGen = disk?.localGeneration || 0;
        if (
          diskGen <= this.persistedGeneration ||
          disk.schemaVersion !== 3 ||
          disk.protocolVersion !== PROTOCOL_VERSION
        ) {
          throw error;
        }
        const next = structuredClone(this.doc);
        const known = new Set(next.revisions.map((r) => r.revisionId));
        const added = mergeRevisions(next, disk.revisions);
        // Local writers can acknowledge different notifications in one
        // generation. Their receipts never leave this device.
        next.receipts = { ...disk.receipts, ...next.receipts };
        const diskOutbox = new Set(disk.outbox || []);
        const pending = new Set(next.outbox);
        for (const r of disk.revisions) {
          if (!known.has(r.revisionId) && diskOutbox.has(r.revisionId)) {
            pending.add(r.revisionId);
          }
        }
        next.outbox = [...pending];
        this.doc = next;
        this.persistedGeneration = diskGen;
        if (added > 0) this.refresh();
      }
    }
    throw new Error('本地保存冲突过多，请稍后重试');
  }

  persist() {
    // A failed write does not poison later retries; callers awaiting persist() still see the error.
    this.queue = this.queue.catch(() => {}).then(async () => {
      if (this.native) {
        await this._saveNativeWithRecovery();
      } else {
        localStorage.setItem(CACHE_KEY, JSON.stringify(this.doc));
      }
      this.storageError = null;
    });
    this.queue.catch((error) => {
      this.storageError = String(error);
      this.error = `本地保存失败：${error}`;
      this.onStatus();
    });
    return this.queue;
  }

  commit(view) {
    commitView(this.doc, this.view, view);
    this.view = structuredClone(view);
    this.persist();
    this.schedule();
  }

  refresh(notify = true) {
    this.view = projectView(this.doc, this.base);
    if (notify) this.onChange(structuredClone(this.view));
    return structuredClone(this.view);
  }

  async changed() {
    await this.persist();
    this.refresh();
    this.schedule();
  }

  schedule() {
    clearTimeout(this.timer);
    if (this.doc.sync.enabled) this.timer = setTimeout(() => this.sync().catch(() => {}), 2500);
  }

  async lanDeviceName() {
    if (!this.deviceNamePromise) {
      this.deviceNamePromise = this.invoke('lan_device_name')
        .then((name) => String(name || '').trim() || 'floating todo')
        .catch(() => 'floating todo');
    }
    return this.deviceNamePromise;
  }

  _lanStartArgs(name, irohEnabled, relayUrl) {
    const cleanRelay = String(relayUrl || '').trim();
    return {
      name,
      irohEnabled: irohEnabled !== false,
      relayUrl: cleanRelay || null,
    };
  }

  async configureLan(
    enabled,
    name = this.doc.lan?.name,
    irohEnabled = this.doc.lan?.irohEnabled ?? true,
    relayUrl = this.doc.lan?.relayUrl ?? '',
  ) {
    if (!this.native) throw new Error('局域网同步仅在客户端应用中可用');
    if (this.lanBusy) throw new Error('正在同步，请稍后修改连接');
    name = name?.trim();
    if (!name || name === '我的待办') name = await this.lanDeviceName();
    const cleanRelay = String(relayUrl || '').trim();
    if (enabled) {
      await this.persist();
      await this.invoke('lan_start', this._lanStartArgs(name, !!irohEnabled, cleanRelay));
    } else {
      await this.invoke('lan_stop');
    }
    this.doc.lan = { enabled, name, irohEnabled: !!irohEnabled, relayUrl: cleanRelay };
    await this.persist();
    this.lanError = '';
    this.scheduleLan();
  }

  scheduleLan() {
    if (this.lanStopped) return;
    this.lanRequested = true;
    clearTimeout(this.lanTimer);
    if (this.doc.lan?.enabled) this.lanTimer = setTimeout(() => this.syncLan().catch(() => {}), this.lanDebounceMs);
  }

  async syncLan() {
    if (!this.native || !this.doc.lan?.enabled) return;
    if (this.lanBusy || this.busy || (this.canSync && !this.canSync())) {
      if (this.lanRequested) {
        clearTimeout(this.lanTimer);
        this.lanTimer = setTimeout(() => this.syncLan().catch(() => {}), 1000);
      }
      return;
    }
    this.lanRequested = false;
    this.lanBusy = true;
    try {
      // Flush queued local edits; idle polling must not rewrite SQLite or rebuild the index.
      if (this.storageError) await this.persist();
      else await this.queue;
      const revisions = await this.invoke('lan_pull');
      // Recheck after network awaits: edits may have started while fetching.
      if (!this.doc.lan?.enabled || (this.canSync && !this.canSync())) {
        this.lanRequested = true;
        return;
      }
      if (!Array.isArray(revisions) || revisions.length > 200) throw new Error('局域网版本批次无效');
      for (const r of revisions) {
        if (JSON.stringify(r).length > 128 * 1024 || r.modifiedAt > Date.now() + 300000) {
          throw new Error('版本过大或设备时钟偏差超过五分钟');
        }
      }
      if (revisions.length) {
        const next = structuredClone(this.doc);
        const known = new Set(next.revisions.map((r) => r.revisionId));
        const added = mergeRevisions(next, revisions);
        // LAN arrivals also relay to WebDAV; receiving them must not strand history.
        const pending = new Set(next.outbox);
        for (const r of revisions) if (!known.has(r.revisionId)) pending.add(r.revisionId);
        next.outbox = [...pending];
        this.doc = next;
        const saved = this.persist();
        if (added) this.refresh();
        await saved;
        this.schedule();
        this.scheduleLan();
      }
      this.lanError = '';
    } catch (error) {
      this.lanError = String(error.message || error);
      throw error;
    } finally {
      this.lanBusy = false;
      this.onStatus();
      if (this.lanRequested) this.scheduleLan();
    }
  }

  async reloadFromDisk() {
    if (this.busy || this.lanBusy) return false;
    await this.queue.catch(() => {});
    const saved = this.native ? await this.invoke('storage_load') : localStorage.getItem(CACHE_KEY);
    if (!saved) return false;
    const disk = JSON.parse(saved);
    const diskGen = disk.localGeneration || 0;
    if (diskGen <= this.persistedGeneration) return false;
    if (disk.schemaVersion !== 3 || disk.protocolVersion !== PROTOCOL_VERSION) return false;
    const check = newDocument();
    mergeRevisions(check, disk.revisions);
    this.doc = disk;
    this.persistedGeneration = diskGen;
    this.refresh();
    this.schedule();
    if (this.native && this.doc.lan?.enabled) this.pollLan();
    return true;
  }

  async handleVisibilityChange(hidden) {
    if (hidden) {
      if (this.mobile && this.native && this.doc?.lan?.enabled) {
        const deadline = Date.now() + 4000;
        let flushTimer = null;
        await Promise.race([
          this.queue.catch(() => {}),
          new Promise((r) => { flushTimer = setTimeout(r, 2000); }),
        ]).finally(() => clearTimeout(flushTimer));
        while (this.lanBusy && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 100));
        }
        // If we already returned to foreground while waiting, do not stop LAN.
        if (typeof document !== 'undefined' && !document.hidden) return;
        this.lanPausedForBackground = true;
        await this.invoke('lan_stop').catch(() => {});
      }
      return;
    }
    await this.reloadFromDisk().catch(() => {});
    if (this.native && this.doc?.lan?.enabled) {
      if (this.lanPausedForBackground) {
        this.lanPausedForBackground = false;
        const name = this.doc.lan.name?.trim() || await this.lanDeviceName();
        const startArgs = this._lanStartArgs(name, this.doc.lan.irohEnabled, this.doc.lan.relayUrl);
        await this.invoke('lan_start', startArgs).catch((error) => {
          this.lanError = String(error);
          this.onStatus();
        });
      }
      this.pollLan();
    }
    if (this.doc?.sync?.enabled) this.sync().catch(() => {});
  }

  handleFocus() {
    this.reloadFromDisk().catch(() => {});
    if (this.doc.lan?.enabled) this.pollLan();
    const now = Date.now();
    if (this.doc.sync.enabled && now >= this.retryAt && now - this.lastFocusSyncAt >= this.focusSyncCooldownMs) {
      this.lastFocusSyncAt = now;
      this.sync().catch(() => {});
    }
  }

  start() {
    this.interval = setInterval(() => {
      if (Date.now() >= this.retryAt) this.sync().catch(() => {});
    }, 60000);
    this.online = () => {
      this.reloadFromDisk().catch(() => {});
      this.sync().catch(() => {});
      if (this.doc.lan?.enabled) this.pollLan();
    };
    this.onFocus = () => this.handleFocus();
    this.onStorageChanged = () => { this.reloadFromDisk().catch(() => {}); };
    this.onVisibility = () => { this.handleVisibilityChange(document.hidden).catch(() => {}); };
    window.addEventListener('online', this.online);
    window.addEventListener('focus', this.onFocus);
    window.addEventListener('floatingtodo-storage-changed', this.onStorageChanged);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility);
    this.schedule();
    if (this.native) {
      this.lanStopped = false;
      const listen = window.__TAURI__?.event?.listen;
      if (listen) {
        listen('lan-changed', () => this.scheduleLan()).then((unlisten) => {
          if (this.lanStopped) unlisten();
          else this.lanUnlisten = unlisten;
        }).catch((error) => {
          this.lanError = String(error);
          this.onStatus();
        });
      }
      const tick = () => {
        if (this.lanStopped) return;
        this.lanInterval = setTimeout(() => { this.pollLan(); tick(); }, 60000 + Math.random() * 15000);
      };
      tick();
      if (this.doc.lan?.enabled) {
        this.configureLan(true).catch((error) => {
          this.lanError = String(error);
          this.onStatus();
        });
      }
    }
  }

  pollLan() {
    if (this.native && this.doc.lan?.enabled) {
      this.invoke('lan_poll').catch(() => {}).finally(() => this.scheduleLan());
    }
  }

  stop() {
    this.lanStopped = true;
    this.lanUnlisten?.();
    clearTimeout(this.lanInterval);
    clearTimeout(this.lanTimer);
    clearInterval(this.interval);
    clearTimeout(this.timer);
    if (typeof window !== 'undefined') {
      if (this.online) window.removeEventListener('online', this.online);
      if (this.onFocus) window.removeEventListener('focus', this.onFocus);
      if (this.onStorageChanged) window.removeEventListener('floatingtodo-storage-changed', this.onStorageChanged);
    }
    if (typeof document !== 'undefined' && this.onVisibility) {
      document.removeEventListener('visibilitychange', this.onVisibility);
    }
  }

  status() {
    return {
      busy: this.busy,
      error: this.error,
      pending: this.doc.outbox.length,
      conflicts: conflicts(this.doc).length,
      lastSuccess: this.doc.sync.lastSuccess,
      enabled: this.doc.sync.enabled,
    };
  }

  async configure(config, password) {
    if (this.busy) throw new Error('同步进行中，请完成后再修改连接');
    if (!this.native) throw new Error('WebDAV 连接仅在客户端应用中可用');
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(config.spaceId)) {
      throw new Error('同步空间名称仅允许字母、数字、下划线和短横线');
    }
    const changed =
      this.doc.sync.url !== config.url ||
      this.doc.sync.username !== config.username ||
      this.doc.sync.spaceId !== config.spaceId;
    if (password) await this.invoke('sync_set_password', { config, password });
    if (changed) {
      this.doc.knownObjects = {};
      this.doc.outbox = this.doc.revisions.map((r) => r.revisionId);
      delete this.doc.pendingBatch;
    }
    Object.assign(this.doc.sync, config);
    await this.persist();
    this.onStatus();
    this.schedule();
  }

  async request(path, method, body = null) {
    return this.invoke('dav_request', {
      config: { url: this.doc.sync.url, username: this.doc.sync.username },
      path,
      method,
      body,
      etag: null,
    });
  }

  async mkdir(path) {
    const r = await this.request(path, 'MKCOL');
    if (![200, 201, 204, 405].includes(r.status)) throw new Error(`创建同步目录失败（${r.status}）`);
  }

  async immutable(path, body) {
    const put = await this.request(path, 'PUT', body);
    if (![200, 201, 204, 412].includes(put.status)) throw new Error(`上传失败（${put.status}）`);
    const read = await this.request(path, 'GET');
    if (read.status !== 200 || read.body !== body) throw new Error('远端文件校验失败，上传队列已保留');
  }

  async ensureSpace() {
    const root = `floating-todo/${this.doc.sync.spaceId}/`;
    await this.mkdir('floating-todo/');
    await this.mkdir(root);
    let response = await this.request(root + 'manifest.json', 'GET');
    if (response.status === 404) {
      const manifest = {
        protocolVersion: PROTOCOL_VERSION,
        spaceId: this.doc.sync.spaceId,
        timeZone: this.doc.sync.timeZone,
      };
      await this.immutable(root + 'manifest.json', JSON.stringify(manifest));
      response = await this.request(root + 'manifest.json', 'GET');
    }
    if (response.status !== 200) throw new Error(`无法读取同步空间（${response.status}）`);
    const manifest = JSON.parse(response.body);
    if (manifest.protocolVersion !== PROTOCOL_VERSION || manifest.spaceId !== this.doc.sync.spaceId) {
      throw new Error('同步空间协议不兼容');
    }
    if (manifest.timeZone !== this.doc.sync.timeZone) {
      throw new Error('同步空间时区不同，已停止同步以避免日期错位');
    }
    await this.mkdir(root + 'changes/');
    await this.mkdir(root + `changes/${this.doc.deviceId}/`);
    return root;
  }

  async pull(root) {
    const dirs = await this.request(root + 'changes/', 'PROPFIND');
    if (dirs.status !== 207) throw new Error(`读取同步目录失败（${dirs.status}）`);
    let changed = false;
    for (const dir of dirs.entries) {
      if (!dir.collection || !dir.path.startsWith(root + 'changes/') || !/^[a-zA-Z0-9_-]+\/$/.test(dir.path.slice((root + 'changes/').length))) continue;
      const files = await this.request(dir.path, 'PROPFIND');
      if (files.status !== 207) throw new Error(`读取设备目录失败（${files.status}）`);
      for (const file of files.entries) {
        if (file.collection || !file.path.startsWith(dir.path) || !/^[a-zA-Z0-9_-]+\.json$/.test(file.path.slice(dir.path.length)) || this.doc.knownObjects[file.path]) continue;
        const response = await this.request(file.path, 'GET');
        if (response.status !== 200) throw new Error(`下载变更失败（${response.status}）`);
        const batch = JSON.parse(response.body);
        if (
          batch.protocolVersion !== PROTOCOL_VERSION ||
          batch.spaceId !== this.doc.sync.spaceId ||
          batch.batchId + '.json' !== file.path.slice(dir.path.length) ||
          batch.deviceId !== dir.path.split('/').at(-2) ||
          !Array.isArray(batch.revisions)
        ) {
          throw new Error('变更批次信息不匹配');
        }
        if (await digest(batch.revisions) !== batch.checksum) throw new Error('变更批次校验失败');
        if (this.canSync && !this.canSync()) throw new Error('正在编辑，稍后重试同步');
        const added = mergeRevisions(this.doc, batch.revisions);
        changed = added > 0 || changed;
        this.doc.knownObjects[file.path] = batch.checksum;
        const saved = this.persist();
        if (added) this.refresh();
        await saved;
      }
    }
    return changed;
  }

  async push(root) {
    while (this.doc.outbox.length) {
      if (!this.doc.pendingBatch) {
        const byId = new Map(this.doc.revisions.map((r) => [r.revisionId, r]));
        const slice = this.doc.outbox.slice(0, 100);
        const missing = new Set(slice.filter((id) => !byId.has(id)));
        if (missing.size) {
          this.doc.outbox = this.doc.outbox.filter((id) => !missing.has(id));
          await this.persist();
          continue;
        }
        const ids = new Set(slice);
        const revisions = this.doc.revisions.filter((r) => ids.has(r.revisionId));
        const batch = {
          protocolVersion: PROTOCOL_VERSION,
          spaceId: this.doc.sync.spaceId,
          deviceId: this.doc.deviceId,
          batchId: crypto.randomUUID(),
          revisions,
          checksum: await digest(revisions),
        };
        this.doc.pendingBatch = batch;
        await this.persist();
      }
      const batch = this.doc.pendingBatch;
      const path = `${root}changes/${batch.deviceId}/${batch.batchId}.json`;
      await this.immutable(path, JSON.stringify(batch));
      const sent = new Set(batch.revisions.map((r) => r.revisionId));
      this.doc.outbox = this.doc.outbox.filter((id) => !sent.has(id));
      this.doc.knownObjects[path] = batch.checksum;
      delete this.doc.pendingBatch;
      await this.persist();
    }
  }

  async sync(force = false) {
    if (this.busy || this.lanBusy || (!force && !this.doc.sync.enabled) || (this.canSync && !this.canSync())) return;
    if (!this.native) throw new Error('请在客户端应用中使用 WebDAV 同步');
    this.busy = true;
    this.error = '';
    this.onStatus();
    const before = new Set(conflicts(this.doc).map((c) => c.key));
    try {
      await this.persist();
      const root = await this.ensureSpace();
      await this.pull(root);
      await this.push(root);
      await this.pull(root);
      this.doc.sync.lastSuccess = new Date().toISOString();
      this.failures = 0;
      this.retryAt = 0;
      await this.persist();
      const restored = conflicts(this.doc).filter((c) => !before.has(c.key) && !c.winner.deleted && c.heads.some((r) => r.deleted));
      if (restored.length) {
        this.notice?.(`${restored.length} 项较新的编辑已恢复被删除的内容，可在同步冲突中查看`);
      }
    } catch (error) {
      this.error = String(error.message || error);
      this.failures++;
      this.retryAt = Date.now() + Math.min(900000, 30000 * 2 ** Math.min(this.failures, 5));
      throw error;
    } finally {
      this.busy = false;
      this.onStatus();
    }
  }

  backup(view) {
    return exportDocument(this.doc, view);
  }

  async prepareImport(parsed) {
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 3 || parsed.syncData?.protocolVersion !== PROTOCOL_VERSION || !Array.isArray(parsed.syncData.revisions)) {
      throw new Error('仅支持导入 v3 格式备份文件');
    }
    const source = newDocument();
    mergeRevisions(source, parsed.syncData.revisions);
    return source.revisions;
  }

  previewImport(revisions) {
    const source = newDocument();
    mergeRevisions(source, revisions);
    const current = currentEntities(this.doc);
    const counts = { added: 0, updated: 0, deleted: 0 };
    for (const [key, r] of currentEntities(source)) {
      const old = current.get(key);
      if (old && old.deleted === r.deleted && canonical(old.payload) === canonical(r.payload)) continue;
      if (r.deleted) counts.deleted++;
      else if (!old || old.deleted) counts.added++;
      else counts.updated++;
    }
    return counts;
  }

  async import(revisions) {
    importRevisionsAsEdits(this.doc, revisions);
    await this.changed();
  }
}
