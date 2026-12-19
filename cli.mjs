#!/usr/bin/env node
// Local companion for the Windows desktop app. Never opens the SQLite file.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const moduleDir = dirname(fileURLToPath(import.meta.url));
const HELP = [
  '悬浮待办本地命令行（Windows，Node.js 20 或以上）',
  '  node cli.mjs add "下周一下午3点27分开会 提前10分钟" [--id UUID]',
  '  node cli.mjs add "开会" [--date YYYY-MM-DD] [--time HH:mm] [--repeat none|daily|weekdays|weekly|monthly] [--lead 0..1440] [--id UUID]',
  '  node cli.mjs list [--date YYYY-MM-DD]',
  '  node cli.mjs status',
  '  node cli.mjs result UUID',
  '  node cli.mjs --help',
  '命令通过当前 Windows 用户的本地队列执行。add、list、status 会按需启动同目录的 floating-todo.exe。',
  '退出码 0 表示成功，1 表示错误，2 表示结果待确认。请用 result 查询原 ID，不要另建请求。',
  '同一 UUID 仅用于同一请求重试。已完成的回执保留约 7 天，包含待办内容。',
].join('\n');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REQUEST_LIMIT = 16 * 1024;
const RESPONSE_LIMIT = 2 * 1024 * 1024;
const RETENTION = 7 * 24 * 60 * 60 * 1000;
const hash = data => createHash('sha256').update(data).digest('hex');

function asId(id) {
  if (typeof id !== 'string' || !UUID.test(id.toLowerCase())) throw new Error('请求 ID 必须为 UUID');
  return id.toLowerCase();
}
function checkDate(value) {
  const date = new Date(value + 'T00:00:00Z');
  if (!/^\d{4}-\d\d-\d\d$/.test(value) || value.startsWith('0000') ||
      !Number.isFinite(date.getTime()) || !date.toISOString().startsWith(value)) {
    throw new Error('日期无效，请使用 YYYY-MM-DD');
  }
}
export function parseArgs(argv) {
  const [op, ...args] = argv;
  if (op === 'result' && args.length === 1) return { op, id: asId(args[0]) };
  if (!['add', 'list', 'status'].includes(op)) throw new Error('命令无效，请使用 --help 查看用法');
  const flags = new Map();
  const words = [];
  const allowed = op === 'add' ? ['date', 'time', 'repeat', 'lead', 'id'] : op === 'list' ? ['date', 'id'] : ['id'];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { words.push(...args.slice(i + 1)); break; }
    if (!arg.startsWith('--')) { words.push(arg); continue; }
    const name = arg.slice(2);
    if (!allowed.includes(name) || flags.has(name) || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new Error('选项无效、重复或缺少参数：' + arg);
    }
    flags.set(name, args[++i]);
  }
  const request = { id: asId(flags.get('id') ?? randomUUID()), op };
  if (op === 'add') {
    const text = words.join(' ').trim();
    if (!text || text.length > 4000 || text.includes('\0')) throw new Error('待办内容应为 1 至 4000 个字符');
    request.text = text;
  } else if (words.length) throw new Error('该命令不接受额外文本');
  // Stable field order makes the request fingerprint independent of flag order.
  if (flags.has('date')) {
    checkDate(flags.get('date'));
    request.date = flags.get('date');
  }
  if (flags.has('time')) {
    const time = flags.get('time');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('时间无效，请使用 00:00 至 23:59');
    request.time = time;
  }
  if (flags.has('repeat')) {
    const repeat = flags.get('repeat');
    if (!['none', 'daily', 'weekdays', 'weekly', 'monthly'].includes(repeat)) throw new Error('重复规则无效');
    request.repeat = repeat;
  }
  if (flags.has('lead')) {
    const lead = flags.get('lead');
    if (!/^\d+$/.test(lead) || Number(lead) > 1440) throw new Error('提前时间应为 0 至 1440 整数分钟');
    request.leadMinutes = Number(lead);
  }
  return request;
}

async function existing(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
async function queue(appData) {
  if (!appData || !isAbsolute(appData)) throw new Error('无法定位 Windows APPDATA 目录');
  let root = appData;
  async function ensure(path) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('队列目录不能是链接');
    return path;
  }
  root = await ensure(join(root, 'com.gaopengfei.floating-todo'));
  root = await ensure(join(root, 'agent'));
  return { root, requests: await ensure(join(root, 'requests')), responses: await ensure(join(root, 'responses')) };
}
async function read(path, limit) {
  const info = await existing(path);
  if (!info) return null;
  if (!info.isFile() || info.isSymbolicLink() || info.size > limit) throw new Error('队列文件类型或大小无效');
  let file;
  try {
    file = await open(path, 'r');
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== info.size) throw new Error('队列文件读取不完整');
    return buffer.toString('utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally { await file?.close(); }
}
async function response(path, id, fingerprint) {
  const data = await read(path, RESPONSE_LIMIT);
  if (data === null) return null;
  const result = JSON.parse(data);
  if (result?.id !== id || typeof result.ok !== 'boolean') throw new Error('响应 ID 或格式无效');
  if (fingerprint && result._requestSha256 !== fingerprint) {
    throw new Error('此 UUID 已用于不同请求，请用 result 查询原结果');
  }
  delete result._requestSha256;
  return result;
}

// Leave pending requests, unrelated files, and unrecognized records untouched.
async function expireReceipts(paths, currentId) {
  const cutoff = Date.now() - RETENTION;
  for (const entry of await readdir(paths.responses, { withFileTypes: true })) {
    const name = entry.name;
    const id = name.slice(0, -5);
    if (!entry.isFile() || !name.endsWith('.json') || !UUID.test(id) || id === currentId) continue;
    const path = join(paths.responses, name);
    try {
      const info = await existing(path);
      if (!info || info.mtimeMs > cutoff || await existing(join(paths.requests, name))) continue;
      const result = await response(path, id);
      if (result) await unlink(path);
    } catch { /* Never remove unreadable records or obstruct the current command. */ }
  }
}

async function publish(requestPath, data) {
  const tmp = requestPath + '.' + randomUUID() + '.tmp';
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try { await handle.writeFile(data, 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    // A same-directory hard link has atomic create-if-absent semantics on NTFS.
    try { await link(tmp, requestPath); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const earlier = await read(requestPath, REQUEST_LIMIT);
      if (earlier !== null && earlier !== data) throw new Error('此 UUID 已有不同的待处理请求');
    }
  } finally { await unlink(tmp).catch(() => {}); }
}

async function appRunning() {
  const tasklist = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe');
  const { stdout } = await promisify(execFile)(tasklist, ['/FI', 'IMAGENAME eq floating-todo.exe', '/FO', 'CSV', '/NH'],
    { timeout: 5000, windowsHide: true, shell: false });
  return /^"floating-todo\.exe",/im.test(stdout);
}
async function ensureRunning(root) {
  if (process.platform !== 'win32') throw new Error('该启动器仅适用于 Windows');
  if (await appRunning()) return;
  // Multiple CLI calls can arrive before the first desktop process starts.
  const lock = join(root, 'launch.lock');
  const meta = await existing(lock);
  if (meta?.isFile() && Date.now() - meta.mtimeMs > 60_000) await unlink(lock).catch(() => {});
  let handle;
  try { handle = await open(lock, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') return; throw error; }
  try {
    if (await appRunning()) return;
    const exe = join(moduleDir, 'floating-todo.exe');
    if (!(await existing(exe))?.isFile()) throw new Error('同目录下缺少 floating-todo.exe');
    const child = spawn(exe, [], {
      cwd: moduleDir, detached: true, stdio: 'ignore', windowsHide: true, shell: false,
    });
    await once(child, 'spawn');
    child.unref();
  } finally { await handle.close(); await unlink(lock).catch(() => {}); }
}

function pending(id, message = '等待桌面端处理') {
  return { ok: false, id, pending: true, error: message + '。请用 node cli.mjs result ' + id + ' 查询，不要重复添加。' };
}

export async function execute(argv, { appData = process.env.APPDATA, launch = ensureRunning, timeoutMs = 15000, intervalMs = 150 } = {}) {
  const req = parseArgs(argv);
  if (launch === ensureRunning && process.platform !== 'win32') throw new Error('该命令行仅适用于 Windows');
  const { id } = req;
  const data = JSON.stringify(req);
  if (Buffer.byteLength(data) > REQUEST_LIMIT) throw new Error('请求超过 16 KiB');
  const paths = await queue(appData);
  const requestPath = join(paths.requests, id + '.json');
  const responsePath = join(paths.responses, id + '.json');
  const query = req.op === 'result';
  const fingerprint = query ? null : hash(data);
  const poll = () => response(responsePath, id, fingerprint);
  await expireReceipts(paths, id);
  const cached = await poll();
  if (cached) return cached;
  if (query) {
    if (await existing(requestPath)) return pending(id);
    return await poll() ?? { ok: false, id, error: '未找到该请求或回执已过期' };
  }
  await publish(requestPath, data);
  try {
    await launch(paths.root);
    const end = Date.now() + timeoutMs;
    do {
      const result = await poll();
      if (result) return result;
      if (Date.now() >= end) break;
      await sleep(intervalMs);
    } while (true);
    return pending(id);
  } catch (error) {
    return await poll() ?? pending(id, error.message);
  }
}

export function exitCode(result) { return result.ok ? 0 : result.pending ? 2 : 1; }

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['-h', '--help', 'help'].includes(args[0])) console.log(HELP);
  else {
    let result;
    try { result = await execute(args); }
    catch (error) { result = { ok: false, error: error.message }; }
    console.log(JSON.stringify(result));
    process.exitCode = exitCode(result);
  }
}
