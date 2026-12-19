import { openModal } from './modal.js';

const pad = value => String(value).padStart(2, '0');
const dateString = date => date.toISOString().slice(0, 10);
const dayOfWeek = date => new Date(date + 'T00:00:00Z').getUTCDay();
const weekdays = '日一二三四五六';

function validDate(date) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) &&
    dateString(new Date(date)) === date;
}

// Use UTC only for calendar arithmetic. The caller supplies the user's local day.
function offsetMonth(month, offset) {
  const d = new Date(month + '-01T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() + offset);
  return dateString(d).slice(0, 7);
}

export function openScheduleEditor({
  today, date, time, repeat = 'none', leadMinutes = 0, title, onSave, onCancel,
  dateOnly = false, markedDates = [], isMarked,
}) {
  const original = validDate(date) && (!dateOnly || date >= today) ? date : today;
  const canPick = d => validDate(d) && (d >= today || d === original);
  const marks = new Set(markedDates);
  let cancelled = true;
  const { overlay, close: closeModal } = openModal({
    title: title || (dateOnly ? '选择日期' : '日期与时间'),
    overlayClass: 'overlay schedule-overlay',
    panelClass: 'settings schedule-sheet',
    closeBtnClass: 'icon-btn sm schedule-close',
    autoFocus: false,
    onClose: () => { if (cancelled) onCancel?.(); },
    bodyHtml: `<form novalidate>
      <div class="schedule-calendar">
        <div class="schedule-nav">
          <button type="button" class="icon-btn sm" aria-label="上个月" data-step="-1">‹</button>
          <strong aria-live="polite"></strong>
          <button type="button" class="icon-btn sm" aria-label="下个月" data-step="1">›</button>
        </div>
        <div class="schedule-grid"></div>
      </div>
      <div class="schedule-row">
        <label for="schedule-date">日期</label>
        <input id="schedule-date" type="date" required max="9999-12-31">
        ${dateOnly ? '<button class="schedule-submit" type="submit">前往</button>' : ''}
      </div>
      ${dateOnly ? '' : `
      <div class="schedule-row schedule-clock">
        <label for="schedule-hour">时间</label>
        <input id="schedule-hour" aria-label="小时" title="小时，00 至 23" type="number" min="0" max="23" step="1" inputmode="numeric" placeholder="时">
        <b>:</b>
        <input id="schedule-minute" aria-label="分钟" title="分钟，00 至 59" type="number" min="0" max="59" step="1" inputmode="numeric" placeholder="分">
        <button type="button" class="schedule-clear">不设时间</button>
      </div>
      <div class="schedule-row">
        <label for="schedule-repeat">重复</label>
        <select id="schedule-repeat">
          <option value="none">不重复</option>
          <option value="daily">每天</option>
          <option value="weekdays">工作日（周一至周五）</option>
          <option value="weekly">每周</option>
          <option value="monthly">每月</option>
        </select>
      </div>
      <div class="schedule-row">
        <label for="schedule-lead">提醒</label>
        <select id="schedule-lead"></select>
      </div>
      <p class="schedule-hint" aria-live="polite"></p>`}
      <div class="schedule-error" role="alert" hidden></div>
      ${dateOnly ? '' : `
      <div class="schedule-footer">
        <button type="button" class="data-btn schedule-cancel" data-modal-close>取消</button>
        <button type="submit" class="schedule-submit">确定</button>
      </div>`}
    </form>`,
  });
  const get = selector => overlay.querySelector(selector);
  const form = get('form'), input = get('#schedule-date'), grid = get('.schedule-grid');
  const hour = get('#schedule-hour'), minute = get('#schedule-minute');
  const cycle = get('#schedule-repeat'), lead = get('#schedule-lead');
  const error = get('.schedule-error');
  get('.schedule-close').insertAdjacentHTML('beforebegin', '<button type="button" class="schedule-today">今天</button>');
  input.value = original;
  input.min = original < today ? original : today;
  let month = original.slice(0, 7);

  function close() {
    cancelled = false;
    closeModal();
  }
  function warn(message, field) {
    error.textContent = message;
    error.hidden = false;
    field.focus();
    error.scrollIntoView({ block: 'nearest' });
  }
  function submit() {
    if (!canPick(input.value)) return warn('请选择今天或之后的日期', input);
    let clock = null;
    if (!dateOnly) {
      for (const [part, label] of [[hour, '小时'], [minute, '分钟']]) {
        if (!part.validity.valid || (part.value && !/^\d{1,2}$/.test(part.value)))
          return warn(`${label}应在 00 至 ${part.max} 之间`, part);
      }
      if (!hour.value && minute.value) return warn('请填写小时', hour);
      if (hour.value) clock = pad(hour.value) + ':' + pad(minute.value || 0);
    }
    const result = { date: input.value, time: clock, repeat: cycle?.value || 'none', leadMinutes: clock ? +lead.value : 0 };
    close();
    onSave?.(result);
  }
  function updateHint() {
    if (dateOnly) return;
    const d = input.value;
    const hasDate = validDate(d);
    const day = hasDate && Number(d.slice(-2));
    cycle.querySelector('[value=weekly]').textContent = hasDate ? '每周' + weekdays[dayOfWeek(d)] : '每周';
    cycle.querySelector('[value=monthly]').textContent = hasDate ? `每月 ${day} 日` : '每月';
    const timed = hour.value !== '' || minute.value !== '';
    lead.disabled = !timed;
    lead.options[0].text = timed ? '仅到点提醒' : '不提醒';
    const note = !timed ? '输入小时和分钟即可开启提醒。' :
      +lead.value ? `提前 ${lead.value} 分钟、到点各提醒一次。` : '按 24 小时制，到点提醒一次。';
    const monthEnd = cycle.value === 'monthly' && day > 28;
    const weekend = cycle.value === 'weekdays' && hasDate && [0, 6].includes(dayOfWeek(d));
    get('.schedule-hint').textContent = note +
      (monthEnd ? '\n遇到没有该日期的月份，改在月末。' : weekend ? '\n所选日期为周末，从下周一开始。' : '');
  }
  function drawMonth() {
    const [year, m] = month.split('-').map(Number);
    get('.schedule-nav strong').textContent = `${year}年${m}月`;
    get('[data-step="-1"]').disabled = month <= input.min.slice(0, 7);
    get('[data-step="1"]').disabled = month >= '9999-12';
    const last = new Date(Date.UTC(year, m, 0)).getUTCDate();
    const start = (dayOfWeek(month + '-01') + 6) % 7;
    grid.replaceChildren();
    for (const w of '一二三四五六日') {
      const cell = document.createElement('span');
      cell.textContent = w;
      grid.append(cell);
    }
    const tabDate = input.value.slice(0, 7) === month ? input.value :
      (month === today.slice(0, 7) ? today : month + '-01');
    for (let i = 1; i <= last; i++) {
      const iso = month + '-' + pad(i);
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.date = iso;
      button.textContent = i;
      button.disabled = !canPick(iso);
      button.setAttribute('aria-pressed', String(iso === input.value));
      if (i === 1) button.style.gridColumnStart = start + 1;
      if (iso === today) button.setAttribute('aria-current', 'date');
      const marked = marks.has(iso) || isMarked?.(iso);
      button.classList.toggle('has-tasks', !!marked);
      button.setAttribute('aria-label', iso + (marked ? ' 有待办' : ''));
      button.tabIndex = iso === tabDate ? 0 : -1;
      grid.append(button);
    }
  }
  function choose(d) {
    if (!canPick(d)) return;
    error.hidden = true;
    input.value = d;
    if (dateOnly) return submit();
    month = d.slice(0, 7);
    drawMonth();
    updateHint();
    get('[data-date="' + d + '"]')?.focus({ preventScroll: true });
  }
  for (const button of overlay.querySelectorAll('[data-step]')) {
    button.onclick = () => {
      month = offsetMonth(month, +button.dataset.step);
      drawMonth();
    };
  }
  grid.onclick = event => {
    if (event.target.dataset.date) choose(event.target.dataset.date);
  };
  grid.onkeydown = event => {
    const delta = { ArrowRight: 1, ArrowLeft: -1, ArrowUp: -7, ArrowDown: 7 }[event.key];
    if (!delta || !event.target.dataset.date) return;
    event.preventDefault();
    const d = dateString(new Date(Date.parse(event.target.dataset.date) + delta * 86400000));
    if (!canPick(d)) return;
    if (d.slice(0, 7) !== month) { month = d.slice(0, 7); drawMonth(); }
    const target = get('[data-date="' + d + '"]');
    for (const cell of grid.querySelectorAll('button')) cell.tabIndex = cell === target ? 0 : -1;
    target.focus();
  };
  get('.schedule-today').onclick = () => choose(today);
  input.oninput = () => {
    if (canPick(input.value)) {
      month = input.value.slice(0, 7);
      drawMonth();
    }
    updateHint();
  };
  if (!dateOnly) {
    cycle.value = repeat;
    if (!cycle.value) cycle.value = 'none';
    const choices = new Set([0, 5, 10, 15, 30, 60]);
    if (Number.isInteger(+leadMinutes) && +leadMinutes > 0) choices.add(+leadMinutes);
    for (const minutes of [...choices].sort((a, b) => a - b)) {
      lead.add(new Option(minutes ? `提前 ${minutes} 分钟 + 到点` : '仅到点提醒', String(minutes)));
    }
    lead.value = String(+leadMinutes || 0);
    if (time) [hour.value, minute.value] = time.split(':');
    // Accept a complete clock value pasted into either part.
    function enterClock(h, m) {
      hour.value = pad(h);
      minute.value = m;
      minute.focus();
      minute.select();
      error.hidden = true;
      updateHint();
    }
    for (const part of [hour, minute]) {
      part.onfocus = () => part.select();
      part.oninput = updateHint;
      part.onpaste = event => {
        const match = event.clipboardData.getData('text').trim().match(/^([01]?\d|2[0-3])[:：]([0-5]\d)$/);
        if (!match) return;
        event.preventDefault();
        enterClock(match[1], match[2]);
      };
      part.onblur = () => {
        if (part.value && part.validity.valid) part.value = pad(part.value);
        if (part === hour && hour.value && !minute.value && !minute.validity.badInput) minute.value = '00';
      };
    }
    hour.onkeydown = event => {
      if (/^[:：]$/.test(event.key) && hour.value && hour.validity.valid) {
        event.preventDefault();
        enterClock(hour.value, minute.value || '00');
      }
    };
    cycle.onchange = lead.onchange = updateHint;
    get('.schedule-clear').onclick = () => {
      minute.value = hour.value = '';
      lead.value = '0';
      error.hidden = true;
      updateHint();
    };
    updateHint();
  }
  overlay.oninput = () => { error.hidden = true; };
  form.onsubmit = event => { event.preventDefault(); submit(); };
  overlay.dataset.dateOnly = String(dateOnly);
  drawMonth();
  // Avoid summoning the mobile keyboard before the user picks a date.
  const mobile = document.documentElement.classList.contains('platform-mobile');
  const initial = mobile ? get('.schedule-today') : dateOnly ? grid.querySelector('[aria-pressed=true]') : hour;
  initial.focus({ preventScroll: true });
  return { close };
}
