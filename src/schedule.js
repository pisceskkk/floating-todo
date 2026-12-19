import { scanTokens } from './classification.js';

// Dates are civil dates in the caller's time zone. UTC arithmetic keeps DST out
// of calendar operations; the caller supplies the local date and clock.
const pad = n => String(n).padStart(2, '0');
const dayMs = 86_400_000;
const midnight = iso => new Date(iso + 'T00:00:00Z');
const weekday = iso => (midnight(iso).getUTCDay() + 6) % 7; // Monday = 0
const clockPattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

function validDate(iso) {
  if (!/^\d{4}-\d\d-\d\d$/.test(iso) || iso.startsWith('0000-')) return false;
  const date = midnight(iso);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(iso);
}
function move(iso, days) {
  const date = new Date(midnight(iso).getTime() + days * dayMs);
  if (!(date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999)) throw new Error('日期超出范围');
  return date.toISOString().slice(0, 10);
}
function dateOf(year, month, day) {
  const iso = String(year).padStart(4, '0') + '-' + pad(month) + '-' + pad(day);
  if (!validDate(iso)) throw new Error('日期不存在，请检查年月日：' + iso);
  return iso;
}
function monthDay(iso, day, offset) {
  const date = midnight(iso);
  date.setUTCMonth(date.getUTCMonth() + offset + 1, 0);
  date.setUTCDate(Math.min(day, date.getUTCDate()));
  return date.toISOString().slice(0, 10);
}

export function nextOccurrence(startISO, repeat = 'none', fromISO = startISO) {
  if (!validDate(startISO) || !validDate(fromISO)) return null;
  const first = startISO > fromISO ? startISO : fromISO;
  switch (repeat) {
    case 'none': return startISO === first ? startISO : null;
    case 'daily': return first;
    case 'weekdays': {
      const dow = weekday(first);
      return dow < 5 ? first : move(first, 7 - dow);
    }
    case 'weekly': return move(first, (weekday(startISO) - weekday(first) + 7) % 7);
    case 'monthly': {
      // Always anchor to the original day, even after a short month.
      const day = Number(startISO.slice(-2));
      const sameMonth = monthDay(first, day, 0);
      return sameMonth >= first ? sameMonth : monthDay(first, day, 1);
    }
    default: return null;
  }
}

export function occursOn(startISO, repeat, dateISO) {
  return dateISO != null && nextOccurrence(startISO, repeat, dateISO) === dateISO;
}

export function dueReminders(tasks, todayISO, nowHHMM, receipts = {}) {
  const due = [];
  if (!validDate(todayISO) || !clockPattern.test(nowHHMM)) return due;
  const now = minutes(nowHHMM);
  const emitted = new Set();
  const seen = key => emitted.has(key) || (receipts instanceof Set || receipts instanceof Map ? receipts.has(key) : !!receipts?.[key]);
  for (const task of tasks) {
    const { id, title, time, scheduledDate: start, repeat = 'none', completed, completedDates } = task;
    if (!clockPattern.test(time) || !validDate(start)) continue;
    const once = repeat === 'none';
    if (once && completed) continue;
    const lead = Number.isSafeInteger(task.leadMinutes) && task.leadMinutes > 0 && task.leadMinutes <= 1440 ? task.leadMinutes : 0;
    const until = minutes(time) - now;
    // Besides today, consider the future occurrence whose advance notice
    // lands today. No historical recurring occurrences are replayed.
    const offsets = [0];
    if (minutes(time) < lead) offsets.push(1);
    for (const offset of offsets) {
      const remaining = until + offset * 1440;
      if (remaining > lead) continue;
      const date = offset ? move(todayISO, offset) : todayISO;
      if (once ? (offset ? start !== date : start > date) : !occursOn(start, repeat, date)) continue;
      if (!once && (completedDates ? completedDates.includes(date) : !offset && completed)) continue;
      const baseKey = id + '/' + date + '/' + time;
      if (seen(baseKey)) continue;
      const leadMinutes = remaining > 0 ? lead : 0;
      const key = leadMinutes ? baseKey + '/lead/' + leadMinutes : baseKey;
      if (seen(key)) continue;
      emitted.add(key);
      due.push({ id, title, date, time, leadMinutes, key });
    }
  }
  return due;
}

const numberChars = '[0-9零〇一二两三四五六七八九十百]';
const num = '(' + numberChars + '{1,6})';
const dayChars = '([一二三四五六日天]|[1-7](?![0-9:：]))';
const week = '(?:周|星期|礼拜)';
const months = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
const englishMonth = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';

function value(raw) {
  if (/^\d+$/.test(raw)) return Number(raw);
  const digits = raw.replace(/两/g, '二').replace(/〇/g, '零')
    .replace(/[零一二三四五六七八九]/g, c => '零一二三四五六七八九'.indexOf(c));
  for (const [unit, scale] of [['百', 100], ['十', 10]]) {
    const pos = digits.indexOf(unit);
    if (pos >= 0) return Number(digits.slice(0, pos) || '1') * scale + value(digits.slice(pos + 1) || '0');
  }
  return Number(digits);
}
function weekDay(raw) {
  return /\d/.test(raw) ? Number(raw) - 1 : '一二三四五六日'.indexOf(raw.replace('天', '日'));
}
function weekdayDate(today, day, qualifier) {
  const diff = day - weekday(today);
  if (!qualifier) return move(today, (diff + 7) % 7);
  return move(today, diff + (qualifier === '下下' ? 14 : qualifier === '下' ? 7 : 0));
}
function upcomingDate(today, month, day) {
  const firstYear = Number(today.slice(0, 4));
  // 2/29 is valid when no year was specified. Look through the next leap year.
  dateOf(2000, month, day);
  for (let year = firstYear; year <= firstYear + 8; year++) {
    if (month === 2 && day === 29 && monthDay(year + '-02-01', day, 0).endsWith('28')) continue;
    const date = dateOf(year, month, day);
    if (date >= today) return date;
  }
  throw new Error('无法确定日期，请补充年份');
}

function parseClock(period, hour, minute) {
  let h = value(hour);
  const m = minute === '半' ? 30 : minute === '一刻' ? 15 : minute === '三刻' ? 45 : value(minute || '0');
  if (!(h >= 0 && h < 24 && m >= 0 && m < 60)) throw new Error('时间无效，请输入 00:00 到 23:59 之间的时间');
  if (/^(下午|傍晚|晚上|夜里|夜晚|晚|pm)$/i.test(period) && h < 12) h += 12;
  if (period === '中午' && h >= 1 && h < 6) h += 12;
  if (/^(上午|早上|早晨|清晨|早|凌晨|am)$/i.test(period) && h === 12) h = 0;
  return pad(h) + ':' + pad(m);
}

export function parseSchedule(text, todayISO, defaultISO = todayISO) {
  if (!validDate(todayISO) || !validDate(defaultISO)) throw new Error('日期无效，请使用 YYYY-MM-DD 格式');
  const out = {
    title: '', date: defaultISO, time: null, repeat: 'none', leadMinutes: 0,
    explicitDate: false, explicitTime: false, explicitRepeat: false, explicitLead: false,
  };
  // Keep project/tag names, quoted spaces and links opaque to the date parser.
  const saved = [];
  function hide(token) { return '\uE000' + (saved.push(token) - 1) + '\uE001'; }
  let title = String(text);
  for (const { start, end } of scanTokens(title).reverse()) {
    title = title.slice(0, start) + hide(title.slice(start, end)) + title.slice(end);
  }
  title = title.replace(/https?:\/\/\S+/gi, hide)
    .replace(/([今明])([晚早])(?=\s*[0-9零一二两三四五六七八九十])/g, '$1天$2')
    .replace(/(\d{4}-\d\d-\d\d)T(?=\d\d:)/g, '$1 ');

  function take(re, consume) {
    const match = re.exec(title);
    if (!match) return false;
    consume(...match.slice(1));
    title = title.slice(0, match.index) + ' ' + title.slice(match.index + match[0].length);
    return true;
  }
  function setDate(iso) { out.date = iso; out.explicitDate = true; }
  function setRepeat(mode) { out.repeat = mode; out.explicitRepeat = true; }

  take(new RegExp('提前\\s*(半|-?\\d+(?:\\.\\d+)?|' + numberChars + '+)\\s*(分钟|分鐘|分|小时|钟头|刻钟|min(?:utes?)?)\\s*(?:提醒我?|通知我?)?', 'i'), (n, unit) => {
    const amount = n === '半' ? 0.5 : /^[\d-]/.test(n) ? Number(n) : value(n);
    const lead = amount * (/小时|钟头/.test(unit) ? 60 : unit === '刻钟' ? 15 : 1);
    if (!Number.isSafeInteger(lead) || lead < 0 || lead > 1440) throw new Error('提前时间应为 0 到 1440 之间的整数分钟');
    out.leadMinutes = lead;
    out.explicitLead = true;
  });

  // Match the whole weekday range before the shorter weekly expression.
  function repeatPart(re, mode, resolve) {
    if (!out.explicitRepeat) take(re, day => {
      setRepeat(mode);
      if (day && resolve) setDate(resolve(day));
    });
  }
  repeatPart(/(?:每个?|每周)?工作日(?!志)|每?周[一1](?:到|至|[-~])(?:周)?[五5]|\b(?:every\s+)?weekdays?\b/i, 'weekdays');
  repeatPart(/每天|每日|\b(?:daily|every day)\b/i, 'daily');
  repeatPart(new RegExp('每个?' + week + '(?:\\s*' + dayChars + ')?|\\bweekly\\b', 'i'), 'weekly',
    day => weekdayDate(todayISO, weekDay(day)));
  repeatPart(new RegExp('每个?月(?:\\s*' + num + '\\s*[号日])?|\\bmonthly\\b', 'i'), 'monthly', day => {
    const d = value(day);
    if (!(d >= 1 && d <= 31)) throw new Error('每月日期应为 1 至 31 号');
    // Find an actual day of the month so subsequent months keep the requested anchor.
    for (let offset = 0; offset <= 2; offset++) {
      const date = monthDay(todayISO, d, offset);
      if (date >= todayISO && Number(date.slice(-2)) === d) return date;
    }
    throw new Error('无法确定每月日期');
  });

  function datePart(re, resolve) {
    if (!out.explicitDate) take(re, (...args) => setDate(resolve(...args)));
  }
  datePart(/(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/, dateOf);
  datePart(/(?<!\d)(\d{1,2})\/(\d{1,2})\/(\d{4})(?!\d)/, (m, d, y) => dateOf(y, m, d));
  datePart(new RegExp('(?:(\\d{4}|[零〇一二三四五六七八九]{4})年\\s*)?' + num + '月\\s*' + num + '[号日]?'),
    (y, m, d) => y ? dateOf(value(y), value(m), value(d)) : upcomingDate(todayISO, value(m), value(d)));
  datePart(/(?<![\d./-])(\d{1,2})[/-](\d{1,2})(?![\d./-])/, (m,d) => upcomingDate(todayISO, +m, +d));
  const namedDate = (m,d,y) => {
    const month = months.indexOf(m.toLowerCase().slice(0, 3)) + 1;
    return y ? dateOf(y, month, +d) : upcomingDate(todayISO, month, +d);
  };
  datePart(new RegExp('\\b' + englishMonth + '\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b', 'i'), namedDate);
  datePart(new RegExp('\\b(\\d{1,2})\\s+' + englishMonth + '(?:,?\\s+(\\d{4}))?\\b', 'i'), (d,m,y) => namedDate(m,d,y));
  datePart(new RegExp('(下个?|本|这个?)月\\s*' + num + '[日号]'), (when, day) => {
    const first = monthDay(todayISO, 1, when.startsWith('下') ? 1 : 0);
    return dateOf(first.slice(0, 4), first.slice(5, 7), value(day));
  });
  datePart(new RegExp('(下下|下|本|这)?(?:个)?' + week + '\\s*' + dayChars), (when, day) => weekdayDate(todayISO, weekDay(day), when));
  datePart(/\b(?:(next|this|every)\s+)?(mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/i, (when, day) => {
    when = when?.toLowerCase();
    if (when === 'every') setRepeat('weekly');
    const dow = ['mon','tue','wed','thu','fri','sat','sun'].indexOf(day.toLowerCase().slice(0,3));
    return weekdayDate(todayISO, dow, when === 'next' ? '下' : when === 'this' ? '本' : '');
  });
  datePart(new RegExp(num + '\\s*天[以之]?后|\\bin\\s+(\\d+)\\s+days?\\b', 'i'), (n, en) => move(todayISO, value(n || en)));
  datePart(/(大后天|后天|明天|明日|今天|今日|今晚|明晚|今早|明早|\btoday\b|\btomorrow\b)/i, day =>
    move(todayISO, day === '大后天' ? 3 : day === '后天' ? 2 : /^(明|tomorrow)/i.test(day) ? 1 : 0));

  const period = '(上午|早上|早晨|清晨|凌晨|下午|晚上|中午|傍晚|夜晚|夜里|早|晚)?\\s*';
  const setTime = (p, h, m, ampm) => {
    out.time = parseClock(p || ampm, h, m);
    out.explicitTime = true;
  };
  if (/\d+[:：]\d+[:：]\d+/.test(title)) throw new Error('时间请精确到分钟，例如 15:30');
  if (!take(new RegExp('(?<!\\d)(?:\\bat\\s+)?' + period + '(\\d{1,3})[:：](\\d{1,3})(?!\\d)(?:\\s*(am|pm)\\b)?', 'i'), setTime)
    && !take(new RegExp(period + num + '\\s*(?:点钟?|时(?!间))\\s*(半|[一三]刻|' + numberChars + '{1,3})?分?'), setTime)) {
    take(/\b(?:at\s+)?(\d{1,2})\s*(am|pm)\b/i, (hour, ampm) => setTime(ampm, hour));
  }
  out.title = title.replace(/^[\s,，、。]+|[\s,，、]+$/g, '').replace(/\s+/g, ' ')
    .replace(/\uE000(\d+)\uE001/g, (m,i) => saved[i] ?? m);
  return out;
}
