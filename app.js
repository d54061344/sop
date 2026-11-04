'use strict';
// Offline-first: every change becomes an op in `outbox`, applied locally at once and synced to Apps Script when online.
// Displayed state = last server snapshot + pending ops replayed on top.

const DAY_START_HOUR = 5; // keep in sync with apps-script/Code.gs
const WD = '日一二三四五六';  // index = Date.getDay()
const WEEK = '一二三四五六日'; // display order
const LEVELS = [['禁止', '🔴 絕對禁止', 'ban'], ['遵守', '🟡 應遵守', 'warn'], ['一般', '🔵 一般', 'life']]; // fixed tiers

// ===== Storage =====
// Keys are namespaced by path so several instances on one github.io origin (e.g. /sop/ and /SOP1/) don't collide.
const NS = location.pathname.replace(/[^/]*$/, '');
try { // one-time move of pre-namespace keys to this path
  ['cfg', 'server', 'outbox', 'lastSync'].forEach(k => {
    const v = localStorage.getItem(k);
    if (v == null) return;
    if (localStorage.getItem(NS + k) == null) localStorage.setItem(NS + k, v);
    localStorage.removeItem(k);
  });
} catch {}
const store = {
  get(k, d) { try { const v = localStorage.getItem(NS + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(NS + k, JSON.stringify(v)); } catch {} },
};
const EMPTY = { rules: [], categories: [], triggers: [], logs: [], checkins: [], checkinDates: [], firstDate: '' };
let cfg = store.get('cfg', null);       // { url, key }
let server = store.get('server', EMPTY);
let outbox = store.get('outbox', []);
let lastSync = store.get('lastSync', '');
let syncing = false, syncError = '';
let S; // derived state

// ===== Helpers =====
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date(Date.now() - DAY_START_HOUR * 3600e3));
const stamp = () => { const d = new Date(); return `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const addDays = (d, n) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const weekday = d => new Date(d + 'T00:00:00Z').getUTCDay();
const diffDays = (a, b) => Math.round((new Date(a + 'T00:00:00Z') - new Date(b + 'T00:00:00Z')) / 864e5);
const appliesOn = (r, d) => !r.days || r.days.includes(WD[weekday(d)]);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const lvlIdx = level => { const i = LEVELS.findIndex(l => l[0] === level); return i < 0 ? 2 : i; };
const lvlCls = level => LEVELS[lvlIdx(level)][2];
const ruleCat = id => (S.rules.find(r => r.id === id) || {}).category || '其他';
// Categories in their configured order, plus any used by rules but missing from the list.
const catNames = () => {
  const names = S.categories.map(c => c.name);
  S.rules.forEach(r => { if (r.category && !names.includes(r.category)) names.push(r.category); });
  return names;
};
const daysLabel = d => (d ? '週' + d : '每天');
const openSheet = id => $(id).classList.add('open');
const closeSheet = id => $(id).classList.remove('open');

// ===== State & sync =====
function applyOp(s, op) {
  if (op.op === 'log') { if (!s.logs.some(l => l.id === op.log.id)) s.logs.push(op.log); }
  else if (op.op === 'undo') s.logs = s.logs.filter(l => l.id !== op.id);
  else if (op.op === 'checkin') { // empty items = cancel that day's check-in
    s.checkins = s.checkins.filter(c => c.date !== op.date).concat(op.items.map(x => ({ ...x, date: op.date })));
    s.checkinDates = s.checkinDates.filter(d => d !== op.date).concat(op.items.length ? [op.date] : []);
  } else if (op.op === 'rule') {
    const i = s.rules.findIndex(r => r.id === op.rule.id);
    if (i < 0) s.rules.push(op.rule); else s.rules[i] = op.rule;
  } else if (op.op === 'categories') {
    op.list.forEach(c => { if (c.from && c.from !== c.name) s.rules.forEach(r => { if (r.category === c.from) r.category = c.name; }); });
    s.categories = op.list.map(({ from, ...c }) => c);
  } else if (op.op === 'triggers') s.triggers = op.list;
}

function rebuild() {
  S = { ...EMPTY, ...JSON.parse(JSON.stringify(server)) };
  outbox.forEach(op => applyOp(S, op));
  render();
}

function commit(op) {
  outbox.push(op);
  store.set('outbox', outbox);
  rebuild();
  sync();
}

async function sync() {
  if (!cfg || syncing) return;
  syncing = true;
  renderSyncStatus();
  const ops = outbox.slice();
  try {
    const res = await fetch(cfg.url, { method: 'POST', body: JSON.stringify({ key: cfg.key, ops }) });
    const j = await res.json();
    if (!j.ok) throw new Error(j.error === 'unauthorized' ? '連線碼錯誤' : j.error || '同步失敗');
    server = j.data;
    outbox = outbox.slice(ops.length); // ops added during the request stay queued
    lastSync = stamp();
    syncError = '';
    store.set('server', server); store.set('outbox', outbox); store.set('lastSync', lastSync);
    rebuild();
  } catch (e) {
    syncError = navigator.onLine ? e.message : '離線中';
  }
  syncing = false;
  renderSyncStatus();
  if (!syncError && outbox.length) sync();
}

// ===== Derived numbers =====
function checkinStreak(t) {
  const done = new Set(S.checkinDates);
  let d = done.has(t) ? t : addDays(t, -1), n = 0;
  while (done.has(d)) { n++; d = addDays(d, -1); }
  return n;
}

// Latest absolute-ban violation date, optionally within one category.
function lastBanDate(cat) {
  return S.logs.filter(l => l.level === '禁止' && (!cat || ruleCat(l.ruleId) === cat)).map(l => l.date).sort().pop() || '';
}

// Next day after `d` on which any active rule of the category applies (e.g. next trading day).
function nextActiveDay(d, cat) {
  const rs = S.rules.filter(r => r.active && r.category === cat);
  for (let i = 1; i <= 7; i++) {
    const nd = addDays(d, i);
    if (!rs.length || rs.some(r => appliesOn(r, nd))) return nd;
  }
  return addDays(d, 1);
}

// Rules grouped by category (configured order), absolute-ban first within each group.
function ruleGroups(rules) {
  return catNames().map(name => [name, rules.filter(r => r.category === name).sort((a, b) => lvlIdx(a.level) - lvlIdx(b.level))])
    .filter(([, rs]) => rs.length);
}

// ===== Render: home =====
function render() {
  const t = today(), weekStart = addDays(t, -((weekday(t) + 6) % 7)); // weeks start Monday
  const active = S.rules.filter(r => r.active);
  const todayLogs = S.logs.filter(l => l.date === t);
  const week = S.logs.filter(l => l.date >= weekStart);
  $('today').textContent = `${t}（${WD[weekday(t)]}）`;

  // Per-category banners: stopText on the violation day, nextText on that category's next applicable day.
  let banner = '';
  S.categories.forEach(c => {
    const banned = todayLogs.filter(l => l.level === '禁止' && ruleCat(l.ruleId) === c.name);
    const last = lastBanDate(c.name);
    if (banned.length && c.stopText) {
      banner += `<div class="banner stop">⛔ ${esc(c.name)}：${esc(c.stopText)}<br><small>${esc(banned.map(l => l.ruleText).join('、'))}</small></div>`;
    } else if (!banned.length && c.nextText && last && last < t && nextActiveDay(last, c.name) === t) {
      banner += `<div class="banner half">⚠️ ${esc(c.name)}：${esc(c.nextText)}（${last.slice(5)} 違反絕對禁止規則）</div>`;
    }
  });
  $('banner').innerHTML = banner;
  const lastBan = lastBanDate();

  const streak = checkinStreak(t);
  const zeroBan = lastBan ? diffDays(t, lastBan) : diffDays(t, S.firstDate || t);
  const ck7 = S.checkins.filter(c => c.date > addDays(t, -7));
  const rate = ck7.length ? Math.round(100 * ck7.filter(c => c.ok).length / ck7.length) + '%' : '—';
  const fine = S.logs.filter(l => l.date.startsWith(t.slice(0, 7))).reduce((s, l) => s + (Number(l.penalty) || 0), 0);
  $('stats').innerHTML = [
    ['連續結算', `${streak} 天`], ['禁止零違規', `${zeroBan} 天`], ['7 日遵守率', rate],
    ['今日違規', todayLogs.length], ['本週違規', week.length], ['本月罰金', `$${fine}`],
  ].map(([k, v]) => `<div class="stat"><span class="muted">${k}</span><b>${v}</b></div>`).join('');

  $('rules').innerHTML = ruleGroups(active).map(([name, rs]) => {
    return `<h2>${esc(name)}</h2>` + rs.map(r => {
      const n = week.filter(l => l.ruleId === r.id).length;
      return `<button class="rule ${lvlCls(r.level)}" onclick="openLog('${r.id}', '即時')">`
        + `<span class="txt">${esc(r.text)}</span>${n ? `<span class="badge">${n}</span>` : ''}</button>`;
    }).join('');
  }).join('') || '<p class="muted">還沒有規則，到 ⚙️ 設定新增。</p>';

  renderCalendar(t, weekStart);
  renderRecent();
  $('fab').textContent = S.checkinDates.includes(t) ? '✓ 今日已結算（點此修改）' : '每日結算';
  renderSyncStatus();
}

// Day colour: red = absolute-ban violation, yellow (darker = more) = other violations,
// green = checked in with none, grey = nothing recorded. Dot: ● same-day check-in, ○ backfilled.
function renderCalendar(t, weekStart) {
  const start = addDays(weekStart, -28);
  const done = new Set(S.checkinDates);
  let html = [...WEEK].map(w => `<div class="wd">${w}</div>`).join('');
  for (let i = 0; i < 35; i++) {
    const d = addDays(start, i);
    if (d > t) { html += '<div></div>'; continue; }
    const logs = S.logs.filter(l => l.date === d);
    const cls = logs.some(l => l.level === '禁止') ? 'banday'
      : logs.length ? 'v' + Math.min(logs.length, 3)
      : done.has(d) ? 'clean' : '';
    const dot = !done.has(d) ? '' : S.checkins.some(c => c.date === d && c.late) ? 'late' : 'ck';
    html += `<button class="d ${cls} ${dot}${d === t ? ' today' : ''}" onclick="openCheckin('${d}')">${Number(d.slice(8))}</button>`;
  }
  $('calendar').innerHTML = `<div class="cal">${html}</div><div class="legend">`
    + '<span><i class="sw" style="background:var(--ok-bg);border:1px solid var(--ok)"></i>無違規</span>'
    + '<span><i class="sw" style="background:var(--warn)"></i>有違規（越深越多）</span>'
    + '<span><i class="sw" style="background:var(--ban)"></i>絕對禁止</span>'
    + '<span>● 當天結算　○ 補結算</span></div>';
}

function renderRecent() {
  const pending = new Set(outbox.filter(o => o.op === 'log').map(o => o.log.id));
  const recent = S.logs.slice().sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp))).slice(0, 8);
  $('recent').innerHTML = recent.length ? recent.map(l =>
    `<button class="log" onclick="deleteLog('${l.id}')"><span>${esc(l.ruleText)}<br><span class="muted">${esc(l.trigger)}${l.note ? '・' + esc(l.note) : ''}</span></span>`
    + `<span class="muted">${pending.has(l.id) ? '⏳ ' : ''}${esc(String(l.timestamp).slice(5, 16))}`
    + `${l.source === '結算' ? '<br>結算補記' : l.source === '補結算' ? `<br>補 ${esc(l.date.slice(5))}` : ''}</span></button>`
  ).join('') : '<span class="muted">尚無紀錄</span>';
}

function renderSyncStatus() {
  $('syncBanner').innerHTML = !cfg ? '<div class="banner stop" onclick="openSetup()">尚未設定連線碼，點此設定</div>'
    : syncError && syncError !== '離線中' ? `<div class="banner stop" onclick="openSetup()">⚠️ 同步失敗：${esc(syncError)}<br><small>點此重設連線碼</small></div>`
    : '';
  $('dot').className = 'dot' + (syncError && syncError !== '離線中' ? ' error' : outbox.length || syncing ? ' pending' : '');
  $('syncInfo').innerHTML = [
    syncing ? '同步中…' : syncError ? `⚠️ ${esc(syncError)}` : '✓ 已同步',
    `待同步：${outbox.length} 筆`,
    `上次同步：${lastSync || '—'}`,
  ].join('<br>');
}

// ===== Log a violation: tap rule → tap trigger (auto-submits) =====
let logCtx = null;
function openLog(ruleId, source, onDone, date) {
  const triggers = S.triggers.length ? S.triggers : ['未分類']; // never leave the sheet without a submit button
  logCtx = { rule: S.rules.find(r => r.id === ruleId), source, onDone, triggers, date: date || today() };
  $('logRule').textContent = logCtx.rule.text;
  $('logDetail').textContent = logCtx.rule.detail || '';
  $('note').value = '';
  $('chips').innerHTML = triggers.map((t, j) => `<button class="chip" onclick="pick(${j})">${esc(t)}</button>`).join('');
  openSheet('logSheet');
}

function pick(j) {
  const { rule, source, onDone, triggers, date } = logCtx;
  const log = {
    id: uid(), timestamp: stamp(), date, ruleId: rule.id, ruleText: rule.text, level: rule.level,
    trigger: triggers[j], note: $('note').value.trim(), source, penalty: rule.penalty || 0,
  };
  closeSheet('logSheet');
  commit({ op: 'log', log });
  if (onDone) onDone();
  toast(`已記錄：${log.trigger}${log.penalty ? `（罰 $${log.penalty}）` : ''}`, '撤銷', () => commit({ op: 'undo', id: log.id }));
}

function deleteLog(id) {
  const l = S.logs.find(x => x.id === id);
  if (l && confirm(`刪除這筆紀錄？\n${l.ruleText}・${l.trigger}`)) commit({ op: 'undo', id });
}

let toastTimer;
function toast(msg, btn, fn) {
  $('toastMsg').textContent = msg;
  const b = $('toastBtn');
  b.textContent = btn || '';
  b.style.display = btn ? '' : 'none';
  b.onclick = () => { $('toast').classList.remove('show'); fn(); };
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 5000);
}

// ===== Daily check-in (today, or backfill a past day from the calendar) =====
let ckState = {}, ckDate = '';
function openCheckin(date) {
  ckDate = date || today();
  const prev = S.checkins.filter(c => c.date === ckDate);
  ckState = {};
  S.rules.filter(r => r.active && appliesOn(r, ckDate)).forEach(r => {
    const p = prev.find(c => c.ruleId === r.id);
    ckState[r.id] = p ? p.ok : !S.logs.some(l => l.ruleId === r.id && l.date === ckDate);
  });
  const label = `${ckDate.slice(5).replace('-', '/')}（${WD[weekday(ckDate)]}）`;
  $('ckTitle').textContent = ckDate === today() ? `每日結算 ${label}` : `補結算 ${label}`;
  $('ckCancel').style.display = S.checkinDates.includes(ckDate) ? '' : 'none';
  renderCk();
  openSheet('ckSheet');
}

function renderCk() {
  $('ckList').innerHTML = S.rules.filter(r => r.id in ckState).map(r => {
    const ok = ckState[r.id];
    return `<div class="ck"><span class="txt">${esc(r.text)}</span>`
      + `<button class="tg y ${ok ? 'on' : ''}" onclick="setCk('${r.id}', true)">✓</button>`
      + `<button class="tg n ${ok ? '' : 'on'}" onclick="setCk('${r.id}', false)">✗</button></div>`;
  }).join('') || '<p class="muted">今天沒有適用的規則。</p>';
}

function setCk(id, ok) {
  // A miss not logged during the day → ask for its trigger too (logged as 結算補記).
  if (!ok && !S.logs.some(l => l.ruleId === id && l.date === ckDate)) {
    return openLog(id, ckDate === today() ? '結算' : '補結算', () => { ckState[id] = false; renderCk(); }, ckDate);
  }
  ckState[id] = ok;
  renderCk();
}

function saveCheckin() {
  const late = ckDate !== today();
  const items = S.rules.filter(r => r.id in ckState).map(r => ({ ruleId: r.id, ruleText: r.text, ok: ckState[r.id], late }));
  if (!items.length) return toast('這天沒有適用的規則');
  closeSheet('ckSheet');
  commit({ op: 'checkin', date: ckDate, items });
  toast(late ? '補結算完成' : '結算完成');
}

// Removes only the ✓/✗ rows; violations logged during check-in are kept (delete them from 最近紀錄 if needed).
function cancelCheckin() {
  if (!confirm(`取消 ${ckDate} 的結算？\n（當時記下的違規會保留）`)) return;
  closeSheet('ckSheet');
  commit({ op: 'checkin', date: ckDate, items: [] });
  toast('已取消結算');
}

// ===== Stats page: year view (12 months) or one month; tapping a month in a chart drills into it =====
let stY = 0, stM = 0; // stM 0 = whole year

function openStats() {
  stY = Number(today().slice(0, 4));
  stM = 0;
  renderStats();
  openSheet('statsPage');
}
function setStats(y, m) { stY = y; stM = m; renderStats(); }
function selMonth(m) { setStats(stY, stM === m ? 0 : m); }

const money = v => '$' + (v >= 1000 ? +(v / 1000).toFixed(1) + 'k' : v); // compact axis labels
const sumFine = logs => logs.reduce((s, l) => s + (Number(l.penalty) || 0), 0);
const rate = cs => (cs.length ? Math.round(100 * cs.filter(c => c.ok).length / cs.length) : null);
const delta = (a, b) => (b == null || a === b ? '' : `<span class="delta">${a > b ? '↑' : '↓'}${Math.abs(a - b)}</span>`);

function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 5, 10].map(m => m * p).find(n => n >= v);
}

// Column chart (bars or lines) over fixed categories. One y-axis only.
function chart(labels, series, { type = 'bar', fmt = v => v, max, sel = 0, click } = {}) {
  const W = 340, H = 150, L = 34, R = 6, T = 10, B = 20, pw = W - L - R, ph = H - T - B, cw = pw / labels.length;
  const vals = series.flatMap(s => s.values).filter(v => v != null);
  const top = max || niceMax(Math.max(1, ...vals));
  const y = v => T + ph - ph * v / top;
  let g = sel ? `<rect class="selcol" x="${L + cw * (sel - 1)}" y="${T}" width="${cw}" height="${ph}" rx="4"/>` : '';
  [0, 0.5, 1].forEach(f => {
    const yy = y(top * f);
    g += `<line class="grid" x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}"/><text class="ax" x="${L - 4}" y="${yy + 3}" text-anchor="end">${fmt(+(top * f).toFixed(1))}</text>`;
  });
  series.forEach((s, si) => {
    if (type === 'bar') {
      const bw = Math.min(18, (cw - 6) / series.length);
      s.values.forEach((v, i) => {
        if (!v) return;
        const x = L + cw * i + (cw - bw * series.length) / 2 + bw * si, yy = y(v), r = Math.min(4, bw / 2, T + ph - yy);
        g += `<path fill="${s.color}" d="M${x},${T + ph}V${yy + r}Q${x},${yy} ${x + r},${yy}H${x + bw - r}Q${x + bw},${yy} ${x + bw},${yy + r}V${T + ph}Z"/>`;
      });
    } else {
      const pts = s.values.map((v, i) => (v == null ? null : [L + cw * (i + 0.5), y(v)]));
      const d = pts.reduce((d, p, i) => (p ? d + (pts[i - 1] ? 'L' : 'M') + p.map(n => n.toFixed(1)).join(',') : d), '');
      g += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round"/>`
        + pts.map(p => (p ? `<circle cx="${p[0]}" cy="${p[1]}" r="3.5" fill="${s.color}" stroke="var(--card)" stroke-width="2"/>` : '')).join('');
    }
  });
  labels.forEach((lb, i) => {
    g += `<text class="ax" x="${L + cw * (i + 0.5)}" y="${H - 6}" text-anchor="middle">${lb}</text>`;
    if (click) g += `<rect x="${L + cw * i}" y="0" width="${cw}" height="${H}" fill="transparent" onclick="${click}(${i + 1})"/>`;
  });
  return `<svg class="chart" viewBox="0 0 ${W} ${H}">${g}</svg>`;
}

function renderStats() {
  const ym = (y, m) => `${y}-${pad(m)}`;
  const curYM = today().slice(0, 7), firstY = Number((S.firstDate || today()).slice(0, 4));
  const months = [...Array(12)].map((_, i) => ym(stY, i + 1));
  const past = k => k <= curYM;
  const logsIn = p => S.logs.filter(l => String(l.date).startsWith(p));

  // Period = selected month, or whole year; previous period for ↑↓ comparison.
  const prefix = stM ? ym(stY, stM) : String(stY);
  const prevPrefix = stM ? (stM === 1 ? ym(stY - 1, 12) : ym(stY, stM - 1)) : String(stY - 1);
  const pLogs = logsIn(prefix), prevLogs = logsIn(prevPrefix);
  const cumFine = sumFine(S.logs.filter(l => String(l.date).slice(0, prefix.length) <= prefix));
  const pRate = rate(S.checkins.filter(c => String(c.date).startsWith(prefix)));
  const prevRate = rate(S.checkins.filter(c => String(c.date).startsWith(prevPrefix)));

  // Monthly series (future months = null)
  const fineM = months.map(k => (past(k) ? sumFine(logsIn(k)) : null));
  const cumM = months.map(k => (past(k) ? sumFine(S.logs.filter(l => String(l.date).slice(0, 7) <= k)) : null));
  const cntM = test => months.map(k => (past(k) ? logsIn(k).filter(l => test(ruleCat(l.ruleId))).length : null));
  const rateM = months.map(k => (past(k) ? rate(S.checkins.filter(c => String(c.date).startsWith(k))) : null));
  const mLabels = months.map((_, i) => i + 1);
  const opt = { sel: stM, click: 'selMonth' };
  const capVal = (vals, fmt = v => v) => (stM ? `<b>${stM} 月：${vals[stM - 1] == null ? '—' : fmt(vals[stM - 1])}</b>` : '');
  // Violation lines: top 3 categories by number of active rules; everything else summed into 其他.
  const cats = catNames().map(n => [n, S.rules.filter(r => r.active && r.category === n).length])
    .sort((a, b) => b[1] - a[1]).map(c => c[0]);
  const top = cats.slice(0, 3);
  const lineSeries = top.map((n, i) => ({ name: n, color: `var(--c${i + 1})`, values: cntM(c => c === n) }));
  if (cats.length > 3 || S.logs.some(l => !top.includes(ruleCat(l.ruleId)))) {
    lineSeries.push({ name: '其他', color: 'var(--c4)', values: cntM(c => !top.includes(c)) });
  }

  // Rule ranking (period) with change vs previous period
  const byRule = {};
  pLogs.forEach(l => { (byRule[l.ruleId] = byRule[l.ruleId] || { l, n: 0 }).n++; });
  const ranking = Object.entries(byRule).map(([id, { l, n }]) => ({
    text: (S.rules.find(r => r.id === id) || l).text || l.ruleText, cls: lvlCls(l.level), n, prev: prevLogs.filter(x => x.ruleId === id).length,
  })).sort((a, b) => b.n - a.n);
  const rankMax = ranking.length ? ranking[0].n : 1;

  // Weekday distribution (period), Monday first
  const wdCount = [...WEEK].map(w => pLogs.filter(l => WD[weekday(l.date)] === w).length);

  const periodName = stM ? `${stY} 年 ${stM} 月` : `${stY} 年`, prevName = stM ? '上月' : '去年';
  $('statsBody').innerHTML =
    `<div class="yearbar"><button onclick="setStats(${stY - 1}, 0)" ${stY <= firstY ? 'disabled' : ''}>‹</button>${stY}`
    + `<button onclick="setStats(${stY + 1}, 0)" ${stY >= Number(curYM.slice(0, 4)) ? 'disabled' : ''}>›</button></div>`
    + `<div class="months"><button class="${stM ? '' : 'on'}" onclick="setStats(${stY}, 0)">全年</button>`
    + months.map((k, i) => `<button class="${stM === i + 1 ? 'on' : ''}" ${past(k) ? '' : 'disabled'} onclick="setStats(${stY}, ${i + 1})">${i + 1} 月</button>`).join('') + '</div>'
    + `<div class="kpis">`
    + `<div class="stat"><span class="muted">違規次數</span><b>${pLogs.length}${delta(pLogs.length, prevLogs.length)}</b></div>`
    + `<div class="stat"><span class="muted">罰金</span><b>$${sumFine(pLogs)}</b></div>`
    + `<div class="stat"><span class="muted">累積罰金（至${stM ? '該月' : '該年'}底）</span><b>$${cumFine}</b></div>`
    + `<div class="stat"><span class="muted">遵守率</span><b>${pRate == null ? '—' : pRate + '%'}${pRate != null && prevRate != null ? delta(pRate, prevRate).replace(/(\d+)</, '$1%<') : ''}</b></div>`
    + `</div><div class="muted" style="margin:6px 4px 0">↑↓ 為與${prevName}相比・點圖表上的月份可切換該月</div>`
    + `<h2>每月罰金</h2><div class="card"><div class="cap"><span></span>${capVal(fineM, v => '$' + v)}</div>`
    + chart(mLabels, [{ color: 'var(--warn)', values: fineM }], { ...opt, fmt: money }) + '</div>'
    + `<h2>累積罰金</h2><div class="card"><div class="cap"><span></span>${capVal(cumM, v => '$' + v)}</div>`
    + chart(mLabels, [{ color: 'var(--text)', values: cumM }], { ...opt, type: 'line', fmt: money }) + '</div>'
    + `<h2>每月違規次數</h2><div class="card"><div class="cap"><span></span>${stM ? `<b>${stM} 月：${lineSeries.map(s => `${esc(s.name)} ${s.values[stM - 1] ?? '—'}`).join('・')}</b>` : ''}</div>`
    + chart(mLabels, lineSeries, { ...opt, type: 'line' })
    + `<div class="lgd">${lineSeries.map(s => `<span><i class="sw" style="background:${s.color}"></i>${esc(s.name)}</span>`).join('')}</div></div>`
    + `<h2>每月遵守率</h2><div class="card"><div class="cap"><span></span>${capVal(rateM, v => v + '%')}</div>`
    + chart(mLabels, [{ color: 'var(--ok)', values: rateM }], { ...opt, type: 'line', max: 100, fmt: v => v + '%' }) + '</div>'
    + `<h2>違規項目排行 · ${periodName}</h2><div class="card">`
    + (ranking.length ? ranking.map(r => `<div class="rank ${r.cls}"><span>${esc(r.text)}</span><b>${r.n}${delta(r.n, r.prev)}</b>`
      + `<i class="bar" style="width:${100 * r.n / rankMax}%"></i></div>`).join('') : '<span class="muted">這段期間沒有違規</span>')
    + '</div>'
    + `<h2>星期幾分布 · ${periodName}</h2><div class="card">`
    + chart([...WEEK], [{ color: 'var(--warn)', values: wdCount }]) + '</div>';
}

// ===== Settings =====
let trigDraft = [], catDraft = [];
function openSettings() {
  catDraft = catNames().map(name => ({ ...(S.categories.find(c => c.name === name) || { name, stopText: '', nextText: '' }), from: name }));
  renderCatList();
  renderRuleList();
  trigDraft = S.triggers.slice();
  renderTrigList();
  renderSyncStatus();
  openSheet('settings');
}

function renderRuleList() {
  $('ruleList').innerHTML = ruleGroups(S.rules).map(([name, rs]) => {
    return `<div class="muted" style="margin:10px 4px 6px">${esc(name)}</div>` + rs.map(r =>
      `<button class="rule ${lvlCls(r.level)}${r.active ? '' : ' off'}" onclick="editRule('${r.id}')"><span class="txt">${esc(r.text)}`
      + `<span class="meta">${LEVELS[lvlIdx(r.level)][1].slice(3)}・${daysLabel(r.days)}${r.penalty ? `・罰 $${r.penalty}` : ''}${r.active ? '' : '・已停用'}</span></span>›</button>`
    ).join('');
  }).join('') || '<span class="muted">還沒有規則</span>';
}

// ----- Categories -----
function renderCatList() {
  $('catList').innerHTML = catDraft.map((c, i) =>
    `<div class="catrow"><div class="trig"><input class="field" value="${esc(c.name)}" placeholder="類別名稱" oninput="catDraft[${i}].name = this.value">`
    + `<button onclick="removeCat(${i})">✕</button></div>`
    + `<label class="kv"><span>違反當天</span><input class="field sm" value="${esc(c.stopText)}" placeholder="選填，例：停止交易" oninput="catDraft[${i}].stopText = this.value"></label>`
    + `<label class="kv"><span>隔天</span><input class="field sm" value="${esc(c.nextText)}" placeholder="選填，例：部位減半" oninput="catDraft[${i}].nextText = this.value"></label></div>`
  ).join('') || '<span class="muted">還沒有類別，先新增一個（例：交易、生活）</span>';
}

function addCat() { catDraft.push({ name: '', stopText: '', nextText: '', from: '' }); renderCatList(); }

function removeCat(i) {
  const n = S.rules.filter(r => r.category === catDraft[i].from).length;
  if (n) return toast(`此類別還有 ${n} 條規則，請先改到其他類別`);
  catDraft.splice(i, 1);
  renderCatList();
}

function saveCats() {
  const list = catDraft.map(c => ({ ...c, name: c.name.trim(), stopText: c.stopText.trim(), nextText: c.nextText.trim() }));
  if (list.some(c => !c.name)) return toast('類別名稱不能空白');
  if (new Set(list.map(c => c.name)).size !== list.length) return toast('類別名稱不能重複');
  commit({ op: 'categories', list });
  catDraft = list.map(c => ({ ...c, from: c.name }));
  renderCatList();
  renderRuleList();
  toast('類別已儲存');
}

function renderTrigList() {
  $('trigList').innerHTML = trigDraft.map((t, i) =>
    `<div class="trig"><input class="field" value="${esc(t)}" oninput="trigDraft[${i}] = this.value"><button onclick="trigDraft.splice(${i}, 1); renderTrigList()">✕</button></div>`
  ).join('') || '<span class="muted">沒有觸發原因</span>';
}

function addTrigger() { trigDraft.push(''); renderTrigList(); }

function saveTriggers() {
  const list = [...new Set(trigDraft.map(t => t.trim()).filter(Boolean))];
  if (!list.length) return toast('至少要有一個觸發原因');
  commit({ op: 'triggers', list });
  toast('觸發原因已儲存');
}

// ----- Rule editor -----
let editing = null;
function editRule(id) {
  const r = id ? S.rules.find(x => x.id === id)
    : { id: 'R' + uid(), category: catNames()[0] || '', level: '遵守', text: '', detail: '', days: '', penalty: 0, active: true };
  editing = { ...r };
  $('ruleSheetTitle').textContent = id ? '編輯規則' : '新增規則';
  renderRuleForm();
  openSheet('ruleSheet');
}

function readRuleForm() {
  if (!$('rfText')) return;
  editing.text = $('rfText').value;
  editing.detail = $('rfDetail').value;
  editing.penalty = Math.max(0, Number($('rfPenalty').value) || 0);
}

function setRf(field, value) {
  readRuleForm();
  if (field === 'day') {
    const set = new Set(editing.days);
    set.has(value) ? set.delete(value) : set.add(value);
    editing.days = [...WEEK].filter(w => set.has(w)).join('');
  } else editing[field] = value;
  renderRuleForm();
}

function setCat(i) { readRuleForm(); editing.category = catNames()[i]; renderRuleForm(); }

function renderRuleForm() {
  const r = editing;
  const seg = (field, opts, cur) => `<div class="seg">${opts.map(([v, label]) =>
    `<button class="${cur === v ? 'on' : ''}" onclick="setRf('${field}', '${v}')">${label}</button>`).join('')}</div>`;
  $('ruleForm').innerHTML =
    `<span class="lbl">規則內容（要能明確判斷有沒有做到）</span><input class="field" id="rfText" value="${esc(r.text)}">`
    + `<span class="lbl">附註（選填，記錄違規時才顯示）</span><textarea class="field" id="rfDetail" rows="3">${esc(r.detail || '')}</textarea>`
    + `<span class="lbl">類別</span>` + (catNames().length
      ? `<div class="seg">${catNames().map((c, i) => `<button class="${r.category === c ? 'on' : ''}" onclick="setCat(${i})">${esc(c)}</button>`).join('')}</div>`
      : '<span class="muted">還沒有類別，請先到設定的「類別」新增</span>')
    + `<span class="lbl">等級</span>${seg('level', LEVELS.map(l => [l[0], l[1]]), r.level)}`
    + `<span class="lbl">結算時列出的日子（都不選＝每天）</span><div class="seg">${[...WEEK].map(w =>
      `<button class="${r.days.includes(w) ? 'on' : ''}" onclick="setRf('day', '${w}')">${w}</button>`).join('')}</div>`
    + `<span class="lbl">每次違規罰金（NT$，0＝不罰）</span><input class="field" id="rfPenalty" type="number" inputmode="numeric" min="0" value="${r.penalty || 0}">`
    + `<span class="lbl">狀態</span>${seg('active', [['true', '啟用'], ['false', '停用']], String(r.active))}`;
}

function saveRule() {
  readRuleForm();
  const rule = { ...editing, text: editing.text.trim(), detail: (editing.detail || '').trim(), active: editing.active === true || editing.active === 'true' };
  if (!rule.text) return toast('請輸入規則內容');
  if (!rule.category) return toast('請先選擇類別');
  if (rule.days.length === 7) rule.days = '';
  closeSheet('ruleSheet');
  commit({ op: 'rule', rule });
  renderRuleList();
  toast('規則已儲存');
}

// ----- Connection -----
function openSetup() {
  $('setupCode').value = '';
  $('setupCancel').style.display = cfg ? '' : 'none';
  openSheet('setup');
}

function saveSetup() {
  const [url, key] = $('setupCode').value.trim().split('|').map(s => s.trim());
  if (!/^https:\/\/script\.google\.com\/.+\/exec$/.test(url || '') || !key) return toast('連線碼格式不對');
  cfg = { url, key };
  store.set('cfg', cfg);
  closeSheet('setup');
  syncError = '';
  sync();
}

// ===== Boot =====
document.addEventListener('gesturestart', e => e.preventDefault()); // iOS ignores user-scalable=no; block pinch zoom
if ('clearAppBadge' in navigator) navigator.clearAppBadge().catch(() => {}); // remove badge left by the old icon-number feature
rebuild();
if (!cfg) openSetup(); else sync();
window.addEventListener('online', sync);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { rebuild(); sync(); } });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
