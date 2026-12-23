'use strict';
// Offline-first: every change becomes an op in `outbox`, applied locally at once and synced to Apps Script when online.
// Displayed state = last server snapshot + pending ops replayed on top.

const DAY_START_HOUR = 5; // keep in sync with apps-script/Code.gs
const WD = '日一二三四五六';  // index = Date.getDay()
const WEEK = '一二三四五六日'; // display order
const LEVELS = [['禁止', '🔴 絕對禁止', 'ban'], ['遵守', '🟡 應遵守', 'warn'], ['一般', '🔵 一般', 'life']]; // fixed tiers
const BONUS_ID = '__bonus__'; // Checkin pseudo-row holding a finalized day's full-attendance bonus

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
const EMPTY = { rules: [], categories: [], triggers: [], logs: [], checkins: [], settings: {}, firstDate: '' };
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
// days value for event-type rules: never scheduled, ✓ optional, violations logged when they happen.
// Contains no weekday character, so appliesOn() is false every day. '特' = earlier spelling, treated the same.
const EVENT = '事件型';
const isEvent = d => d === EVENT || d === '特';
const daysLabel = d => (isEvent(d) ? EVENT : d ? '週' + d : '每天');
const signed = v => (v >= 0 ? `+$${v}` : `−$${-v}`);

// ----- Day status: ✓ marks are drafts during the day; 最終結算 finalizes the day and books rewards -----
const isFinal = d => S.checkins.some(c => c.date === d && !c.draft);
const finalDates = () => new Set(S.checkins.filter(c => !c.draft).map(c => c.date));
const loggedOn = (id, d) => S.logs.some(l => l.ruleId === id && l.date === d);
const dayRules = d => S.rules.filter(r => r.active && appliesOn(r, d)); // required at 最終結算
const optRules = d => S.rules.filter(r => r.active && !appliesOn(r, d));  // unscheduled that day or event-type: ✓ optional
const realCk = cs => cs.filter(c => !c.draft && c.ruleId !== BONUS_ID); // finalized per-rule rows
const sumFine = logs => logs.reduce((s, l) => s + (Number(l.penalty) || 0), 0);
const sumReward = cs => cs.filter(c => !c.draft && c.ok).reduce((s, c) => s + (Number(c.reward) || 0), 0);
// 'x' = violated (a logged violation locks the rule), 'ok' = marked done, '' = not marked yet
function ruleStatus(id, d) {
  if (loggedOn(id, d)) return 'x';
  const c = S.checkins.find(c => c.date === d && c.ruleId === id);
  return c ? (c.ok ? 'ok' : 'x') : '';
}
const openSheet = id => $(id).classList.add('open');
const closeSheet = id => $(id).classList.remove('open');

// ===== State & sync =====
function applyOp(s, op) {
  if (op.op === 'log') { if (!s.logs.some(l => l.id === op.log.id)) s.logs.push(op.log); }
  else if (op.op === 'undo') s.logs = s.logs.filter(l => l.id !== op.id);
  else if (op.op === 'checkin') { // replaces all rows (drafts or finalized) of that date
    s.checkins = s.checkins.filter(c => c.date !== op.date).concat(op.items.map(x => ({ ...x, date: op.date })));
  } else if (op.op === 'settings') {
    s.settings = { ...s.settings, ...op.values };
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
  const done = finalDates();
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
  const ck7 = realCk(S.checkins.filter(c => c.date > addDays(t, -7)));
  const rate = ck7.length ? Math.round(100 * ck7.filter(c => c.ok).length / ck7.length) + '%' : '—';
  const month = t.slice(0, 7);
  const net = sumReward(S.checkins.filter(c => c.date.startsWith(month))) - sumFine(S.logs.filter(l => l.date.startsWith(month)));
  $('stats').innerHTML = [
    ['連續結算', `${streak} 天`], ['禁止零違規', `${zeroBan} 天`], ['7 日遵守率', rate],
    ['今日違規', todayLogs.length], ['本週違規', week.length], ['本月淨額', signed(net)],
  ].map(([k, v]) => `<div class="stat"><span class="muted">${k}</span><b>${v}</b></div>`).join('');

  // Each row: tap the rule = log a violation; tap ✓ = mark done today (draft until 最終結算).
  const fin = isFinal(t);
  $('rules').innerHTML = ruleGroups(active).map(([name, rs]) => {
    return `<h2>${esc(name)}</h2>` + rs.map(r => {
      const n = week.filter(l => l.ruleId === r.id).length, st = ruleStatus(r.id, t);
      return `<div class="rule row ${lvlCls(r.level)}"><button class="rbody" onclick="openLog('${r.id}', '即時')">`
        + `<span class="txt">${esc(r.text)}</span>${n ? `<span class="badge">${n}</span>` : ''}</button>`
        + `<button class="chk ${st}${appliesOn(r, t) ? '' : ' opt'}" ${fin ? 'disabled' : ''} onclick="toggleMark('${r.id}')">${st === 'x' ? '✗' : '✓'}</button>`
        + '</div>';
    }).join('');
  }).join('') || '<p class="muted">還沒有規則，到 ⚙️ 設定新增。</p>';

  renderCalendar(t, weekStart);
  renderRecent();
  const left = dayRules(t).filter(r => !ruleStatus(r.id, t)).length;
  $('fab').textContent = fin ? '✓ 今日已最終結算（查看／取消）' : `最終結算${left ? `（${left} 條未標記）` : ''}`;
  renderSyncStatus();
}

// Day colour: red = absolute-ban violation, yellow (darker = more) = other violations,
// green = finalized with none, grey = nothing recorded. Dashed = not finalized. Dot: ● same-day, ○ backfilled.
function renderCalendar(t, weekStart) {
  const start = addDays(weekStart, -28);
  const done = finalDates(), first = S.firstDate || t;
  let html = [...WEEK].map(w => `<div class="wd">${w}</div>`).join('');
  for (let i = 0; i < 35; i++) {
    const d = addDays(start, i);
    if (d > t) { html += '<div></div>'; continue; }
    const logs = S.logs.filter(l => l.date === d);
    const cls = logs.some(l => l.level === '禁止') ? 'banday'
      : logs.length ? 'v' + Math.min(logs.length, 3)
      : done.has(d) ? 'clean' : '';
    const dot = !done.has(d) ? (d >= first ? 'pending' : '') : S.checkins.some(c => c.date === d && !c.draft && c.late) ? 'late' : 'ck';
    html += `<button class="d ${cls} ${dot}${d === t ? ' today' : ''}" onclick="openCheckin('${d}')">${Number(d.slice(8))}</button>`;
  }
  $('calendar').innerHTML = `<div class="cal">${html}</div><div class="legend">`
    + '<span><i class="sw" style="background:var(--ok-bg);border:1px solid var(--ok)"></i>無違規</span>'
    + '<span><i class="sw" style="background:var(--warn)"></i>有違規（越深越多）</span>'
    + '<span><i class="sw" style="background:var(--ban)"></i>絕對禁止</span>'
    + '<span>● 當天結算　○ 補結算　虛線框＝未結算</span></div>';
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
  if (isFinal(date)) { // violation on a finalized day: that rule loses its ✓ reward, and the full-attendance bonus goes
    const items = S.checkins.filter(c => c.date === date && c.ruleId !== BONUS_ID)
      .map(({ date, ...c }) => (c.ruleId === rule.id ? { ...c, ok: false, reward: 0 } : c));
    commit({ op: 'checkin', date, items });
  }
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

// ===== Daily marks + 最終結算 (today, or backfill a past day from the calendar) =====
// Draft ✓ marks are stored as non-final Checkin rows so they sync across devices.
function toggleMark(id, d = today()) {
  if (isFinal(d)) return toast('這天已最終結算，要修改請先取消結算');
  if (loggedOn(id, d)) return toast('這條已記違規；誤按的話請到「最近紀錄」刪除');
  const r = S.rules.find(x => x.id === id);
  const items = S.checkins.filter(c => c.date === d && c.draft && c.ok && c.ruleId !== id).map(({ date, ...c }) => c);
  if (ruleStatus(id, d) !== 'ok') items.push({ ruleId: id, ruleText: r.text, ok: true, late: false, draft: true, reward: 0 });
  commit({ op: 'checkin', date: d, items });
}

// Finalized rows for a day: every scheduled rule, plus optional (unscheduled) rules that were ✓.
// ✓ rules earn their reward; all scheduled rules ✓ also earns the full-attendance bonus.
function finalItems(d) {
  const late = d !== today();
  const row = r => {
    const ok = ruleStatus(r.id, d) === 'ok';
    return { ruleId: r.id, ruleText: r.text, ok, late, draft: false, reward: ok ? Number(r.reward) || 0 : 0 };
  };
  const required = dayRules(d).map(row);
  const items = required.concat(optRules(d).filter(r => ruleStatus(r.id, d)).map(row));
  const bonus = Number(S.settings.bonus) || 0;
  if (bonus && required.length && required.every(x => x.ok)) items.push({ ruleId: BONUS_ID, ruleText: '全勤獎勵', ok: true, late, draft: false, reward: bonus });
  return items;
}

let ckDate = '';
function openCheckin(date) {
  ckDate = date || today();
  renderCk();
  openSheet('ckSheet');
}

function renderCk() {
  const d = ckDate, fin = isFinal(d), label = `${d.slice(5).replace('-', '/')}（${WD[weekday(d)]}）`;
  $('ckTitle').textContent = `${fin ? '已結算' : d === today() ? '最終結算' : '補結算'} ${label}`;
  const rows = fin ? realCk(S.checkins.filter(c => c.date === d)) : dayRules(d).map(r => ({ ruleId: r.id, ruleText: r.text }));
  const line = (c, opt) => {
    const st = ruleStatus(c.ruleId, d), text = (S.rules.find(r => r.id === c.ruleId) || { text: c.ruleText }).text;
    return `<div class="ck"><span class="txt">${esc(text)}${fin && c.reward ? `<span class="meta">獎勵 $${c.reward}</span>` : ''}</span>`
      + `<button class="tg y ${st === 'ok' ? 'on' : ''}" ${fin ? 'disabled' : ''} onclick="ckToggle('${c.ruleId}')">✓</button>`
      + (opt && st !== 'x' ? '' : `<button class="tg n ${st === 'x' ? 'on' : ''}" ${fin ? 'disabled' : ''} onclick="ckMiss('${c.ruleId}')">✗</button>`) + '</div>';
  };
  const opts = fin ? [] : optRules(d).map(r => ({ ruleId: r.id, ruleText: r.text }));
  $('ckList').innerHTML = (rows.map(c => line(c, false)).join('') || '<p class="muted">這天沒有排定的規則。</p>')
    + (opts.length ? `<div class="muted" style="margin:14px 0 2px">這天沒排定／事件型（選填；有發生且做到才勾，違規照常記）</div>${opts.map(c => line(c, true)).join('')}` : '');
  const left = fin ? 0 : rows.filter(c => !ruleStatus(c.ruleId, d)).length;
  const bonusRow = S.checkins.find(c => c.date === d && !c.draft && c.ruleId === BONUS_ID);
  $('ckInfo').textContent = fin
    ? `本日獎勵 $${sumReward(S.checkins.filter(c => c.date === d))}${bonusRow ? `（含全勤 $${bonusRow.reward}）` : ''}・要修改請先取消結算`
    : left ? `還有 ${left} 條未標記` : rows.length ? '全部已標記，可以確認結算' : '';
  $('ckAllOk').style.display = !fin && left ? '' : 'none';
  $('ckSave').style.display = fin ? 'none' : '';
  $('ckCancel').style.display = fin ? '' : 'none';
}

function ckToggle(id) { toggleMark(id, ckDate); renderCk(); }

function ckMiss(id) {
  if (ruleStatus(id, ckDate) === 'x') return toast('已記違規；誤按的話請到「最近紀錄」刪除');
  openLog(id, ckDate === today() ? '結算' : '補結算', renderCk, ckDate); // a miss needs its trigger too
}

function markRestOk() {
  const d = ckDate;
  const items = dayRules(d).filter(r => ruleStatus(r.id, d) !== 'x')
    .map(r => ({ ruleId: r.id, ruleText: r.text, ok: true, late: false, draft: true, reward: 0 }));
  commit({ op: 'checkin', date: d, items });
  renderCk();
}

function saveCheckin() {
  const d = ckDate, rs = dayRules(d);
  if (!rs.length && !optRules(d).some(r => ruleStatus(r.id, d))) return toast('這天沒有排定的規則，也沒有勾選任何項目');
  const left = rs.filter(r => !ruleStatus(r.id, d)).length;
  if (left) return toast(`還有 ${left} 條沒標記`);
  const items = finalItems(d), earned = items.reduce((s, x) => s + x.reward, 0);
  closeSheet('ckSheet');
  commit({ op: 'checkin', date: d, items });
  toast(`${d === today() ? '最終結算' : '補結算'}完成${earned ? `，獎勵 $${earned}` : ''}`);
}

// Back to drafts: ✓ marks are kept, rewards and bonus are withdrawn; logged violations stay.
function cancelCheckin() {
  if (!confirm(`取消 ${ckDate} 的最終結算？\n（✓ 會保留為暫存，獎勵撤回；違規紀錄不受影響）`)) return;
  const items = realCk(S.checkins.filter(c => c.date === ckDate)).filter(c => c.ok)
    .map(({ date, ...c }) => ({ ...c, draft: true, reward: 0 }));
  closeSheet('ckSheet');
  commit({ op: 'checkin', date: ckDate, items });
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

const money = v => (v < 0 ? '−' : '') + '$' + (Math.abs(v) >= 1000 ? +(Math.abs(v) / 1000).toFixed(1) + 'k' : Math.abs(v)); // compact axis labels
const rate = cs => { const f = realCk(cs); return f.length ? Math.round(100 * f.filter(c => c.ok).length / f.length) : null; };
const delta = (a, b) => (b == null || a === b ? '' : `<span class="delta">${a > b ? '↑' : '↓'}${Math.abs(a - b)}</span>`);

function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 5, 10].map(m => m * p).find(n => n >= v);
}

// Column chart (bars or lines) over fixed categories. One y-axis only; supports negative values (zero line).
function chart(labels, series, { type = 'bar', fmt = v => v, max, sel = 0, click } = {}) {
  const W = 340, H = 150, L = 38, R = 6, T = 10, B = 20, pw = W - L - R, ph = H - T - B, cw = pw / labels.length;
  const vals = series.flatMap(s => s.values).filter(v => v != null);
  const vmin = Math.min(0, ...vals), vmax = Math.max(0, ...vals);
  const lo = vmin < 0 ? -niceMax(-vmin) : 0;
  const hi = max || (vmax > 0 ? niceMax(vmax) : lo < 0 ? 0 : 1);
  const y = v => T + ph * (hi - v) / (hi - lo), base = y(0);
  let g = sel ? `<rect class="selcol" x="${L + cw * (sel - 1)}" y="${T}" width="${cw}" height="${ph}" rx="4"/>` : '';
  (lo < 0 ? [lo, 0, hi] : [0, hi / 2, hi]).forEach(v => {
    const yy = y(v);
    g += `<line class="grid${v === 0 && lo < 0 ? ' zero' : ''}" x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}"/><text class="ax" x="${L - 4}" y="${yy + 3}" text-anchor="end">${fmt(+v.toFixed(1))}</text>`;
  });
  series.forEach((s, si) => {
    if (type === 'bar') {
      const bw = Math.min(18, (cw - 6) / series.length);
      s.values.forEach((v, i) => {
        if (!v) return;
        const x = L + cw * i + (cw - bw * series.length) / 2 + bw * si, yy = y(v), r = Math.min(4, bw / 2, Math.abs(base - yy));
        const k = v > 0 ? 1 : -1; // rounded corners on the value end, flat on the zero line
        g += `<path fill="${s.colorOf ? s.colorOf(v) : s.color}" d="M${x},${base}V${yy + k * r}Q${x},${yy} ${x + r},${yy}H${x + bw - r}Q${x + bw},${yy} ${x + bw},${yy + k * r}V${base}Z"/>`;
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
  const ckIn = p => S.checkins.filter(c => String(c.date).startsWith(p));
  const pLogs = logsIn(prefix), prevLogs = logsIn(prevPrefix);
  const pRate = rate(ckIn(prefix)), prevRate = rate(ckIn(prevPrefix));

  // Money: each month nets rewards − fines on its own (no carry-over). Negative = fines to pay, positive = surplus.
  const netOf = k => sumReward(ckIn(k)) - sumFine(logsIn(k));
  const firstYM = (S.firstDate || today()).slice(0, 7);
  const cumTo = (k, f) => { // Σ f(net) over every month from the first record up to k
    let tot = 0;
    for (let m = firstYM; m <= k; m = addDays(m + '-01', 32).slice(0, 7)) tot += f(netOf(m));
    return tot;
  };
  const pay = n => Math.max(0, -n), surplus = n => Math.max(0, n);
  const pMonths = (stM ? [prefix] : months).filter(past);
  const pNets = pMonths.map(netOf);

  // Monthly series (future months = null)
  const fineM = months.map(k => (past(k) ? sumFine(logsIn(k)) : null));
  const rewardM = months.map(k => (past(k) ? sumReward(ckIn(k)) : null));
  const netM = months.map(k => (past(k) ? netOf(k) : null));
  const cumPayM = months.map(k => (past(k) ? cumTo(k, pay) : null));
  const cumSurM = months.map(k => (past(k) ? cumTo(k, surplus) : null));
  const cntM = test => months.map(k => (past(k) ? logsIn(k).filter(l => test(ruleCat(l.ruleId))).length : null));
  const rateM = months.map(k => (past(k) ? rate(ckIn(k)) : null));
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
    + `<div class="stat"><span class="muted">遵守率</span><b>${pRate == null ? '—' : pRate + '%'}${pRate != null && prevRate != null ? delta(pRate, prevRate).replace(/(\d+)</, '$1%<') : ''}</b></div>`
    + `<div class="stat"><span class="muted">罰金</span><b>$${sumFine(pLogs)}</b></div>`
    + `<div class="stat"><span class="muted">獎勵</span><b>$${sumReward(ckIn(prefix))}</b></div>`
    + `<div class="stat"><span class="muted">應付罰金${stM ? '' : '（各月合計）'}</span><b>$${pNets.reduce((a, n) => a + pay(n), 0)}</b></div>`
    + `<div class="stat"><span class="muted">盈餘${stM ? '' : '（各月合計）'}</span><b>$${pNets.reduce((a, n) => a + surplus(n), 0)}</b></div>`
    + `</div><div class="muted" style="margin:6px 4px 0">↑↓ 為與${prevName}相比・每月各自結算（獎勵−罰金），不跨月互抵・點圖表上的月份可切換該月</div>`
    + `<h2>每月罰金與獎勵</h2><div class="card"><div class="cap"><span></span>${stM ? `<b>${stM} 月：罰金 $${fineM[stM - 1] ?? '—'}・獎勵 $${rewardM[stM - 1] ?? '—'}</b>` : ''}</div>`
    + chart(mLabels, [{ color: 'var(--ban)', values: fineM }, { color: 'var(--ok)', values: rewardM }], { ...opt, fmt: money })
    + '<div class="lgd"><span><i class="sw" style="background:var(--ban)"></i>罰金</span><span><i class="sw" style="background:var(--ok)"></i>獎勵</span></div></div>'
    + `<h2>每月淨額（月表現）</h2><div class="card"><div class="cap"><span></span>${capVal(netM, signed)}</div>`
    + chart(mLabels, [{ values: netM, colorOf: v => (v > 0 ? 'var(--ok)' : 'var(--ban)') }], { ...opt, fmt: money })
    + '<div class="lgd"><span><i class="sw" style="background:var(--ok)"></i>盈餘</span><span><i class="sw" style="background:var(--ban)"></i>應付罰金</span></div></div>'
    + `<h2>累積盈餘與累積應付</h2><div class="card"><div class="cap"><span></span>${stM ? `<b>至 ${stM} 月：盈餘 $${cumSurM[stM - 1] ?? '—'}・應付 $${cumPayM[stM - 1] ?? '—'}</b>` : ''}</div>`
    + chart(mLabels, [{ color: 'var(--ok)', values: cumSurM }, { color: 'var(--ban)', values: cumPayM }], { ...opt, type: 'line', fmt: money })
    + '<div class="lgd"><span><i class="sw" style="background:var(--ok)"></i>累積盈餘</span><span><i class="sw" style="background:var(--ban)"></i>累積應付罰金</span></div></div>'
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
  $('bonusInput').value = Number(S.settings.bonus) || 0;
  renderSyncStatus();
  openSheet('settings');
}

function renderRuleList() {
  $('ruleList').innerHTML = ruleGroups(S.rules).map(([name, rs]) => {
    return `<div class="muted" style="margin:10px 4px 6px">${esc(name)}</div>` + rs.map(r =>
      `<button class="rule ${lvlCls(r.level)}${r.active ? '' : ' off'}" onclick="editRule('${r.id}')"><span class="txt">${esc(r.text)}`
      + `<span class="meta">${LEVELS[lvlIdx(r.level)][1].slice(3)}・${daysLabel(r.days)}${r.penalty ? `・罰 $${r.penalty}` : ''}${r.reward ? `・獎 $${r.reward}` : ''}${r.active ? '' : '・已停用'}</span></span>›</button>`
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

function saveBonus() {
  commit({ op: 'settings', values: { bonus: Math.max(0, Number($('bonusInput').value) || 0) } });
  toast('全勤獎勵已儲存');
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
    : { id: 'R' + uid(), category: catNames()[0] || '', level: '遵守', text: '', detail: '', days: '', penalty: 0, reward: 0, active: true };
  editing = { ...r, days: isEvent(r.days) ? EVENT : r.days };
  $('ruleSheetTitle').textContent = id ? '編輯規則' : '新增規則';
  renderRuleForm();
  openSheet('ruleSheet');
}

function readRuleForm() {
  if (!$('rfText')) return;
  editing.text = $('rfText').value;
  editing.detail = $('rfDetail').value;
  editing.penalty = Math.max(0, Number($('rfPenalty').value) || 0);
  editing.reward = Math.max(0, Number($('rfReward').value) || 0);
}

function setRf(field, value) {
  readRuleForm();
  if (field === 'day' && value === EVENT) editing.days = isEvent(editing.days) ? '' : EVENT;
  else if (field === 'day') {
    const set = new Set(isEvent(editing.days) ? '' : editing.days);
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
    + `<span class="lbl">適用的日子（都不選＝每天；事件型＝不排定，有發生才勾或記違規）</span><div class="seg">${[...WEEK, EVENT].map(w =>
      `<button class="${(w === EVENT ? isEvent(r.days) : !isEvent(r.days) && r.days.includes(w)) ? 'on' : ''}" onclick="setRf('day', '${w}')">${w}</button>`).join('')}</div>`
    + `<span class="lbl">每次違規罰金（NT$，0＝不罰）</span><input class="field" id="rfPenalty" type="number" inputmode="numeric" min="0" value="${r.penalty || 0}">`
    + `<span class="lbl">做到獎勵（NT$，最終結算時 ✓ 才入帳，0＝無）</span><input class="field" id="rfReward" type="number" inputmode="numeric" min="0" value="${r.reward || 0}">`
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
