import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execute, parseArgs, exitCode } from '../cli.mjs';

// Always use an isolated, disposable app data directory and a fake launcher.
const id = 'd0aecebb-55c6-4e16-a948-203c96aab260';
const name = id + '.json';
async function fixture(t) {
  const temp = resolve(tmpdir());
  const appData = await mkdtemp(join(temp, 'floating-todo-cli-test-'));
  assert.equal(dirname(appData), temp);
  t.after(() => rm(appData, { recursive: true, force: true }));
  const root = join(appData, 'com.gaopengfei.floating-todo', 'agent');
  const run = (args, launch = async () => {}, timeoutMs = 0) =>
    execute(args, { appData, launch, timeoutMs, intervalMs: 1 });
  return { run, requests: join(root, 'requests'), responses: join(root, 'responses') };
}

test('the CLI preserves literal text, canonicalizes flags and produces real UUIDs', () => {
  const content = '下周一下午3点27分开会 提前10分钟 #高优 +研发 $(echo "x")';
  assert.deepEqual(parseArgs(['add', content, '--lead', '10', '--time', '15:27', '--id', id.toUpperCase(),
    '--date', '2028-02-29', '--repeat', 'weekly']), {
    id, op: 'add', text: content, date: '2028-02-29', time: '15:27', repeat: 'weekly', leadMinutes: 10,
  });
  assert.deepEqual(parseArgs(['list', '--date', '2030-12-09', '--id', id]), { id, op: 'list', date: '2030-12-09' });
  assert.deepEqual(parseArgs(['add', '--id', id, '--', '--text']), { id, op: 'add', text: '--text' });
  assert.match(parseArgs(['status']).id, /^[0-9a-f-]{36}$/);
  assert.notEqual(parseArgs(['status']).id, parseArgs(['status']).id);
});

test('unsafe filenames, bad flags and invalid schedule fields fail before publication', () => {
  for (const args of [
    ['result', '../../escape'], ['add', 'abc', '--id', 'NUL'], ['list', '--date', '2026-02-29'],
    ['add', 'abc', '--time', '24:00'], ['add', 'abc', '--repeat', 'yearly'],
    ['add', 'abc', '--lead', '1441'], ['add', 'abc', '--lead', '-1'], ['add', 'abc', '--time'],
    ['add', 'abc', '--time', '10:00', '--time', '09:00'], ['status', 'extra'],
    ['add', ' '], ['add', 'a\0b'], ['add', 'a'.repeat(4001)], ['list', '--time', '10:00'], ['delete', id],
  ]) assert.throws(() => parseArgs(args), String(args));
});

test('a pending request stays queryable and a second invocation never overwrites it', async t => {
  const { run, requests } = await fixture(t);
  const args = ['add', '明天早上九点开会', '--id', id];
  const first = await run(args);
  assert.equal(first.id, id);
  assert.equal(first.ok, false);
  assert.equal(exitCode(first), 2);
  assert.equal(exitCode(await run(['result', id])), 2);
  assert.equal(exitCode(await run(args)), 2);
  assert.deepEqual(await readdir(requests), [name]);
  await assert.rejects(run(['add', '不同内容', '--id', id]), /UUID/);
  assert.deepEqual(JSON.parse(await readFile(join(requests, name), 'utf8')), parseArgs(args));
  assert.equal(exitCode(await run(['result', randomUUID()])), 1);
});

test('success requires the matching receipt and it is reused for an identical retry', async t => {
  const { run, requests, responses } = await fixture(t);
  const args = ['add', '开会', '--id', id, '--lead', '10', '--repeat', 'daily'];
  const expected = { ok: true, id, task: { id, title: '开会' } };
  let calls = 0;
  const launch = async () => {
    calls++;
    const data = await readFile(join(requests, name), 'utf8');
    const digest = createHash('sha256').update(data).digest('hex');
    await writeFile(join(responses, name), JSON.stringify({ ...expected, _requestSha256: digest }));
    await unlink(join(requests, name));
  };
  assert.deepEqual(await run(args, launch), expected);
  const second = await run(['add', '--repeat', 'daily', '--lead', '10', '--id', id, '开会'], launch);
  assert.deepEqual(second, expected);
  assert.equal(exitCode(second), 0);
  assert.deepEqual(await run(['result', id], launch), expected);
  assert.equal(calls, 1);
  await assert.rejects(run(['add', '其他', '--id', id], launch), /UUID/);
  assert.deepEqual(await readdir(requests), []);
});

test('concurrent submissions publish one complete request and clean up temporary links', async t => {
  const { run, requests } = await fixture(t);
  const args = ['status', '--id', id];
  const pending = await Promise.all(Array.from({ length: 6 }, () => run(args)));
  assert.ok(pending.every(r => r.pending && !r.ok));
  assert.deepEqual(await readdir(requests), [name]);
  assert.deepEqual(JSON.parse(await readFile(join(requests, name), 'utf8')), parseArgs(args));
});

test('startup failure is pending and a desktop rejection is never presented as success', async t => {
  const { run, requests, responses } = await fixture(t);
  const delayed = await run(['list', '--id', id], async () => { throw new Error('未启动'); });
  assert.equal(exitCode(delayed), 2);
  assert.match(delayed.error, /未启动/);
  const expected = { id, ok: false, error: '无效日期' };
  await writeFile(join(responses, name), JSON.stringify(expected));
  await unlink(join(requests, name));
  const result = await run(['result', id]);
  assert.deepEqual(result, expected);
  assert.equal(exitCode(result), 1);
  await assert.rejects(run(['add', '无匹配指纹', '--id', id]), /UUID/);
  await writeFile(join(responses, name), JSON.stringify({ ok: true, id: randomUUID() }));
  await assert.rejects(run(['result', id]), /ID/);
  await writeFile(join(responses, name), ' '.repeat(2 * 1024 * 1024 + 1));
  await assert.rejects(run(['result', id]), /大小/);
});

test('retention only expires old confirmed receipts, never pending or unrelated files', async t => {
  const { run, responses, requests } = await fixture(t);
  await run(['status', '--id', id]);
  const other = randomUUID(), recent = randomUUID(), broken = randomUUID();
  const old = new Date(Date.now() - 8 * 86400_000);
  for (const key of [id, other, recent, broken, 'notes']) {
    const path = join(responses, key + '.json');
    await writeFile(path, key === broken ? 'broken' : JSON.stringify({ id: key, ok: true }));
    if (key !== recent) await utimes(path, old, old);
  }
  await run(['result', randomUUID()]);
  assert.deepEqual((await readdir(responses)).sort(), [name, recent + '.json', broken + '.json', 'notes.json'].sort());
  assert.deepEqual(await readdir(requests), [name]);
});
