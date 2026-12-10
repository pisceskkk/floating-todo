import { canonical, digest, projectView, commitView, mergeRevisions, conflicts, exportDocument, currentEntities, importRevisionsAsEdits, newDocument } from './sync-model.js';
const CACHE_KEY = 'floating-todo/v3-preview';
export class SyncStore {
  constructor({ invoke, native = false, mobile = false, onChange = () => {}, onStatus = () => {} }) {
    this.invoke = invoke; this.native = native; this.mobile = mobile; this.onChange = onChange; this.onStatus = onStatus;
    this.queue = Promise.resolve(); this.error = ''; this.busy = false; this.timer = null; this.retryAt = 0; this.failures = 0; this.persistedGeneration = 0;
    this.lanPausedForBackground = false;
  }
  async init(defaults) {
    const saved = this.native ? await this.invoke('storage_load') : localStorage.getItem(CACHE_KEY);
    if (saved) {
      this.doc = JSON.parse(saved);
      this.persistedGeneration = this.doc.localGeneration || 0;
      if (this.doc.schemaVersion !== 3 || this.doc.protocolVersion !== 1) throw new Error('本地数据库来自不支持的版本');
      const check = newDocument(); mergeRevisions(check, this.doc.revisions);
    } else {
      this.doc = newDocument();
      this.doc.local = {
        settings: structuredClone(defaults.settings),
        selectedDay: defaults.selectedDay,
        memoExpanded: defaults.memo.expanded,
        colorCounters: structuredClone(defaults.colorCounters),
      };
      await this.persist();
    }
    this.base = structuredClone(defaults);
    this.view = projectView(this.doc, this.base);
    return structuredClone(this.view);
  }
  persist() {
    const json = JSON.stringify(this.doc);
    // A failed write does not poison later retries. flush() still reports the failure.
    this.queue = this.queue.catch(() => {}).then(async () => {
      if (this.native) {
        try {
          const generation = await this.invoke('storage_save', { json, expectedGeneration: this.persistedGeneration });
          this.persistedGeneration = generation ?? this.persistedGeneration + 1;
        } catch (error) {
          const msg = String(error || '');
          if (!msg.includes('另一个应用实例已修改数据')) throw error;
          // External CLI/MCP or widget write advanced localGeneration: merge revisions and retry once.
          const saved = await this.invoke('storage_load');
          if (!saved) throw error;
          const disk = JSON.parse(saved);
          if (disk.schemaVersion !== 3 || disk.protocolVersion !== 1) throw error;
          const diskGen = disk.localGeneration || 0;
          const merged = structuredClone(disk);
          mergeRevisions(merged, this.doc.revisions);
          const pending = new Set([...(merged.outbox || []), ...(this.doc.outbox || [])]);
          merged.outbox = [...pending];
          merged.local = structuredClone(this.doc.local);
          merged.sync = structuredClone(this.doc.sync);
          if (this.doc.lan) merged.lan = structuredClone(this.doc.lan);
          if (this.doc.receipts) merged.receipts = { ...(merged.receipts || {}), ...this.doc.receipts };
          const generation = await this.invoke('storage_save', { json: JSON.stringify(merged), expectedGeneration: diskGen });
          this.doc = merged;
          this.persistedGeneration = generation ?? diskGen + 1;
          this.refresh();
        }
      }
      else localStorage.setItem(CACHE_KEY, json);
      this.storageError = null;
    });
    this.queue.catch(error => { this.storageError = String(error); this.error = `本地保存失败：${error}`; this.onStatus(); });
    return this.queue;
  }
  commit(view) {
    commitView(this.doc, this.view, view);
    this.view = structuredClone(view);
    this.persist(); this.schedule();
  }
  refresh(notify = true) {
    this.view = projectView(this.doc, this.base);
    if (notify) this.onChange(structuredClone(this.view));
    return structuredClone(this.view);
  }
  async changed() { await this.persist(); this.refresh(); this.schedule(); }
  schedule() {
    clearTimeout(this.timer);
    if (this.doc.sync.enabled) this.timer = setTimeout(() => this.sync().catch(() => {}), 2500);
  }
  async lanDeviceName() {
    if (!this.deviceNamePromise) this.deviceNamePromise = this.invoke('lan_device_name')
      .then(name => String(name || '').trim() || 'floating todo').catch(() => 'floating todo');
    return this.deviceNamePromise;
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
      await this.invoke('lan_start', {
        name,
        irohEnabled: !!irohEnabled,
        relayUrl: cleanRelay || null,
      });
    } else await this.invoke('lan_stop');
    this.doc.lan = { enabled, name, irohEnabled: !!irohEnabled, relayUrl: cleanRelay };
    await this.persist(); this.lanError = ''; this.scheduleLan();
  }
  scheduleLan() {
    if (this.lanStopped) return;
    this.lanRequested = true;
    clearTimeout(this.lanTimer);
    if (this.doc.lan?.enabled) this.lanTimer = setTimeout(() => this.syncLan().catch(() => {}), 250);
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
      if (this.storageError) await this.persist(); else await this.queue;
      const revisions = await this.invoke('lan_pull');
      // Recheck after network awaits: edits may have started while fetching.
      if (!this.doc.lan?.enabled || (this.canSync && !this.canSync())) { this.lanRequested = true; return; }
      if (!Array.isArray(revisions) || revisions.length > 200) throw new Error('局域网版本批次无效');
      for (const r of revisions) {
        if (JSON.stringify(r).length > 128 * 1024 || r.modifiedAt > Date.now() + 300000) throw new Error('版本过大或设备时钟偏差超过五分钟');
      }
      if (revisions.length) {
        const next = structuredClone(this.doc), known = new Set(next.revisions.map(r => r.revisionId));
        const added = mergeRevisions(next, revisions);
        // LAN arrivals also relay to WebDAV; receiving them must not strand history.
        const pending = new Set(next.outbox);
        for (const r of revisions) if (!known.has(r.revisionId)) pending.add(r.revisionId);
        next.outbox = [...pending]; this.doc = next;
        const saved = this.persist();
        if (added) this.refresh();
        await saved; this.schedule(); this.scheduleLan();
      }
      this.lanError = '';
    } catch (error) { this.lanError = String(error.message || error); throw error; }
    finally {
      this.lanBusy = false; this.onStatus();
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
    if (disk.schemaVersion !== 3 || disk.protocolVersion !== 1) return false;
    const check = newDocument(); mergeRevisions(check, disk.revisions);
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
        while (this.lanBusy && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 100));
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
        await this.invoke('lan_start', { name }).catch(error => {
          this.lanError = String(error); this.onStatus();
        });
      }
      this.pollLan();
    }
    if (this.doc?.sync?.enabled) this.sync().catch(() => {});
  }
  start() {
    this.interval = setInterval(() => { if (Date.now() >= this.retryAt) this.sync().catch(() => {}); }, 60000);
    this.online = () => {
      this.reloadFromDisk().catch(() => {});
      this.sync().catch(() => {});
      if (this.doc.lan?.enabled) this.pollLan();
    };
    this.onVisibility = () => { this.handleVisibilityChange(document.hidden).catch(() => {}); };
    window.addEventListener('online', this.online);
    window.addEventListener('focus', this.online);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.onVisibility);
    this.schedule();
    if (this.native) {
      this.lanStopped = false;
      const listen = window.__TAURI__?.event?.listen;
      if (listen) listen('lan-changed', () => this.scheduleLan()).then(unlisten => {
        if (this.lanStopped) unlisten(); else this.lanUnlisten = unlisten;
      }).catch(error => { this.lanError = String(error); this.onStatus(); });
      if (listen) listen('storage-external-changed', () => this.reloadFromDisk().catch(() => {})).then(unlisten => {
        if (this.lanStopped) unlisten(); else this.externalUnlisten = unlisten;
      }).catch(() => {});
      const tick = () => {
        if (this.lanStopped) return;
        this.lanInterval = setTimeout(() => { this.pollLan(); tick(); }, 60000 + Math.random() * 15000);
      };
      tick();
      if (this.doc.lan?.enabled) this.configureLan(true).catch(error => { this.lanError = String(error); this.onStatus(); });
    }
  }
  pollLan() {
    if (this.native && this.doc.lan?.enabled) this.invoke('lan_poll').catch(() => {}).finally(() => this.scheduleLan());
  }
  stop() {
    this.lanStopped = true; this.lanUnlisten?.(); this.externalUnlisten?.(); clearTimeout(this.lanInterval); clearTimeout(this.lanTimer);
    clearInterval(this.interval); clearTimeout(this.timer);
    window.removeEventListener('online', this.online); window.removeEventListener('focus', this.online);
    if (typeof document !== 'undefined' && this.onVisibility) document.removeEventListener('visibilitychange', this.onVisibility);
  }
  status() {
    return { busy: this.busy, error: this.error, pending: this.doc.outbox.length, conflicts: conflicts(this.doc).length, lastSuccess: this.doc.sync.lastSuccess, enabled: this.doc.sync.enabled };
  }
  async configure(config, password) {
    if (this.busy) throw new Error('同步进行中，请完成后再修改连接');
    if (!this.native) throw new Error('WebDAV 连接仅在客户端应用中可用');
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(config.spaceId)) throw new Error('同步空间名称仅允许字母、数字、下划线和短横线');
    const changed = this.doc.sync.url !== config.url || this.doc.sync.username !== config.username || this.doc.sync.spaceId !== config.spaceId;
    if (password) await this.invoke('sync_set_password', { config, password });
    if (changed) { this.doc.knownObjects = {}; this.doc.outbox = this.doc.revisions.map(r => r.revisionId); delete this.doc.pendingBatch; }
    Object.assign(this.doc.sync, config); await this.persist(); this.onStatus();
    this.schedule();
  }
  async request(path, method, body = null) {
    return this.invoke('dav_request', { config: { url: this.doc.sync.url, username: this.doc.sync.username }, path, method, body, etag: null });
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
    await this.mkdir('floating-todo/'); await this.mkdir(root);
    let response = await this.request(root + 'manifest.json', 'GET');
    if (response.status === 404) {
      const manifest = { protocolVersion: 1, spaceId: this.doc.sync.spaceId, timeZone: this.doc.sync.timeZone };
      await this.immutable(root + 'manifest.json', JSON.stringify(manifest));
      response = await this.request(root + 'manifest.json', 'GET');
    }
    if (response.status !== 200) throw new Error(`无法读取同步空间（${response.status}）`);
    const manifest = JSON.parse(response.body);
    if (manifest.protocolVersion !== 1 || manifest.spaceId !== this.doc.sync.spaceId) throw new Error('同步空间协议不兼容');
    if (manifest.timeZone !== this.doc.sync.timeZone) throw new Error('同步空间时区不同，已停止同步以避免日期错位');
    await this.mkdir(root + 'changes/'); await this.mkdir(root + `changes/${this.doc.deviceId}/`);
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
        if (batch.protocolVersion !== 1 || batch.spaceId !== this.doc.sync.spaceId || batch.batchId + '.json' !== file.path.slice(dir.path.length) || batch.deviceId !== dir.path.split('/').at(-2) || !Array.isArray(batch.revisions)) throw new Error('变更批次信息不匹配');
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
        const ids = new Set(this.doc.outbox.slice(0, 100));
        const revisions = this.doc.revisions.filter(r => ids.has(r.revisionId));
        const batch = { protocolVersion: 1, spaceId: this.doc.sync.spaceId, deviceId: this.doc.deviceId, batchId: crypto.randomUUID(), revisions, checksum: await digest(revisions) };
        this.doc.pendingBatch = batch; await this.persist();
      }
      const batch = this.doc.pendingBatch;
      const path = `${root}changes/${batch.deviceId}/${batch.batchId}.json`;
      await this.immutable(path, JSON.stringify(batch));
      const sent = new Set(batch.revisions.map(r => r.revisionId));
      this.doc.outbox = this.doc.outbox.filter(id => !sent.has(id));
      this.doc.knownObjects[path] = batch.checksum; delete this.doc.pendingBatch;
      await this.persist();
    }
  }
  async sync(force = false) {
    if (this.busy || this.lanBusy || (!force && !this.doc.sync.enabled) || (this.canSync && !this.canSync())) return;
    if (!this.native) throw new Error('请在客户端应用中使用 WebDAV 同步');
    this.busy = true; this.error = ''; this.onStatus();
    const before = new Set(conflicts(this.doc).map(c => c.key));
    try {
      await this.persist();
      const root = await this.ensureSpace();
      await this.pull(root); await this.push(root); await this.pull(root);
      this.doc.sync.lastSuccess = new Date().toISOString(); this.failures = 0; this.retryAt = 0;
      await this.persist();
      const restored = conflicts(this.doc).filter(c => !before.has(c.key) && !c.winner.deleted && c.heads.some(r => r.deleted));
      if (restored.length) this.notice?.(`${restored.length} 项较新的编辑已恢复被删除的内容，可在同步冲突中查看`);
    } catch (error) {
      this.error = String(error.message || error); this.failures++;
      this.retryAt = Date.now() + Math.min(900000, 30000 * 2 ** Math.min(this.failures, 5));
      throw error;
    } finally { this.busy = false; this.onStatus(); }
  }
  backup(view) { return exportDocument(this.doc, view); }
  async prepareImport(parsed) {
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 3 || parsed.syncData?.protocolVersion !== 1 || !Array.isArray(parsed.syncData.revisions)) {
      throw new Error('仅支持导入 v3 格式备份文件');
    }
    const source = newDocument(); mergeRevisions(source, parsed.syncData.revisions);
    return source.revisions;
  }
  previewImport(revisions) {
    const source = newDocument(); mergeRevisions(source, revisions);
    const current = currentEntities(this.doc), counts = { added: 0, updated: 0, deleted: 0 };
    for (const [key, r] of currentEntities(source)) {
      const old = current.get(key);
      if (old && old.deleted === r.deleted && canonical(old.payload) === canonical(r.payload)) continue;
      if (r.deleted) counts.deleted++; else if (!old || old.deleted) counts.added++; else counts.updated++;
    }
    return counts;
  }
  async import(revisions) { importRevisionsAsEdits(this.doc, revisions); await this.changed(); }
}
