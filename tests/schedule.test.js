import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSchedule, occursOn, nextOccurrence, dueReminders } from '../src/schedule.js';

const today = '2026-12-19'; // Saturday
const parse = (s, fallback) => parseSchedule(s, today, fallback);

test('Chinese schedule with precise minutes and category tokens', () => {
  assert.deepEqual(parse('下周一下午3点27分开会'), {
    title: '开会', date: '2026-12-21', time: '15:27', repeat: 'none', leadMinutes: 0,
    explicitDate: true, explicitTime: true, explicitRepeat: false, explicitLead: false,
  });
  assert.deepEqual(parse('每周一 15:27 提前10分钟 开会 #高优'), {
    title: '开会 #高优', date: '2026-12-21', time: '15:27', repeat: 'weekly', leadMinutes: 10,
    explicitDate: true, explicitTime: true, explicitRepeat: true, explicitLead: true,
  });
  const tags = '评审 +明天 +"下周一 09:20" #每天 #月报 https://example.org/2027-02-22';
  assert.deepEqual(parse(tags, '2027-10-08'), {
    title: tags, date: '2027-10-08', time: null, repeat: 'none', leadMinutes: 0,
    explicitDate: false, explicitTime: false, explicitRepeat: false, explicitLead: false,
  });
});

test('relative dates, week boundaries and Chinese clocks', () => {
  const cases = [
    ['今天上午9点', today, '09:00'],
    ['明晚八点半', '2026-12-20', '20:30'],
    ['大后天下午三点一刻', '2026-12-22', '15:15'],
    ['后天 00：05', '2026-12-21', '00:05'],
    ['十五天后中午一点零五分', '2027-01-03', '13:05'],
    ['下下周三 8:07', '2026-12-30', '08:07'],
    ['下星期日 13:30', '2026-12-27', '13:30'],
    ['周一凌晨12点', '2026-12-21', '00:00'],
    ['本周一 11:58', '2026-12-14', '11:58'],
    ['明天晚上8点30', '2026-12-20', '20:30'],
    ['今天下午3:07', today, '15:07'],
  ];
  for (const [expr, date, time] of cases) {
    const result = parse(expr + '开会');
    assert.deepEqual([result.date, result.time, result.title], [date, time, '开会'], expr);
  }
  assert.equal(parseSchedule('下周一开会', '2026-12-21').date, '2026-12-28');
  assert.equal(parseSchedule('周一开会', '2026-12-21').date, '2026-12-21');
});

test('arbitrary dates including leap years, new year and English schedules', () => {
  const cases = [
    ['2035-10-01', '2035-10-01'], ['2028/2/29', '2028-02-29'], ['2月29号', '2028-02-29'],
    ['2026年12月31日', '2026-12-31'], ['1月2日', '2027-01-02'], ['下个月3号', '2027-01-03'],
    ['10/21/2030', '2030-10-21'], ['1/3', '2027-01-03'], ['January 3, 2027', '2027-01-03'],
    ['3 Jan 2027', '2027-01-03'], ['in 20 days', '2027-01-08'], ['next Monday', '2026-12-21'],
  ];
  for (const [expr, date] of cases) {
    const result = parse(expr + ' at 3:05 pm review');
    assert.deepEqual([result.date, result.time, result.title], [date, '15:05', 'review'], expr);
  }
  assert.equal(parse('2031-04-01T13:04 研讨').time, '13:04');
});

test('repeat pattern, fallback date and lead parsing', () => {
  for (const [expr, repeat, date] of [
    ['每天', 'daily', today], ['工作日', 'weekdays', today], ['每个工作日', 'weekdays', today],
    ['每周一到周五', 'weekdays', today], ['每周', 'weekly', today], ['每周五', 'weekly', '2026-12-25'],
    ['每月', 'monthly', today], ['每月三十一号', 'monthly', '2026-12-31'], ['每月3日', 'monthly', '2027-01-03'],
  ]) {
    const r = parse(expr + ' 15:30 复盘，提前十分钟提醒');
    assert.deepEqual([r.title, r.date, r.time, r.repeat, r.leadMinutes], ['复盘', date, '15:30', repeat, 10], expr);
  }
  assert.equal(parse('每天 09:00 提前半小时 签到', '2027-01-01').date, '2027-01-01');
  assert.equal(parse('提前半小时 签到').leadMinutes, 30);
  assert.equal(parse('提前24小时 签到').leadMinutes, 1440);
  assert.equal(parse('提前0分钟 签到').explicitLead, true);
  assert.equal(parse('工作日志').title, '工作日志');
});

test('bad dates, times and lead intervals are rejected rather than normalized', () => {
  for (const expr of ['2027-02-29', '2月30日', '2027/13/1', '2026年0月1号', '每月32号', '下个月32号']) {
    assert.throws(() => parse(expr + '开会'), /日期/, expr);
  }
  for (const expr of ['24:00', '00:60', '23:59:59', '九点六十分', '25点']) {
    assert.throws(() => parse(expr + '开会'), /时间/, expr);
  }
  for (const expr of ['提前-1分钟', '提前1441分钟', '提前25小时', '提前1.5分钟']) {
    assert.throws(() => parse(expr + '开会'), /1440/, expr);
  }
});

test('next occurrence is inclusive and respects the start date, weekdays and monthly anchor', () => {
  assert.equal(nextOccurrence(today, 'none', '2026-12-16'), today);
  assert.equal(nextOccurrence(today, 'none', '2026-12-20'), null);
  assert.equal(nextOccurrence(today, 'daily', '2026-12-20'), '2026-12-20');
  assert.equal(nextOccurrence(today, 'weekdays', today), '2026-12-21');
  assert.equal(nextOccurrence(today, 'weekly', '2026-12-20'), '2026-12-26');
  assert.equal(occursOn(today, 'weekly', today), true);
  assert.equal(occursOn(today, 'daily', '2026-12-18'), false);
  assert.equal(occursOn('2028-01-31', 'monthly', '2028-02-29'), true);
  assert.equal(occursOn('2028-01-31', 'monthly', '2028-03-29'), false);
  assert.equal(nextOccurrence('2028-01-31', 'monthly', '2028-03-01'), '2028-03-31');
  assert.equal(nextOccurrence('2026-12-31', 'monthly', '2027-02-01'), '2027-02-28');
  assert.equal(nextOccurrence('2026-12-31', 'monthly', '2027-04-30'), '2027-04-30');
});

const item = Object.freeze({ id: 'abc', title: '开会', scheduledDate: today, time: '15:27', repeat: 'none', leadMinutes: 10, completed: false });
const key = 'abc/2026-12-19/15:27';
const leadKey = key + '/lead/10';
test('separate advance and due receipts, no late advance, no duplicate within a scan', () => {
  const due = (now, receipts) => dueReminders([item, item], today, now, receipts);
  assert.deepEqual(due('15:16'), []);
  assert.deepEqual(due('15:17'), [{ id: 'abc', title: '开会', date: today, time: '15:27', leadMinutes: 10, key: leadKey }]);
  assert.deepEqual(due('15:18', { [leadKey]: true }), []);
  assert.deepEqual(due('15:27', new Set([leadKey])), [{ id: 'abc', title: '开会', date: today, time: '15:27', leadMinutes: 0, key }]);
  assert.deepEqual(due('15:35').map(r => r.key), [key]);
  assert.deepEqual(due('15:36', { [key]: true }), []);
  assert.deepEqual(due('15:17', { [key]: true }), []);
});

test('one-off tasks roll forward, completed tasks and non-occurrence dates stay quiet', () => {
  const tasks = [
    { ...item, id: 'overdue', scheduledDate: '2026-12-15' },
    { ...item, id: 'completed', completed: true },
    { ...item, id: 'future', scheduledDate: '2026-12-21' },
    { ...item, id: 'untimed', time: null },
    { ...item, id: 'weekly', repeat: 'weekly', scheduledDate: '2026-12-17' },
    { ...item, id: 'weekday', repeat: 'weekdays' },
    { ...item, id: 'done-today', repeat: 'daily', completedDates: [today] },
    { ...item, id: 'active', repeat: 'daily', completedDates: ['2026-12-18'] },
  ];
  const events = dueReminders(tasks, today, '15:30');
  assert.deepEqual(events.map(e => e.key), ['overdue/2026-12-19/15:27', 'active/2026-12-19/15:27']);
});

test('cross-midnight lead uses the date of the event and deduplicates past midnight', () => {
  const sunday = '2026-12-20', monday = '2026-12-21';
  for (const repeat of ['none', 'weekly', 'monthly', 'weekdays', 'daily']) {
    const task = { ...item, repeat, time: '00:05', scheduledDate: monday };
    const due = (day, now, receipts) => dueReminders([task], day, now, receipts);
    assert.deepEqual(due(sunday, '23:54'), []);
    const [lead] = due(sunday, '23:55');
    assert.equal(lead.key, 'abc/2026-12-21/00:05/lead/10');
    assert.equal(lead.date, monday);
    assert.deepEqual(due(monday, '00:02', { [lead.key]: true }), []);
    assert.equal(due(monday, '00:05', { [lead.key]: true })[0].key, 'abc/2026-12-21/00:05');
    assert.deepEqual(due(monday, '00:06', { 'abc/2026-12-21/00:05': true }), []);
  }
});

test('today completion leaves tomorrow advance intact and vice versa', () => {
  const task = { ...item, time: '00:05', repeat: 'daily', completedDates: [today], completed: true };
  const events = dueReminders([task], today, '23:55');
  assert.deepEqual(events.map(e => e.key), ['abc/2026-12-20/00:05/lead/10']);
  assert.deepEqual(dueReminders([{...task, completedDates: [today, '2026-12-20']}], today, '23:55'), []);
  assert.deepEqual(dueReminders([{...item, leadMinutes: 1440, scheduledDate: '2026-12-20'}], today, '15:27').map(e => e.key),
    ['abc/2026-12-20/15:27/lead/1440']);
});
