'use strict';
/* The operations web of xDev AI. Every figure comes from /api/state, which the server cuts to what the signed-in user
   may see. The page says yes only to what a machine offers; that machine checks the yes and carries it out.
   Text from machines is always set as text, never as HTML. */

/* ---------- DOM ---------- */
const NS = 'http://www.w3.org/2000/svg';
const $ = (q, root = document) => root.querySelector(q);
function build(node, attrs, kids) {
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const kid of kids.flat(3)) if (kid != null && kid !== false) node.append(kid);
  return node;
}
const el = (tag, attrs, ...kids) => build(document.createElement(tag), attrs, kids);
const sv = (tag, attrs, ...kids) => build(document.createElementNS(NS, tag), attrs, kids);
/* Dấu X của xDev AI: nửa mint đè lên nửa xanh dương, trên nền navy. */
const logo = size => sv('svg', { class: 'logo', width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': 'true' },
  sv('rect', { width: 24, height: 24, fill: '#03103a' }), sv('path', { d: 'M20 5.5h-4.6L10.6 12l4.8 6.5H20L15.2 12z', fill: '#3b9eff' }), sv('path', { d: 'M4 5.5h4.6L13.4 12l-4.8 6.5H4L8.8 12z', fill: '#4df3c0' }));
$('#login-mark').prepend(logo(34)); $('#side-mark').prepend(logo(30));

/* ---------- Máy chủ ---------- */
class Unauthorized extends Error {}
/* Workspace đang mở: mọi số liệu, người dùng, máy và thư viện đều của workspace này. */
let SPACES = [], SPACE = '';
const spaced = path => SPACE && !/[?&]w=/.test(path) ? `${path}${path.includes('?') ? '&' : '?'}w=${SPACE}` : path;
async function api(path, body, method) {
  const response = await fetch(spaced(path), {
    method: method ?? (body ? 'POST' : 'GET'), credentials: 'same-origin',
    headers: { 'X-Requested-With': 'xdev-ops', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* Not JSON: the status says what happened. */ }
  // Máy chủ chỉ hỏi lại mật khẩu (again) thì phiên vẫn còn: không đăng xuất.
  if (response.status === 401 && user && data.again !== true) { signedOut(); throw new Unauthorized(data.error || 'Hãy đăng nhập lại.'); }
  if (!response.ok) throw Object.assign(new Error(data.error || `Máy chủ trả lời ${response.status}.`), { again: data.again === true });
  return { data, text };
}

/* ---------- Dữ liệu ---------- */
const ROLES = ['Implement', 'Review', 'Tests'], SERIES = { Implement: '--s1', Review: '--s2', Tests: '--s3' };
const STAGES = ['Requirements', 'Design', 'Plan', 'Build', 'Verify', 'Release'];
const EMPTY = { now: Date.now(), today: '', me: {}, projects: [], members: [], runs: [], workflows: [], accounts: [], audit: [], daily: [], machines: [], storage: { keep: {}, library: {} } };
let S = EMPTY, fetchedAt = 0, stateText = '', lastOk = 0, lastPoll = 0, LIB = null, libAt = 0, ADMIN = null;
/* Trang Giá trị: số liệu của bộ lọc đang chọn, do máy chủ tính (GET /api/value). `query` nói số liệu thuộc bộ lọc nào. */
let VALUE = null, valueAt = 0, valueWant = '', valueSeq = 0;
let NAMES = new Map(), PROJECT = new Map();
const nowMs = () => S.now + (performance.now() - fetchedAt);
const mins = time => time ? Math.max(0, Math.round((nowMs() - time) / 60000)) : Infinity;
const nameOf = id => NAMES.get(id) ?? id;
const projectOf = id => PROJECT.get(id) ?? id;
const initials = name => String(name).split(/\s+/).filter(Boolean).map(word => word[0]).slice(-2).join('').toUpperCase();
const utcDay = text => Date.parse(`${text}T00:00:00Z`);
function adopt(state) {
  const first = S === EMPTY, known = new Set(S.audit.map(entry => `${entry.t}|${entry.machine}|${entry.action}`));
  S = state; fetchedAt = performance.now();
  NAMES = new Map(S.members.map(member => [member.id, member.name]));
  PROJECT = new Map(S.projects.map(project => [project.id, project.name]));
  const today = utcDay(S.today);
  for (const row of S.daily) {
    row.d = Math.round((today - utcDay(row.day)) / 86400000); row.a ??= [];
    row.cost = { Implement: 0, Review: 0, Tests: 0 }; row.tokens = 0; row.steps = 0;
    for (const [role, , , cost, tokens, steps] of row.g) { row.cost[role] = (row.cost[role] ?? 0) + cost; row.tokens += tokens; row.steps += steps; }
  }
  for (const entry of S.audit) entry.fresh = !first && !known.has(`${entry.t}|${entry.machine}|${entry.action}`);
}

/* ---------- Trạng thái và định dạng ---------- */
const F = { range: 7, project: 'all', member: 'all' }, SCOPE = { overview: 'hero', monitor: 'no-range', library: 'project', archive: 'no-range', admin: 'none' };
let user, view = 'overview', runFilter = 'all', auditFilter = 'all', tableView = false, todoAll = false;
/* Thư mục của kho tri thức đang mở: trang vẽ lại sau mỗi thay đổi, thư mục đã mở phải vẫn mở. */
const openFolders = new Set();
const pass = (p, m) => (F.project === 'all' || F.project === p) && (F.member === 'all' || F.member === m);
const usd = v => '$' + (v >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(2));
const compact = v => v >= 1e9 ? (v / 1e9).toFixed(1) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'K' : String(Math.round(v));
const bytes = v => v >= 1048576 ? (v / 1048576).toFixed(1) + ' MB' : v >= 1024 ? (v / 1024).toFixed(1) + ' KB' : `${v} B`;
const ago = min => min === Infinity ? 'chưa từng' : min < 1 ? 'vừa xong' : min < 60 ? `${min} phút trước` : min < 1440 ? `${Math.floor(min / 60)} giờ trước` : `${Math.floor(min / 1440)} ngày trước`;
const span = min => min < 1 ? 'dưới 1 phút' : min < 60 ? `${min} phút` : `${Math.floor(min / 60)} giờ ${min % 60} phút`;
const months = days => days % 365 === 0 ? `${days / 365 * 12} tháng` : days >= 60 && days % 30 === 0 ? `${days / 30} tháng` : `${days} ngày`;
const pad = n => String(n).padStart(2, '0');
const day = d => { const date = new Date(utcDay(S.today) - d * 86400000); return `${pad(date.getUTCDate())}/${pad(date.getUTCMonth() + 1)}`; };
const clock = time => { const at = new Date(time), now = new Date(nowMs()); return at.toDateString() === now.toDateString() ? `${pad(at.getHours())}:${pad(at.getMinutes())}` : `${pad(at.getDate())}/${pad(at.getMonth() + 1)}`; };
const second = time => { const at = new Date(time); return `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`; };
function total(from, to) {
  const sum = { cost: 0, tokens: 0, steps: 0, runs: 0, done: 0, first: 0, lead: 0, Implement: 0, Review: 0, Tests: 0, groups: new Map() };
  for (const row of S.daily) {
    if (row.d < from || row.d >= to || !pass(row.p, row.m)) continue;
    for (const role of ROLES) { sum[role] += row.cost[role]; sum.cost += row.cost[role]; }
    sum.tokens += row.tokens; sum.steps += row.steps; sum.runs += row.runs; sum.done += row.done; sum.first += row.first; sum.lead += row.leadMs / 3.6e6;
    for (const [role, model, effort, cost, tokens] of row.g) {
      const label = `${role} · ${model} · ${effort}`, group = sum.groups.get(label) ?? { cost: 0, tokens: 0 };
      group.cost += cost; group.tokens += tokens; sum.groups.set(label, group);
    }
  }
  return sum;
}
/* What each AI account was used for in the period: one row per person and account, the most tokens first. */
function byAccount(from, to) {
  const map = new Map();
  for (const row of S.daily) {
    if (row.d < from || row.d >= to || !pass(row.p, row.m)) continue;
    for (const [name, cost, tokens, steps] of row.a) {
      const key = `${row.m}\n${name}`, sum = map.get(key) ?? { name, m: row.m, cost: 0, tokens: 0, steps: 0 };
      sum.cost += cost; sum.tokens += tokens; sum.steps += steps; map.set(key, sum);
    }
  }
  return [...map.values()].sort((a, b) => b.tokens - a.tokens || b.cost - a.cost);
}
const STATE = {
  working: ['Đang chạy', 'info', '▸'], running: ['Đang chạy', 'info', '▸'], blocked: ['Chờ trả lời', 'warn', '?'], failed: ['Lỗi', 'crit', '✕'], waiting: ['Chờ lượt', 'idle', '·'],
  terminal: ['Ở terminal', 'idle', '›'], done: ['Xong', 'good', '✓'], stopped: ['Đã dừng', 'idle', '■'], pending: ['Chưa chạy', 'idle', '·'], skipped: ['Bỏ qua', 'idle', '–']
};
const icon = (kind, glyph) => el('span', { class: `ic ${kind}`, 'aria-hidden': 'true', text: glyph });
const status = key => { const [label, kind, glyph] = STATE[key] ?? STATE.pending; return el('span', { class: `st ${key}` }, icon(kind, glyph), label); };

/* ---------- Tooltip ---------- */
const tip = $('#tip');
function showTip(event, head, rows) {
  tip.replaceChildren(el('span', { class: 'h', text: head }), ...rows.map(([label, value, color]) => el('span', { class: 'r' },
    el('span', {}, color && el('i', { class: 'k', style: `background:var(${color})` }), label), el('b', { text: value }))));
  tip.hidden = false;
  const box = event.currentTarget.getBoundingClientRect(), x = event.clientX || box.left + box.width / 2, y = event.clientY || box.top;
  tip.style.left = Math.max(8, Math.min(x + 14, innerWidth - tip.offsetWidth - 8)) + 'px';
  tip.style.top = Math.max(8, y - tip.offsetHeight - 12) + 'px';
}
const hideTip = () => { tip.hidden = true; };
const tips = (head, rows) => ({ onpointermove: event => showTip(event, head, rows), onpointerleave: hideTip, onfocus: event => showTip(event, head, rows), onblur: hideTip });

/* ---------- Thành phần ---------- */
function card(span, title, actions, ...body) {
  return el('section', { class: `card ${span}` }, el('header', {}, el('h2', { text: title }), actions), body);
}
const nothing = text => el('p', { class: 'empty', text });
function table(columns, rows, empty = 'Không có gì trong phạm vi lọc này.') {
  if (!rows.length) return nothing(empty);
  return el('div', { class: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, columns.map(([label, num]) => el('th', { scope: 'col', class: num && 'num', text: label })))),
    el('tbody', {}, rows.map(row => el('tr', row.open ? { class: 'click', tabindex: 0, onclick: row.open, onkeydown: event => event.key === 'Enter' && event.target === event.currentTarget && row.open() } : {},
      row.cells.map((cell, index) => el('td', { class: columns[index][1] && 'num' }, cell)))))));
}
const two = (title, sub) => [el('span', { class: 't', text: title }), el('span', { class: 's', text: sub })];
let sparkId = 0;
function spark(values) {
  const w = 72, h = 30, id = `sp${++sparkId}`, max = Math.max(...values, 1e-9), x = i => 4 + i * (w - 8) / (values.length - 1), y = v => h - 5 - v / max * (h - 11);
  const line = values.map((v, i) => `${x(i)},${y(v)}`).join(' ');
  return sv('svg', { width: w, height: h, 'aria-hidden': 'true' },
    sv('linearGradient', { id, x1: 0, y1: 0, x2: 0, y2: 1 }, sv('stop', { offset: 0, 'stop-color': 'var(--accent)', 'stop-opacity': 0.28 }), sv('stop', { offset: 1, 'stop-color': 'var(--accent)', 'stop-opacity': 0 })),
    sv('polygon', { points: `${x(0)},${h} ${line} ${x(values.length - 1)},${h}`, fill: `url(#${id})` }),
    sv('polyline', { points: line, fill: 'none', stroke: 'var(--deemph)', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }),
    sv('circle', { cx: x(values.length - 1), cy: y(values.at(-1)), r: 4, fill: 'var(--accent)', stroke: 'var(--surface)', 'stroke-width': 2 }));
}
function tile(label, value, now, before, upGood, trend) {
  const change = before > 0 ? (now - before) / before * 100 : 0, up = change >= 0, flat = Math.abs(change) < 0.5;
  return el('div', { class: 'tile' }, el('span', { class: 'label', text: label }), el('span', { class: 'value', text: value }), trend ? spark(trend) : el('span'),
    el('span', { class: 'delta' }, before <= 0 ? 'Kỳ trước chưa có số liệu' : flat ? [el('b', { text: '→ không đổi' }), ' so với kỳ trước']
      : [el('b', { class: `${up ? 'up' : 'down'}-${up === upGood ? 'good' : 'bad'}`, text: `${up ? '▲' : '▼'} ${Math.abs(change).toFixed(0)}%` }), ' so với kỳ trước']));
}
const stat = (label, value, note) => el('div', { class: 'tile' }, el('span', { class: 'label', text: label }), el('span', { class: 'value', text: value }), el('span'), el('span', { class: 'delta', text: note ?? '' }));
function rank(rows, unit = usd) {
  if (!rows.length) return nothing('Chưa có số liệu.');
  const max = Math.max(...rows.map(row => row.value)), sum = rows.reduce((all, row) => all + row.value, 0);
  return el('div', { class: 'rank' }, rows.map(row => el('div', { class: 'rank-row', tabindex: 0, ...tips(row.label, [['Giá trị', unit(row.value)], ['Tỉ lệ', `${Math.round(row.value / sum * 100)}%`]]) },
    el('span', { class: 'rank-label', text: row.label }),
    el('span', { class: 'rank-track' }, el('span', { class: 'rank-bar', style: `width:calc((100% - 64px) * ${row.value / max})` }), el('span', { class: 'rank-val', text: unit(row.value) })))));
}
/* Where the usage went. A CLI reports a cost or only tokens: the ranking uses whichever the period has. */
function groups(sum) {
  const field = sum.cost > 0 ? 'cost' : 'tokens';
  return { unit: field === 'cost' ? usd : compact, whole: sum[field], rows: [...sum.groups].map(([label, group]) => ({ label, value: group[field] })).filter(row => row.value > 0).sort((a, b) => b.value - a.value) };
}
function byDay() {
  const days = [];
  for (let d = F.range - 1; d >= 0; d--) days.push({ label: day(d), ...total(d, d + 1) });
  return days;
}
function costChart(days) {
  const host = el('div', { class: 'chart' });
  const draw = () => {
    const W = Math.max(300, host.clientWidth || 600), H = 236, m = { t: 10, r: 6, b: 24, l: 42 }, top = Math.max(...days.map(d => d.cost), 1);
    const step = [1, 2, 2.5, 5, 10].map(k => k * 10 ** Math.floor(Math.log10(top / 4))).find(k => top / k <= 4) ?? top, ceil = Math.ceil(top / step) * step;
    const slot = (W - m.l - m.r) / days.length, bar = Math.min(24, Math.max(4, slot * 0.62)), y = v => m.t + (H - m.t - m.b) * (1 - v / ceil), every = Math.ceil(days.length / Math.max(1, Math.floor((W - m.l - m.r) / 48)));
    const svg = sv('svg', { height: H, role: 'img', 'aria-label': `Chi phí mỗi ngày trong ${days.length} ngày, chia theo role` });
    for (let v = 0; v <= ceil + 1e-9; v += step) svg.append(sv('line', { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), stroke: v ? 'var(--grid)' : 'var(--axis)' }), sv('text', { x: m.l - 8, y: y(v) + 4, 'text-anchor': 'end', text: '$' + Number(v.toFixed(2)) }));
    days.forEach((d, i) => {
      const x = m.l + slot * i + (slot - bar) / 2, shown = ROLES.filter(role => y(0) - y(d[role]) > 2.5);
      svg.append(sv('rect', { class: 'hit', x: m.l + slot * i, y: m.t, width: slot, height: H - m.t - m.b, tabindex: 0, 'aria-label': `${d.label}: ${ROLES.map(role => `${role} ${usd(d[role])}`).join(', ')}, tổng ${usd(d.cost)}`,
        ...tips(d.label, [...ROLES.map(role => [role, usd(d[role]), SERIES[role]]), ['Tổng', usd(d.cost)]]) }));
      let base = 0;
      for (const role of ROLES) {
        const y1 = y(base), y0 = y(base + d[role]); base += d[role];
        if (!shown.includes(role)) continue;
        const last = role === shown.at(-1), topY = last ? y0 : y0 + 2, r = last ? Math.min(4, bar / 2, y1 - topY) : 0;
        svg.append(sv('path', { d: `M${x},${y1}V${topY + r}Q${x},${topY} ${x + r},${topY}H${x + bar - r}Q${x + bar},${topY} ${x + bar},${topY + r}V${y1}Z`, fill: `var(${SERIES[role]})`, 'pointer-events': 'none' }));
      }
      if ((days.length - 1 - i) % every === 0) svg.append(sv('text', { x: x + bar / 2, y: H - 6, 'text-anchor': 'middle', text: d.label }));
    });
    host.replaceChildren(svg);
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(draw).observe(host); else draw();
  return host;
}
function costCard(span) {
  const days = byDay(), toggle = el('button', { class: 'btn', type: 'button', 'aria-pressed': String(tableView), text: 'Xem dạng bảng', onclick: () => { tableView = !tableView; render(); } });
  return card(span, `Chi phí mỗi ngày · ${F.range} ngày`, toggle,
    el('ul', { class: 'legend' }, ROLES.map(role => el('li', {}, el('i', { style: `background:var(${SERIES[role]})` }), role))),
    tableView ? table([['Ngày'], ...ROLES.map(role => [role, true]), ['Tổng', true]], [...days].reverse().map(d => ({ cells: [d.label, ...ROLES.map(role => usd(d[role])), usd(d.cost)] }))) : costChart(days));
}
function meter(value, label) {
  return el('div', { class: `meter ${value >= 90 ? 'crit' : value >= 75 ? 'warn' : ''}`, role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': value, 'aria-label': label }, el('i', { style: `width:${Math.min(100, value)}%` }));
}
const open = run => run.status === 'active';
const flowRuns = () => S.runs.filter(run => pass(run.p, run.m) && (open(run) || mins(run.finished ?? run.changed ?? run.time) <= F.range * 1440));
const openFlows = () => S.workflows.filter(flow => pass(flow.p, flow.m) && !flow.closed && flow.stage < flow.stages.length);
const stepOf = run => run.steps[Math.min(run.at, run.steps.length - 1)];
const where = item => `${projectOf(item.p)} · ${nameOf(item.m)}`;
const short = id => id.length > 10 ? id.slice(0, 8) : id;
function stepCell(run) {
  if (!run.steps.length) return el('span', { class: 'stepcell sub', text: 'Chưa có bước' });
  const bars = el('span', { class: 'steps', 'aria-hidden': 'true' }, run.steps.map((item, index) => el('i', { class: item.status === 'done' ? 'done' : index !== run.at || !open(run) ? '' : item.status === 'failed' ? 'bad' : item.status === 'blocked' ? 'ask' : item.status === 'pending' ? '' : 'now' })));
  return el('span', { class: 'stepcell' }, bars, run.state === 'done' ? `${run.steps.length}/${run.steps.length}` : `${stepOf(run).role} ${Math.min(run.at, run.steps.length - 1) + 1}/${run.steps.length}`);
}
/* Run đang mở, mỗi run một hàng như thẻ của Squad Board. */
function runCards(list, empty = 'Không có run nào đang mở.') {
  if (!list.length) return nothing(empty);
  return el('div', { class: 'rows' }, list.map(run => el('button', { class: `row runrow ${run.state}`, type: 'button', onclick: () => openRun(run) },
    el('span', { class: 't', text: run.title }), status(run.state), el('span', { class: 's', text: `${short(run.id)} · ${where(run)}${run.stale ? ' · máy im lặng' : ''}` }),
    el('span', { class: 'runmeta' }, stepCell(run), el('span', { class: 'num', text: usd(run.cost) }), el('span', { class: 'num sub', text: ago(mins(run.time)) })))));
}
function runRows(list) {
  return list.map(run => {
    // A finished run has no current step: name the step that cost the most.
    const named = run.steps.length ? (run.state === 'done' ? run.steps.reduce((top, item) => item.cost > top.cost ? item : top) : stepOf(run)) : undefined;
    return { cells: [two(run.title, `${short(run.id)} · ${where(run)}`), status(run.state), stepCell(run), named ? `${named.model} · ${named.effort}` : '–', compact(run.tokens), usd(run.cost), ago(mins(run.time))], open: () => openRun(run) };
  });
}
function attention() {
  const items = [], member = m => F.member === 'all' || F.member === m;
  for (const run of S.runs) if (open(run) && pass(run.p, run.m) && (run.state === 'blocked' || run.state === 'failed')) {
    const step = stepOf(run), failed = run.state === 'failed';
    items.push({ rank: failed ? 0 : 1, kind: failed ? ['crit', '✕'] : ['warn', '?'], when: mins(run.changed), where: nameOf(run.m), open: () => openRun(run),
      text: `${step ? `${step.role} (${run.at + 1}/${run.steps.length})` : 'Một bước'} của “${run.title}” ${failed ? 'lỗi' : 'hỏi'}${run.note ? `: ${run.note}` : ''}` });
  }
  for (const flow of openFlows()) {
    if (flow.planWaiting) items.push({ rank: 4, kind: ['info', '!'], text: `Plan của “${flow.title}”${flow.planTasks ? ` (${flow.planTasks} task)` : ''} chờ duyệt`, where: nameOf(flow.m), when: mins(flow.updated) });
    else if (flow.draft) items.push({ rank: 4, kind: ['info', '!'], text: `${flow.stages[flow.stage]} của “${flow.title}” có bản nháp chờ duyệt`, where: nameOf(flow.m), when: mins(flow.updated) });
  }
  for (const account of S.accounts) if (member(account.m) && (account.state === 'signIn' || account.state === 'nearLimit')) items.push(account.state === 'signIn'
    ? { rank: 2, kind: ['serious', '!'], text: `${account.name} cần đăng nhập lại`, where: nameOf(account.m), when: mins(account.at) }
    : { rank: 3, kind: ['warn', '!'], text: `${account.name} đã dùng ${Math.max(0, ...account.windows.map(window => window.used))}% quota`, where: nameOf(account.m), when: mins(account.at) });
  for (const machine of S.machines) if (member(machine.m) && machine.last && mins(machine.last) > 1440) items.push({ rank: 5, kind: ['idle', '·'], text: `${machine.label} không gửi dữ liệu từ ${ago(mins(machine.last))}`, where: nameOf(machine.m), when: mins(machine.last) });
  return items.sort((a, b) => a.rank - b.rank || a.when - b.when);
}
/* Hoạt động gần đây, viết như log của màn xem trực tiếp một task. */
function logList(limit) {
  const list = S.audit.filter(entry => F.member === 'all' || F.member === entry.m).slice(0, limit);
  if (!list.length) return nothing('Chưa có hoạt động.');
  return el('ul', { class: 'log', id: 'feed' }, list.map(entry => el('li', { class: `${entry.ok ? 'ok' : 'bad'} ${entry.fresh ? 'new' : ''}` },
    el('span', { class: 'tm', text: clock(entry.t) }), el('span', { class: `src ${entry.source}`, text: entry.source }),
    el('span', { class: 'txt' }, el('b', { text: entry.ok ? '✓ ' : '✕ ' }), entry.action, el('span', { class: 'by', text: `${nameOf(entry.m)} · ${entry.machine}${entry.error ? ' · ' + entry.error : ''}` })))));
}
/* Log của một bước: mỗi dòng một việc worker làm. */
const KIND = { read: 'đọc', search: 'tìm', edit: 'sửa', run: 'chạy', tool: 'tool', denied: 'chặn', failed: 'lỗi' };
const logLine = item => item.k === 'step' ? el('li', { class: 'step', text: `▸ ${item.x} · ${second(item.t)}` })
  : el('li', {}, el('span', { class: 'tm', text: second(item.t) }), el('span', { class: `k k-${item.k}`, text: KIND[item.k] ?? item.k }), el('span', { class: 'txt', text: item.x }));
function actLog(lines, full) {
  const list = el('ul', { class: `log act ${full ? 'full' : ''}`, tabindex: 0, 'aria-label': 'Worker đang làm gì' }, lines.map(logLine));
  // Dòng mới nhất ở cuối: luôn thấy nó khi danh sách vừa được vẽ.
  requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
  return list;
}
const counts = live => [[live.counts.reads, 'đọc'], [live.counts.edits, 'sửa'], [live.counts.commands, 'lệnh'], [live.counts.problems, 'lỗi']].filter(([count]) => count).map(([count, label]) => `${count} ${label}`).join(' · ');
function watchCard(run) {
  const step = stepOf(run), live = run.live;
  return el('section', { class: 'card c6 watch' },
    el('header', {}, el('h2', { text: run.title }), status(run.state)),
    el('p', { class: 's', text: `${short(run.id)} · ${where(run)} · ${run.machine}${run.stale ? ' · máy im lặng' : ''}` }),
    el('div', { class: 'watchmeta' }, stepCell(run), step && el('span', { text: `${step.model} · ${step.effort}` }), live && el('span', { text: `Chạy được ${span(mins(live.since))}` }), live && counts(live) && el('span', { text: counts(live) }), el('span', { class: 'num', text: usd(run.cost) })),
    live?.tail.length ? actLog(live.tail) : el('p', { class: 'note', text: !S.me.details ? 'Vai trò Viewer không xem log.' : 'Máy này chưa gửi log của bước đang chạy. Bật xdevAi.observe.activity trong VS Code để xem ở đây.' }),
    el('button', { class: 'btn', type: 'button', style: 'align-self:start', text: run.lines ? `Mở log đầy đủ · ${run.lines} dòng` : 'Chi tiết run', onclick: () => openRun(run) }));
}

/* ---------- Màn hình ---------- */
const VIEWS = {
  overview: ['Điều hành', () => {
    const now = total(0, F.range), before = total(F.range, F.range * 2), active = S.runs.filter(run => open(run) && pass(run.p, run.m));
    const todo = attention(), series = key => { const out = []; for (let d = 11; d >= 0; d--) out.push(total(d, d + 1)[key]); return out; };
    const top = groups(now), share = top.rows.length ? top.rows[0].value / top.whole : 0, flows = openFlows();
    const members = S.members.filter(member => (F.member === 'all' || F.member === member.id) && (F.project === 'all' || member.projects.includes(F.project)));
    const hstat = (count, kind, glyph, label) => el('div', { class: 'hstat' }, el('b', { text: String(count) }), el('span', { class: 'st' }, icon(kind, glyph), label));
    const tally = (kind, glyph, count, label) => el('span', { title: label, 'aria-label': `${count} ${label}` }, icon(kind, glyph), String(count));
    const waiting = flows.filter(flow => flow.draft || flow.planWaiting).length, spent = byAccount(0, F.range);
    return [
      el('section', { class: 'hero night', 'aria-label': 'Tình hình hiện tại' },
        el('div', { class: 'hero-top' },
          el('div', {},
            el('p', { class: 'eyebrow' }, el('span', { class: 'pulse' }), `Trực tiếp · ${F.project !== 'all' ? projectOf(F.project) : 'mọi dự án được xem'} · ${F.member === 'all' ? 'cả nhóm' : nameOf(F.member)}`),
            el('h2', {}, el('span', { class: 'grad', text: String(active.length) }), ' run đang mở, ', el('span', { class: 'grad', text: String(todo.length) }), ' việc chờ người.'),
            el('p', { class: 'sub', text: `${flows.length} workflow đang đi qua sáu giai đoạn SDLC. ${F.range} ngày: ${usd(now.cost)} · ${compact(now.tokens)} token.` })),
          el('div', { class: 'hero-stats' }, hstat(active.filter(run => run.state === 'working').length, 'info', '▸', 'Đang chạy'), hstat(active.filter(run => run.state === 'blocked').length, 'warn', '?', 'Chờ trả lời'),
            hstat(active.filter(run => run.state === 'failed').length, 'crit', '✕', 'Lỗi'), hstat(waiting, 'info', '!', 'Nháp chờ duyệt'))),
        el('div', { class: 'flow-wrap' }, el('div', { class: 'flow' }, STAGES.map((name, index) => {
          // A workflow of the older five-stage kind is shown at the stage of the same name, else at its number.
          const here = flows.filter(flow => (STAGES.includes(flow.stages[flow.stage]) ? STAGES.indexOf(flow.stages[flow.stage]) : Math.min(flow.stage, 5)) === index);
          return el('div', { class: `node ${here.length ? 'has' : ''}` }, el('span', { class: 'dot', text: String(here.length) }), el('h3', { text: `${index + 1}. ${name}` }),
            el('div', { class: 'chips' }, here.map(flow => el('div', { class: `chip ${flow.draft || flow.planWaiting ? 'ask' : ''}` }, el('b', { text: flow.title }),
              el('span', { class: 'sub', text: `${flow.issue ? flow.issue + ' · ' : ''}${where(flow)}` }), (flow.draft || flow.planWaiting) && el('span', { class: 'st' }, icon('info', '!'), 'Chờ duyệt')))));
        })))),
      !S.machines.some(machine => machine.last) && card('', 'Chưa có máy nào gửi dữ liệu', null, el('p', { class: 'sub', text: user.role === 'Admin'
        ? 'Trong VS Code chạy lệnh “xDev AI: Connect Operations Web”, nhập địa chỉ trang này rồi chọn đăng nhập bằng trình duyệt. Hoặc vào Quản trị, cấp token cho một máy và dán token đó.'
        : user.role === 'Viewer' ? 'Vai trò Viewer chỉ xem. Thành viên khác kết nối máy của họ bằng lệnh “xDev AI: Connect Operations Web” trong VS Code.'
          : 'Trong VS Code chạy lệnh “xDev AI: Connect Operations Web”, nhập địa chỉ trang này rồi chọn đăng nhập bằng trình duyệt.' })),
      el('div', { class: 'tiles' },
        tile('Run hoàn tất', String(now.runs), now.runs, before.runs, true, series('runs')),
        tile('Chi phí', usd(now.cost), now.cost, before.cost, false, series('cost')),
        tile('Token', compact(now.tokens), now.tokens, before.tokens, false, series('tokens')),
        tile('Lead time trung bình', now.runs ? (now.lead / now.runs).toFixed(1) + ' giờ' : 'Chưa có', now.runs ? now.lead / now.runs : 0, before.runs ? before.lead / before.runs : 0, false),
        tile('Bước đạt lần đầu', now.done ? Math.round(now.first / now.done * 100) + '%' : 'Chưa có', now.done ? now.first / now.done : 0, before.done ? before.first / before.done : 0, true)),
      offerCard(),
      card('c5', `Cần người xử lý · ${todo.length}`, el('span', { class: 'sub', text: 'Gấp nhất ở trên' }),
        todo.length ? el('div', { class: 'rows' }, (todoAll ? todo : todo.slice(0, 6)).map(item => el(item.open ? 'button' : 'div', { class: `row todorow ${item.kind[0]}`, type: item.open && 'button', onclick: item.open },
          icon(...item.kind), el('span', {}, item.text, el('span', { class: 's', text: `Máy của ${item.where}` })), el('span', { class: 'when sub', text: ago(item.when) })))) : nothing('Không có gì đang chờ.'),
        todo.length > 6 && el('button', { class: 'btn', type: 'button', style: 'align-self:start', 'aria-expanded': String(todoAll), text: todoAll ? 'Thu gọn' : `Xem cả ${todo.length} việc`, onclick: () => { todoAll = !todoAll; render(); } }),
        el('p', { class: 'sub', style: 'font-size:12px', text: 'Trả lời câu hỏi ở VS Code hoặc qua MCP. Duyệt ở đây được khi máy của chủ run bật “Approve on the web”.' })),
      card('c7', `Run đang mở · ${active.length}`, el('button', { class: 'btn', type: 'button', text: 'Giám sát', onclick: () => go('monitor') }), runCards(active)),
      costCard('c7'),
      card('c5', 'Chi phí đi đâu', el('span', { class: 'sub', text: 'role · model · effort' }), rank(top.rows, top.unit),
        share >= 0.5 && top.rows.length > 1 && el('p', { class: 'sub', text: `${top.rows[0].label} chiếm ${Math.round(share * 100)}%. Hạ model hoặc effort ở đây tiết kiệm nhiều nhất.` })),
      card('c4', 'Nhóm', null, members.length ? el('div', { class: 'people' }, members.map(member => {
        const mine = S.runs.filter(run => run.m === member.id), last = mins(member.last), flow = S.workflows.find(item => item.m === member.id && !item.closed && item.stage < item.stages.length);
        const working = mine.filter(run => run.state === 'working').length, asks = mine.filter(run => open(run) && (run.state === 'blocked' || run.state === 'failed')).length;
        return el('div', { class: 'person' }, el('span', { class: `face ${last > 1440 ? '' : working ? 'working' : asks ? 'ask' : ''}`, 'aria-hidden': 'true', text: initials(member.name) }),
          el('span', {}, two(member.name, flow ? `${flow.stages[flow.stage]} · ${flow.title}` : 'Chưa có workflow')),
          el('span', {}, el('span', { class: 'tally' }, tally('info', '▸', working, 'đang chạy'), tally('warn', '?', asks, 'chờ người'), tally('good', '✓', mine.filter(run => run.state === 'done').length, 'xong')),
            el('span', { class: 's num', text: last > 1440 ? `Im lặng ${ago(last)}` : ago(last) })));
      })) : nothing('Chưa có thành viên nào gửi dữ liệu.')),
      card('c4', 'Quota tài khoản AI', el('span', { class: 'sub', text: `Token trong ${F.range} ngày` }), (list => list.length ? el('div', { class: 'meters' }, list.map(account => el('div', { class: 'mrow' },
        el('div', { class: 'head' }, el('span', {}, el('b', { text: account.name }), el('span', { class: 'sub', text: ` · ${[account.plan, nameOf(account.m), (used => used ? `${compact(used.tokens)} token` : '')(spent.find(item => item.m === account.m && item.name === account.name))].filter(Boolean).join(' · ')}` })),
          account.state === 'signIn' ? el('span', { class: 'st' }, icon('serious', '!'), 'Cần đăng nhập') : account.state === 'nearLimit' ? el('span', { class: 'st' }, icon('warn', '!'), 'Gần giới hạn') : account.state === 'disabled' ? el('span', { class: 'st' }, icon('idle', '·'), 'Đang tắt') : null),
        account.windows.length ? account.windows.map(window => el('div', { class: 'mpair' }, window.label, meter(window.used, `${account.name}, cửa sổ ${window.label}`), el('span', { class: 'num', text: window.used + '%' })))
          : el('span', { class: 's', text: account.state === 'signIn' ? 'Chưa đọc được quota.' : 'Chưa có số liệu quota.' })))) : nothing('Chưa có tài khoản nào.'))(S.accounts.filter(account => F.member === 'all' || F.member === account.m))),
      card('c4', 'Hoạt động', el('button', { class: 'btn', type: 'button', text: 'Audit', onclick: () => go('audit') }), logList(8))
    ];
  }],
  monitor: ['Giám sát', () => {
    const active = S.runs.filter(run => open(run) && pass(run.p, run.m)), working = active.filter(run => run.state === 'working'), rest = active.filter(run => run.state !== 'working');
    const count = state => active.filter(run => run.state === state).length;
    return [
      el('div', { class: 'tiles' }, stat('Đang chạy', String(working.length), linked() ? 'Hiện ngay khi máy gửi' : 'Cập nhật vài giây một lần'), stat('Chờ trả lời', String(count('blocked')), 'Worker đang hỏi'), stat('Lỗi', String(count('failed')), 'Bước dừng vì lỗi'),
        stat('Chờ lượt', String(count('waiting') + count('terminal')), 'Chưa ai bấm chạy bước kế')),
      working.length ? working.map(watchCard) : card('', 'Đang chạy', null, nothing('Không có task nào đang chạy lúc này.')),
      card('', `Đang chờ · ${rest.length}`, el('span', { class: 'sub', text: 'Bấm vào một run để xem log đã lưu' }), runCards(rest, 'Không có run nào đang chờ.'))
    ];
  }],
  runs: ['Run', () => {
    const all = flowRuns(), filters = [['all', 'Tất cả'], ['working', 'Đang chạy'], ['blocked', 'Chờ trả lời'], ['failed', 'Lỗi'], ['done', 'Xong']];
    const list = all.filter(run => runFilter === 'all' || run.state === runFilter);
    return [card('', `Run trong ${F.range} ngày`, el('span', { class: 'seg' }, filters.map(([key, label]) => el('button', { type: 'button', 'aria-pressed': String(runFilter === key), text: `${label} ${key === 'all' ? all.length : all.filter(run => run.state === key).length}`, onclick: () => { runFilter = key; render(); } }))),
      table([['Run'], ['Trạng thái'], ['Bước'], ['Model · effort'], ['Token', true], ['Chi phí', true], ['Bắt đầu', true]], runRows(list)))];
  }],
  cost: ['Chi phí', () => {
    const now = total(0, F.range), before = total(F.range, F.range * 2), per = (key, label) => { const map = new Map();
      for (const row of S.daily) if (row.d < F.range && pass(row.p, row.m)) map.set(row[key], (map.get(row[key]) || 0) + ROLES.reduce((sum, role) => sum + row.cost[role], 0));
      return [...map].map(([id, value]) => ({ label: label(id), value })).filter(row => row.value > 0).sort((a, b) => b.value - a.value); };
    const top = groups(now), accounts = byAccount(0, F.range), counted = accounts.reduce((sum, row) => ({ cost: sum.cost + row.cost, tokens: sum.tokens + row.tokens, steps: sum.steps + row.steps }), { cost: 0, tokens: 0, steps: 0 });
    const share = row => now.tokens > 0 ? Math.round(row.tokens / now.tokens * 100) + '%' : '–';
    return [
      el('div', { class: 'tiles' }, tile('Chi phí', usd(now.cost), now.cost, before.cost, false), tile('Tổng token', compact(now.tokens), now.tokens, before.tokens, false),
        tile('Chi phí mỗi run', now.runs ? usd(now.cost / now.runs) : 'Chưa có', now.runs ? now.cost / now.runs : 0, before.runs ? before.cost / before.runs : 0, false), tile('Bước đã chạy', String(now.steps), now.steps, before.steps, true)),
      costCard(''),
      card('', `Token theo tài khoản AI · ${F.range} ngày`, el('span', { class: 'sub', text: `Tổng ${compact(now.tokens)} token · ${Math.round(now.tokens).toLocaleString('en-US')}` }),
        table([['Tài khoản'], ['Thành viên'], ['Bước', true], ['Token', true], ['Tỉ lệ', true], ['Chi phí', true]], [
          ...accounts.map(row => ({ cells: [el('b', { text: row.name }), nameOf(row.m), String(row.steps), el('span', { title: Math.round(row.tokens).toLocaleString('en-US'), text: compact(row.tokens) }), share(row), usd(row.cost)] })),
          ...(accounts.length > 1 ? [{ cells: [el('b', { text: 'Tổng các tài khoản' }), '', String(counted.steps), compact(counted.tokens), share(counted), usd(counted.cost)] }] : [])
        ], 'Chưa có số liệu theo tài khoản. Máy gửi tên tài khoản của từng bước từ bản xDev AI có tính năng này; bạn thấy tài khoản của những người bạn được xem.'),
        accounts.length > 0 && now.tokens - counted.tokens > 0.5 && el('p', { class: 'sub', style: 'font-size:12px', text: `${compact(now.tokens - counted.tokens)} token còn lại thuộc các bước không ghi tài khoản, hoặc tài khoản của người bạn không được xem.` })),
      card('c6', 'Theo thành viên', null, rank(per('m', nameOf))), card('c6', 'Theo dự án', null, rank(per('p', projectOf))),
      card('', 'Theo role, model và effort', null, table([['Role · model · effort'], [top.unit === usd ? 'Chi phí' : 'Token', true], ['Tỉ lệ', true]], top.rows.map(row => ({ cells: [row.label, top.unit(row.value), Math.round(row.value / top.whole * 100) + '%'] }))))
    ];
  }],
  value: ['Giá trị', () => {
    // Mọi con số do máy chủ tính (valueRows trong server/value.cjs), trang chỉ hiển thị. Đổi bộ lọc là tải số liệu của bộ lọc mới.
    const query = valueQuery();
    if (VALUE?.query !== query) void loadValue();
    if (VALUE?.query !== query || !VALUE.rows) return [card('', 'Giá trị', null, VALUE?.query === query && VALUE.error ? el('p', { class: 'note bad', text: VALUE.error }) : nothing('Đang tải…'))];
    const { rows, totals, baseline } = VALUE, one = VALUE.project !== 'all', priced = one && Boolean(baseline), can = VALUE.canSet && one;
    const dur = ms => ms == null ? '–' : ms < 60000 ? (ms > 0 ? 'dưới 1 phút' : '0 phút') : span(Math.round(ms / 60000));
    const hrs = value => value == null ? '–' : `${value.toFixed(1)} giờ`;
    const num = value => value.toLocaleString('en-US', { maximumFractionDigits: 4 });
    const cash = value => value == null ? '–' : `${value.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${baseline.currency}`;
    const stamp = text => { const at = new Date(text); return `${pad(at.getDate())}/${pad(at.getMonth() + 1)} ${pad(at.getHours())}:${pad(at.getMinutes())}`; };
    // Ô tiết kiệm nói vì sao trống: chưa có baseline, hay thay đổi không được tính.
    const savings = row => !baseline ? Array(3).fill('Chưa có baseline') : !row.counted ? Array(3).fill(VALUE_WHY[row.reason] ?? '')
      : [row.fasterHours == null ? '' : hrs(row.fasterHours), hrs(row.savedHours), row.costMissing ? 'Thiếu chi phí' : cash(row.savedMoney)];
    const columns = [['Thay đổi'], ['Yêu cầu → MR', true], ['Worker chạy', true], ['Chờ người (tối đa)', true], ['Chi phí AI', true], ['Lần thử', true], ['Kiểm tra'],
      ...(one ? [['Nhanh hơn baseline', true], ['Giờ tiết kiệm', true], ['Tiền tiết kiệm', true]] : [])];
    return [
      el('div', { class: 'tiles' },
        stat('Thay đổi được tính', String(totals.counted), `Đã giao và kiểm tra Đạt · trên ${totals.changes} thay đổi`),
        stat('Yêu cầu → MR (trung vị)', totals.leadMedianMs == null ? 'Chưa có' : dur(totals.leadMedianMs), 'Của các thay đổi được tính'),
        stat('Chi phí AI', usd(totals.costUsd), `Của các thay đổi được tính · mọi thay đổi: ${usd(totals.costAllUsd)}`),
        stat('Chờ người (tối đa)', dur(totals.waitMs), 'Cộng trên các thay đổi được tính'),
        stat('Giao khi chưa kiểm', String(totals.overridden), 'Đã merge hoặc push khi chưa kiểm; không được tính'),
        priced && [
          stat('Nhanh hơn baseline (trung vị)', baseline.leadHours ? hrs(totals.fasterMedianHours) : '–', baseline.leadHours ? 'Giờ trên đồng hồ của baseline − Yêu cầu → MR' : 'Baseline chưa có giờ trên đồng hồ'),
          stat('Giờ tiết kiệm (tối thiểu, theo số đo)', hrs(totals.savedHours), 'Giờ người của baseline − Chờ người'),
          stat('Tiền tiết kiệm (theo số đo)', cash(totals.savedMoney), `Chưa gồm chi phí các lượt của Lead.${totals.moneyLeftOut ? ` ${totals.moneyLeftOut} thay đổi thiếu chi phí không được cộng.` : ''}`)
        ]),
      card('', `Thay đổi trong ${VALUE.days} ngày · ${rows.length}`, el('a', { class: 'btn', id: 'value-csv', href: `/api/value.csv?${query}`, download: '', text: 'Tải CSV' }),
        table(columns, rows.map(row => ({ cells: [
          two(row.title, `${row.kind === 'workflow' ? 'Workflow' : 'Run'} · ${projectOf(row.p)} · ${nameOf(row.m)} · yêu cầu ${stamp(row.requestedAt)}${row.requestedFrom === 'plan' ? ' (từ lúc duyệt plan)' : ''}`
            + ` · ${row.deliveredAt ? `giao ${stamp(row.deliveredAt)}` : VALUE_WHY[row.reason] ?? 'Chưa giao'}`),
          dur(row.leadMs), dur(row.workerMs), dur(row.waitMs), row.costMissing ? two('Thiếu chi phí', `đã biết ${usd(row.costUsd)}`) : usd(row.costUsd),
          `${row.tries} lần · ${row.steps} bước`, checkWords({ state: row.check, actions: row.actions }), ...(one ? savings(row) : [])
        ] })), 'Chưa có thay đổi nào trong phạm vi lọc này.')),
      card('c5', 'Baseline của dự án', can ? el('span', { class: 'acts' }, el('button', { class: 'btn', type: 'button', id: 'value-baseline', text: 'Đặt baseline', onclick: () => baselineForm() }),
        baseline && el('button', { class: 'btn danger', type: 'button', id: 'value-clear', text: 'Bỏ', title: 'Bỏ baseline của dự án', onclick: () => void clearBaseline() })) : null,
        !one ? el('p', { class: 'note', text: 'Chọn một dự án để xem tiết kiệm so với baseline.' })
          : baseline ? [el('dl', { class: 'kv' },
            el('dt', { text: 'Giờ người' }), el('dd', { text: `${num(baseline.hours)} giờ mỗi thay đổi` }),
            el('dt', { text: 'Giờ trên đồng hồ' }), el('dd', { text: baseline.leadHours ? `${num(baseline.leadHours)} giờ từ yêu cầu đến MR` : 'Chưa nhập' }),
            el('dt', { text: 'Giá một giờ' }), el('dd', { text: `${num(baseline.rate)} ${baseline.currency}` }),
            el('dt', { text: '1 USD bằng' }), el('dd', { text: `${num(baseline.usdRate)} ${baseline.currency}` }),
            el('dt', { text: 'Người đặt' }), el('dd', { text: `${baseline.by} · ${ago(mins(baseline.at))}` })),
          el('p', { class: 'sub', style: 'font-size:12px;margin:8px 0 0', text: 'Một baseline cho mọi thay đổi của dự án.' })]
            : el('p', { class: 'note', text: `Chưa có baseline. ${can ? 'Bấm Đặt baseline' : 'Admin hoặc Lead của dự án đặt baseline'}: số giờ người và số giờ trên đồng hồ một thay đổi mất trước khi có công cụ, giá một giờ người và tỷ giá. Một baseline cho mọi thay đổi của dự án.` })),
      card('c7', 'Cách tính', null, el('ul', { class: 'how' }, VALUE_HOW.map(text => el('li', { text }))))
    ];
  }],
  library: ['Thư viện', () => {
    if (!LIB) return [card('', 'Thư viện', null, nothing('Đang tải…'))];
    // Kệ dùng chung của workspace luôn hiện, kể cả khi đang lọc một dự án: máy của dự án nào cũng nhận nó.
    const common = LIB.shared, shelves = [...(common ? [common] : []), ...LIB.projects.filter(project => F.project === 'all' || F.project === project.id)];
    const each = pick => shelves.flatMap(shelf => pick(shelf).map(item => ({ ...item, p: shelf.id })));
    const skills = each(shelf => shelf.skills), notes = each(shelf => shelf.memory).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.time - a.time), docs = each(shelf => shelf.artifacts);
    const by = item => `${item.by} · ${ago(mins(item.updated))}`, isCommon = item => item.p === common?.id;
    const from = item => isCommon(item) ? el('span', { class: 'tag nw', title: `Mọi dự án của ${common.name} đều nhận`, text: 'Cả workspace' }) : el('span', { class: 'nw', text: projectOf(item.p) });
    const fromText = item => isCommon(item) ? `Cả workspace ${common.name}` : projectOf(item.p);
    // Admin và Lead đưa một mục của dự án lên dùng chung, hoặc bỏ một mục khỏi kệ dùng chung.
    // Mục của dự án đã có bản dùng chung: giống hệt thì chỉ ghi nhận, khác thì cho cập nhật bản dùng chung theo nó.
    const twin = (item, kind) => isCommon(item) || !common ? undefined : kind === 'skill' ? common.skills.find(other => other.name.toLowerCase() === item.name.toLowerCase())
      : kind === 'note' ? common.memory.find(other => other.id === item.id) : common.artifacts.find(other => other.name.toLowerCase() === item.name.toLowerCase());
    const same = (item, other, kind) => kind === 'skill' ? item.description === other.description && item.size === other.size && item.instructions === other.instructions
      : kind === 'note' ? item.text === other.text && item.pinned === other.pinned : item.hash === other.hash;
    const act = (item, kind, key) => !LIB.canShare ? null : twin(item, kind) && same(item, twin(item, kind), kind) ? el('span', { class: 'acts' }, el('span', { class: 'sub nw', style: 'font-size:12px', text: 'Đã dùng chung' })) : el('span', { class: 'acts' },
      isCommon(item) && kind === 'artifact' && el('button', { class: 'btn small', type: 'button', text: 'Sửa', onclick: event => { event.stopPropagation(); void editShared(item); } }),
      el('button', { class: `btn small nw ${isCommon(item) ? 'danger' : ''}`, type: 'button', text: isCommon(item) ? 'Bỏ' : twin(item, kind) ? 'Cập nhật bản chung' : 'Dùng chung', title: isCommon(item) ? 'Bỏ khỏi thư viện dùng chung của workspace' : 'Đưa lên thư viện dùng chung của workspace',
        onclick: event => { event.stopPropagation(); void share(isCommon(item) ? { remove: { kind, key } } : { add: { project: item.p, kind, key } }, isCommon(item) && `Bỏ “${kind === 'note' ? item.text.slice(0, 60) : key}” khỏi thư viện dùng chung? Máy của mọi dự án sẽ thôi nhận mục này.`); } }));
    const more = LIB.canShare ? [['', true]] : [];
    // Kho tri thức của workspace: danh mục đọc từ git, chỉ đường dẫn và tiêu đề. Tài liệu chỉ sửa trong git.
    const know = LIB.knowledge, knowCard = [];
    if (know) {
      // Địa chỉ kho chỉ thành liên kết khi là https: máy chủ đã lọc, trang kiểm lại. Tên máy chủ git quyết định dạng liên kết tới từng tệp.
      let repo = null;
      try { const url = new URL(know.remote ?? ''); if (url.protocol === 'https:') repo = url; } catch { /* Không phải địa chỉ: danh mục hiện không có liên kết. */ }
      const host = repo ? repo.hostname : '', blob = /(^|\.)github\.com$/.test(host) ? 'blob' : /(^|\.)gitlab\./.test(host) ? '-/blob' : '';
      const link = path => blob ? `${know.remote}/${blob}/${know.head}/${path.split('/').map(encodeURIComponent).join('/')}` : undefined;
      const folders = new Map();
      for (const doc of know.entries) {
        const top = doc.path.includes('/') ? doc.path.slice(0, doc.path.indexOf('/')) : '';
        folders.set(top, [...(folders.get(top) ?? []), doc]);
      }
      const row = doc => ({ cells: [two(doc.title, doc.path), doc.date ? el('span', { class: 'nw', text: ago(mins(Date.parse(doc.date))) }) : '–', el('span', { class: 'nw', text: bytes(doc.size) }),
        link(doc.path) ? el('a', { class: 'nw', href: link(doc.path), target: '_blank', rel: 'noopener noreferrer', text: 'Mở trên git' }) : el('code', { text: doc.commit ?? '' })] });
      const current = know.machines.filter(machine => machine.state === 'current').length;
      knowCard.push(card('', `Tri thức · ${know.total} tài liệu`,
        el('span', { class: 'acts' }, el('span', { class: 'sub nw', text: `${know.branch ? know.branch + ' · ' : ''}${know.head.slice(0, 8)} · ${know.by} · ${ago(mins(know.updated))}` }),
          repo && el('a', { class: 'btn small nw', href: know.remote, target: '_blank', rel: 'noopener noreferrer', title: know.remote, text: `Mở kho · ${repo.host}` }),
          LIB.canShare && el('button', { class: 'btn small danger', type: 'button', id: 'knowledge-forget', text: 'Bỏ danh mục', title: 'Bỏ danh mục khỏi trang này. Kho git không đổi; máy nào còn chọn kho sẽ gửi lại.',
            onclick: async () => { if (!confirm('Bỏ danh mục tri thức khỏi trang này? Kho git không đổi.')) return; try { await api('/api/library/knowledge/forget', {}); await loadLibrary(true); } catch (error) { alert(error.message); } } })),
        el('p', { class: 'note', id: 'knowledge-note', text: `Lead và mọi worker đọc kho này khi làm task${know.entry ? `, bắt đầu từ ${know.entry}` : ''}. Trang này chỉ giữ đường dẫn và tiêu đề; nội dung nằm trong git và chỉ sửa ở đó.`
          + (know.total > know.entries.length ? ` Đang hiện ${know.entries.length} trên ${know.total} tài liệu.` : '') }),
        know.machines.length > 0 && el('p', { class: 'sub', id: 'knowledge-machines', style: 'font-size:12px;margin:8px 0', text: `Máy: ${know.machines.map(machine => `${machine.label} ở ${machine.head.slice(0, 8)}${machine.state === 'current' ? '' : machine.state === 'behind' ? ' (cũ hơn)' : ' (nhánh khác)'}`).join(' · ')}`
          + (current < know.machines.length ? `. ${know.machines.length - current} máy chưa ở commit mới nhất.` : '') }),
        [...folders].sort((a, b) => b[1].length - a[1].length).map(([folder, docs]) => el('details', { class: 'fold', open: openFolders.has(folder),
          ontoggle: event => { if (event.currentTarget.open) openFolders.add(folder); else openFolders.delete(folder); } },
          el('summary', {}, el('span', { class: 't', text: folder ? `${folder}/` : 'Thư mục gốc' }), el('span', { class: 'sub', text: ` ${docs.length} tài liệu` })),
          table([['Tài liệu'], ['Sửa lần cuối', true], ['Cỡ', true], ['', true]], docs.map(row))))));
    }
    return [
      el('p', { class: 'banner', text: `Máy nào bật xdevAi.observe.library sẽ gửi skills, bộ nhớ Squad và tài liệu dự án lên đây, và tự nhận phần của đồng đội về. Mục gắn “Cả workspace” là của chung ${common?.name ?? 'workspace'}: máy của mọi dự án đều nhận.${LIB.canShare ? '' : ' Admin và Lead quản lý phần dùng chung.'}` }),
      card('c7', `Skills · ${skills.length}`, el('span', { class: 'sub', text: 'Worker và Lead nhận khi skill đang bật' }), table([['Skill'], ['Thuộc'], ['Cỡ', true], ['Cập nhật', true], ...more],
        skills.map(skill => ({ cells: [two(skill.name, skill.description || 'Chưa có mô tả'), from(skill), el('span', { class: 'nw', text: `${compact(skill.size)} ký tự` }), el('span', { class: 'nw', text: by(skill) }), ...(LIB.canShare ? [act(skill, 'skill', skill.name)] : [])],
          open: skill.instructions ? () => openText(skill.name, `Skill · ${fromText(skill)} · ${by(skill)}`, skill.instructions) : undefined })), 'Chưa có skill nào được gửi lên.')),
      card('c5', `Bộ nhớ Squad · ${notes.length}`, el('span', { class: 'sub', text: 'Ghi chú mọi agent nhận kèm task' }), notes.length ? el('div', { class: 'memo' }, notes.slice(0, 60).map(note => el('div', { class: `row ${note.pinned ? 'info' : ''}` },
        el('span', {}, note.text, el('span', { class: 's', text: `${fromText(note)} · ${note.source && note.source !== note.by ? `${note.source} · ` : ''}${by(note)}` })), note.pinned && el('span', { class: 'tag', text: 'Ghim' }), act(note, 'note', note.id)))) : nothing('Chưa có ghi chú nào được gửi lên.')),
      card('', `Tài liệu · ${docs.length}`, LIB.canShare ? el('button', { class: 'btn', type: 'button', id: 'shared-add', text: 'Thêm tài liệu dùng chung', onclick: () => sharedForm() }) : el('span', { class: 'sub', text: 'Artifact dùng chung: design, report, spec' }),
        table([['Tài liệu'], ['Thuộc'], ['Loại'], ['Bản', true], ['Cỡ', true], ['Cập nhật', true], ...more],
          docs.map(doc => ({ cells: [two(doc.name, doc.description || 'Chưa có mô tả'), from(doc), el('span', { class: 'tag', text: doc.kind }), `v${doc.version}`, `${compact(doc.size)} ký tự`, by(doc), ...(LIB.canShare ? [act(doc, 'artifact', doc.name)] : [])],
            open: S.me.details ? () => openRemote(doc.name, `Tài liệu · ${fromText(doc)} · ${by(doc)}`, `/api/artifact?project=${doc.p}&name=${encodeURIComponent(doc.name)}`, data => data.artifact.content) : undefined })),
          'Chưa có tài liệu nào. Tài liệu phân tích, thiết kế, quy ước dùng cho mọi dự án thì thêm ở đây; tài liệu của một dự án thì lưu thành artifact trong VS Code.')),
      ...knowCard
    ];
  }],
  archive: ['Lưu trữ', () => {
    const store = S.storage, keep = store.keep, lib = store.library ?? {};
    const kept = [
      ['Run và bước', `${store.runs} run`, months(keep.eventsDays)], ['Workflow', `${store.workflows} workflow`, months(keep.eventsDays)],
      ['Chi phí theo ngày', `${store.days} dòng`, months(keep.eventsDays)], ['Tài liệu giai đoạn', `${store.documents} tài liệu · ${bytes(store.documentBytes)}`, 'Không xoá'],
      ['Log của bước', `${store.logs} run · ${store.logLines} dòng`, months(keep.logDays)], ['Audit', `${store.audit} dòng`, months(keep.auditDays)],
      ['Thư viện', `${lib.skills ?? 0} skill · ${lib.notes ?? 0} ghi chú · ${lib.artifacts ?? 0} tài liệu`, 'Đến khi xoá ở VS Code hoặc ở Thư viện']
    ];
    const flows = S.workflows.filter(flow => pass(flow.p, flow.m));
    return [
      card('c7', `Đang lưu của ${S.me.workspace?.name ?? 'workspace'}`, store.bytes ? el('span', { class: 'sub', text: `Số liệu của cả máy chủ trên đĩa: ${bytes(store.bytes)}` }) : null, table([['Loại'], ['Đang có'], ['Giữ', true]], kept.map(cells => ({ cells })))),
      card('c5', 'Nhận gì, không nhận gì', null,
        el('p', { class: 'note', text: 'Luôn nhận: tên run, role, model, effort, trạng thái, token, chi phí, thời gian của từng bước, câu hỏi của bước đang chờ, phần trăm quota, audit.' }),
        el('p', { class: 'note', text: 'Chỉ khi máy bật riêng: log của bước đang chạy (file đọc, file sửa, lệnh), tài liệu giai đoạn, thư viện.' }),
        el('p', { class: 'note bad', text: 'Không bao giờ nhận: API key, dữ liệu đăng nhập, mã nguồn, diff, nội dung chat với AI.' })),
      card('', 'Tài liệu đã lưu theo workflow', el('span', { class: 'sub', text: S.me.details ? 'Bấm vào một workflow để đọc' : 'Vai trò Viewer không mở tài liệu' }), table([['Workflow'], ['Giai đoạn'], ['Tài liệu', true], ['Cỡ', true], ['Cập nhật', true]],
        flows.map(flow => ({ cells: [two(flow.title, `${flow.issue ? flow.issue + ' · ' : ''}${where(flow)}`), flow.stage >= flow.stages.length ? status('done') : flow.closed ? status('stopped') : `${flow.stage + 1}. ${flow.stages[flow.stage]}`,
          String(flow.docs.length), flow.docs.length ? bytes(flow.docs.reduce((sum, doc) => sum + doc.size, 0)) : '–', ago(mins(flow.updated))], open: flow.docs.length && S.me.details ? () => openFlow(flow) : undefined })), 'Chưa có workflow nào.'))
    ];
  }],
  audit: ['Audit', () => {
    const all = S.audit.filter(entry => (F.member === 'all' || F.member === entry.m) && mins(entry.t) <= F.range * 1440), filters = [['all', 'Tất cả'], ['mcp', 'MCP'], ['user', 'Người dùng'], ['team', 'Nhóm'], ['web', 'Web'], ['failed', 'Thất bại']];
    const list = all.filter(entry => auditFilter === 'all' || (auditFilter === 'failed' ? !entry.ok : entry.source === auditFilter));
    return [card('', `Audit trong ${F.range} ngày`, el('span', { class: 'seg' }, filters.map(([key, label]) => el('button', { type: 'button', 'aria-pressed': String(auditFilter === key), text: label, onclick: () => { auditFilter = key; render(); } }))),
      table([['Lúc'], ['Nguồn'], ['Hành động'], ['Ai'], ['Máy'], ['Kết quả']], list.slice(0, 400).map(entry => ({ cells: [ago(mins(entry.t)), el('span', { class: 'tag', text: entry.source }), el('code', { text: entry.action }), nameOf(entry.m), entry.machine,
        el('span', { class: 'st' }, icon(entry.ok ? 'good' : 'crit', entry.ok ? '✓' : '✕'), entry.ok ? 'Thành công' : entry.error || 'Thất bại')] }))),
      el('p', { class: 'sub', style: 'font-size:12px', text: 'Audit ghi theo máy, không theo dự án, nên bộ lọc dự án không áp dụng ở đây.' })), decisionCard()];
  }],
  admin: ['Quản trị', () => {
    if (!ADMIN) return [card('', 'Quản trị', null, nothing('Đang tải…'))];
    const projects = new Map(ADMIN.projects.map(project => [project.id, project.name])), names = new Map(ADMIN.users.map(item => [item.username, item.name]));
    const seen = item => item.projects === 'all' ? 'Tất cả' : item.projects.length ? item.projects.map(id => projects.get(id) ?? id).join(', ') : item.role === 'Member' ? 'Dự án máy mình gửi' : 'Chưa có';
    const button = (text, onclick, extra = '') => el('button', { class: `btn small ${extra}`, type: 'button', text, onclick });
    const space = ADMIN.workspace, roleOf = item => `${item.role}${item.owner ? ' · chủ máy chủ' : ''}`;
    return [
      card('', `Workspace · ${space.name}`, el('span', { class: 'acts' }, el('button', { class: 'btn', type: 'button', text: 'Đổi tên', onclick: () => spaceForm(space) }),
        ADMIN.owner && el('button', { class: 'btn', type: 'button', id: 'space-add', text: 'Tạo workspace', onclick: () => spaceForm() })),
        el('p', { class: 'note', text: 'Một workspace là một nhóm: người dùng, vai trò, máy, dự án và thư viện dùng chung đều riêng. Admin của workspace quản lý workspace mình và không thấy workspace khác. Dự án thuộc workspace của máy gửi nó lần đầu.' }),
        ADMIN.workspaces && table([['Workspace'], ['Người', true], ['Máy', true], ['Dự án', true], ['Tạo', true], ['', true]], ADMIN.workspaces.map(item => ({ cells: [item.id === space.id ? el('b', { text: `${item.name} · đang mở` }) : item.name,
          String(item.members), String(item.machines), String(item.projects), ago(mins(item.created)),
          el('span', { class: 'acts' }, item.id !== space.id && button('Mở', () => switchSpace(item.id).catch(() => undefined)), button('Đổi tên', () => spaceForm(item)),
            item.id !== space.id && !item.machines && !item.projects && button('Xoá', () => removeSpace(item), 'danger'))] })))),
      card('c7', `Người dùng của ${space.name}`, el('span', { class: 'acts' }, el('button', { class: 'btn', type: 'button', text: 'Thêm người dùng', onclick: () => userForm() }),
        el('button', { class: 'btn', type: 'button', id: 'member-add', text: 'Mời người đã có tài khoản', onclick: () => inviteForm() })), table([['Tên đăng nhập'], ['Vai trò'], ['Dự án được xem'], ['Đăng nhập cuối', true], ['', true]],
        ADMIN.users.map(item => ({ cells: [two(item.username, item.name), item.disabled ? el('span', { class: 'st' }, icon('idle', '■'), `${roleOf(item)} · đã khoá`) : roleOf(item), seen(item), item.lastLogin ? ago(mins(item.lastLogin)) : 'Chưa từng',
          el('span', { class: 'acts' }, button('Sửa', () => userForm(item)), item.username !== user.username && button('Xoá', () => removeUser(item), 'danger'))] })))),
      card('c5', 'Vai trò', null, table([['Vai trò'], ['Được làm gì']], [['Admin', 'Mọi dự án, người dùng, máy của workspace'], ['Lead', 'Mọi số liệu của các dự án được giao; quản lý thư viện dùng chung'], ['Member', 'Dự án máy mình gửi và dự án được giao'], ['Viewer', 'Tổng quan và chi phí; không mở log, tài liệu']].map(cells => ({ cells }))),
        el('p', { class: 'note', text: 'Vai trò tính theo từng workspace: một người có thể là Lead ở workspace này và Viewer ở workspace khác. Chủ máy chủ là Admin ở mọi workspace.' }),
        el('p', { class: 'note', text: 'Duyệt trên web, chỉ với máy đã bật “Approve on the web”: chủ máy duyệt mọi loại máy đó cho phép; Lead và Admin duyệt plan, bước và giai đoạn trên mọi máy của workspace. Merge, push và deploy dùng tài khoản git của chủ máy nên chỉ chủ máy duyệt. Viewer không duyệt.' })),
      card('', `Máy gửi dữ liệu vào ${space.name}`, el('button', { class: 'btn', type: 'button', text: 'Cấp token cho máy', onclick: () => machineForm() }), table([['Máy'], ['Chủ máy'], ['xDev AI'], ['Dự án gần nhất'], ['Lần gửi cuối', true], ['Trạng thái'], ['', true]],
        ADMIN.machines.map(machine => ({ cells: [el('code', { text: machine.label }), names.get(machine.owner) ?? machine.owner, machine.version || '–', machine.project ? projects.get(machine.project) ?? machine.project : '–', machine.last ? ago(mins(machine.last)) : 'Chưa từng',
          !machine.last ? el('span', { class: 'st' }, icon('idle', '·'), 'Chưa gửi') : mins(machine.last) > 1440 ? el('span', { class: 'st' }, icon('idle', '·'), 'Im lặng') : el('span', { class: 'st' }, icon('good', '✓'), 'Bình thường'),
          el('span', { class: 'acts' }, button('Thu hồi', () => removeMachine(machine), 'danger'))] })), 'Chưa cấp token cho máy nào.')),
      card('', `Dự án của ${space.name}`, el('span', { class: 'sub', text: 'Dự án tự hiện khi một máy của workspace gửi nó lần đầu' }), table([['Dự án'], ['Mã'], ['', true]],
        ADMIN.projects.map(project => ({ cells: [project.name, el('code', { text: project.id }), el('span', { class: 'acts' }, button('Xoá', () => removeProject(project), 'danger'))] })), 'Chưa có dự án nào.'))
    ];
  }]
};

/* ---------- Duyệt trên web ---------- */
/* Máy bật “Approve on the web” gửi những việc đang chờ người. Trang chỉ nhận lời cho đúng việc máy đã gửi; máy kiểm lại rồi mới làm. */
const OFFER_WORDS = { plan: ['Duyệt', 'Duyệt plan'], step: ['Chạy bước', 'Chạy bước kế'], stage: ['Duyệt', 'Duyệt giai đoạn'], merge: ['Merge', 'Merge run'], push: ['Push', 'Push run'], deploy: ['Deploy', 'Yêu cầu deploy'] };
/* Merge, push, deploy dùng tài khoản git của chủ máy: máy chủ hỏi lại mật khẩu khi lần nhập cuối đã hơn 10 phút. */
const STRONG = ['merge', 'push', 'deploy'];
const DECISION_WORDS = { waiting: ['Chờ máy nhận', 'info', '…'], taken: ['Máy đang làm', 'info', '▸'], done: ['Máy đã làm', 'good', '✓'], refused: ['Máy từ chối', 'crit', '✕'], expired: ['Hết hạn: máy không nhận trong 10 phút', 'idle', '·'] };
const offerList = () => (S.offers ?? []).filter(offer => pass(offer.p, offer.m));
/* Quyết định mới nhất cho một việc; quyết định bị từ chối hay hết hạn thì người đó duyệt lại được. */
const decisionOf = id => (S.decisions ?? []).find(item => item.offer === id);
const holding = id => ['waiting', 'taken', 'done'].includes(decisionOf(id)?.state);
const decisionState = item => { const [label, kind, glyph] = DECISION_WORDS[item.state] ?? DECISION_WORDS.waiting; return el('span', { class: 'st' }, icon(kind, glyph), label); };
const offerButton = offer => holding(offer.id) ? decisionState(decisionOf(offer.id))
  : el('button', { class: `btn small decide ${STRONG.includes(offer.kind) ? '' : 'primary'}`, type: 'button', 'data-offer': offer.id, text: OFFER_WORDS[offer.kind]?.[0] ?? offer.kind, onclick: event => { event.stopPropagation(); openOffer(offer); } });
function offerCard() {
  const list = offerList();
  if (!list.length) return null;
  return card('', `Chờ bạn duyệt · ${list.length}`, el('span', { class: 'sub', text: 'Máy kiểm lại rồi mới làm' }), el('div', { class: 'rows', id: 'offers' }, list.map(offer => el('div', { class: 'row todorow info' },
    icon('info', '!'), el('span', {}, `${OFFER_WORDS[offer.kind]?.[1] ?? offer.kind}: ${offer.title}`, el('span', { class: 's', text: `${projectOf(offer.p)} · máy ${offer.machine} của ${nameOf(offer.m)}` })), offerButton(offer)))));
}
/* Nút duyệt của một run, trong ngăn chi tiết run. */
function runOffers(run) {
  const list = (S.offers ?? []).filter(offer => offer.key === run.key);
  return list.length ? el('div', { class: 'acts', style: 'display:flex;gap:8px;flex-wrap:wrap' }, list.map(offerButton)) : null;
}
/* Nút duyệt của một workflow: bản nháp của giai đoạn, và plan đang chờ trên cùng máy, cùng dự án. */
function flowOffers(flow) {
  const list = (S.offers ?? []).filter(offer => offer.key === flow.key || (offer.kind === 'plan' && flow.planWaiting && offer.p === flow.p && offer.m === flow.m));
  return list.length ? el('div', { class: 'acts', style: 'display:flex;gap:8px;flex-wrap:wrap' }, list.map(offerButton)) : null;
}
/* Những gì người duyệt cần đọc, đúng như máy gửi: mọi chữ đặt bằng text. */
function offerFacts(offer) {
  const shown = offer.shown ?? {}, level = { stop: 'Chặn', warn: 'Lưu ý', note: 'Ghi chú' };
  return [
    el('dl', { class: 'kv' }, el('dt', { text: 'Việc' }), el('dd', { text: OFFER_WORDS[offer.kind]?.[1] ?? offer.kind }), el('dt', { text: 'Máy' }), el('dd', { text: `${offer.machine} · ${nameOf(offer.m)}` }),
      el('dt', { text: 'Dự án' }), el('dd', { text: projectOf(offer.p) }),
      shown.approver && [el('dt', { text: 'Ai duyệt từng bước' }), el('dd', { text: shown.approver })],
      shown.parallel && [el('dt', { text: 'Chạy' }), el('dd', { text: 'Song song, mỗi task một run' })],
      shown.step && [el('dt', { text: 'Bước' }), el('dd', { text: `${shown.step.index + 1}/${shown.step.count} · ${shown.step.role}${shown.step.title ? ` · ${shown.step.title}` : ''}${shown.step.model ? ` · ${shown.step.model}` : ''}` })],
      shown.target && [el('dt', { text: 'Nhánh đích' }), el('dd', {}, el('code', { text: shown.target }))],
      shown.title && [el('dt', { text: 'Tiêu đề merge request' }), el('dd', { text: shown.title })]),
    shown.tasks?.length > 0 && table([['Task'], ['Role'], ['Repo'], ['Model']], shown.tasks.map(task => ({ cells: [task.title || '–', task.role, task.repo ?? '–', task.model ?? '–'] }))),
    shown.tasks?.length > 0 && el('p', { class: 'sub', style: 'font-size:12px', text: 'Brief đầy đủ của từng task ở VS Code hoặc trong phiên của Lead; trang này chỉ nhận tiêu đề.' }),
    shown.checking && el('p', { class: 'note', text: 'Máy đang kiểm tra môi trường cho plan này; máy kiểm lại lần nữa khi duyệt.' }),
    shown.findings?.length > 0 && el('div', { class: 'note ask' }, el('b', { text: 'Kiểm tra môi trường' }), shown.findings.map(item => el('div', { text: `${level[item.level] ?? item.level}: ${item.text}` }))),
    shown.stage && [el('h3', { style: 'font-size:14px', text: `Bản nháp · ${shown.stage.name}` }), el('pre', { class: 'doc', tabindex: 0, text: shown.stage.draft })],
    shown.trees?.length > 0 && table([['Repo'], ['Nhánh'], ['File đổi', true]], shown.trees.map(tree => ({ cells: [tree.repo, el('code', { text: tree.branch }), String(tree.files)] }))),
    shown.deploys?.length > 0 && table([['Repo'], ['Từ'], ['Sang']], shown.deploys.map(item => ({ cells: [item.repo, el('code', { text: item.from }), item.to ? el('code', { text: item.to }) : 'deploy khi nhánh này đổi'] })))
  ].flat();
}
function offerStatus(id) {
  const item = decisionOf(id);
  if (!item) return [];
  return [el('p', { class: `note ${item.state === 'refused' ? 'bad' : ''}` }, decisionState(item), ` · ${item.byName} · ${ago(mins(item.t))}`, item.result?.message ? ` · ${item.result.message}` : '')];
}
function openOffer(offer) {
  const unchecked = offer.unchecked === true, strong = STRONG.includes(offer.kind), words = OFFER_WORDS[offer.kind] ?? [offer.kind, offer.kind];
  const message = el('p', { class: 'msg', role: 'alert' }), state = el('div', { id: 'offer-state' }, offerStatus(offer.id));
  const secret = strong ? el('input', { type: 'password', id: 'offer-password', autocomplete: 'current-password' }) : null;
  const actions = el('div', { style: 'display:flex;gap:8px' });
  const yes = el('button', { class: `btn ${unchecked ? 'danger' : 'primary'}`, type: 'button', id: 'offer-yes', text: unchecked ? `Vẫn ${words[0].toLowerCase()}` : words[1], onclick: async () => {
    message.textContent = '';
    yes.disabled = true;
    try {
      await api('/api/decide', { offer: offer.id, seal: offer.seal, ...(unchecked ? { unchecked: true } : {}), ...(secret?.value ? { password: secret.value } : {}) });
      actions.replaceChildren(el('button', { class: 'btn', type: 'button', text: 'Đóng', onclick: closeDrawer }));
      secret?.closest('label')?.remove();
      await refresh(true);
    } catch (error) {
      message.textContent = error.message;
      if (error.again && secret) { secret.value = ''; secret.focus(); }
    } finally {
      yes.disabled = false;
    }
  } });
  actions.append(yes, el('button', { class: 'btn', type: 'button', text: 'Huỷ', onclick: closeDrawer }));
  showDrawer(false, drawerHead(words[1], offer.title), offerFacts(offer),
    unchecked && el('div', { class: 'note bad', id: 'offer-unchecked' }, el('b', { text: offer.check?.state === 'failed' ? 'Kiểm tra của run này thất bại.' : 'Run này chưa được kiểm tra.' }),
      (offer.check?.reasons ?? []).map(reason => el('div', { text: reason })), el('div', { text: `Bấm “Vẫn ${words[0].toLowerCase()}” là bạn vẫn đi tiếp; máy ghi lại như khi bấm “${offer.kind === 'merge' ? 'Merge' : 'Push'} Anyway” trong VS Code.` })),
    el('p', { class: 'note', text: `Máy ${offer.machine} kiểm lại rồi mới làm, như nút trong VS Code: việc đã đổi sau khi bạn mở, đã quá 10 phút, hoặc máy không cho phép loại việc này thì máy từ chối.${strong ? ' Merge, push và deploy dùng tài khoản git của chủ máy.' : ''}` }),
    secret && el('label', { class: 'field' }, el('span', { text: 'Mật khẩu của bạn (cần khi lần nhập cuối đã hơn 10 phút)' }), secret),
    actions, message, state);
  shown = { offer: offer.id, state };
}
/* Bản ghi quyết định trên web, cho Admin và Lead: ai, việc gì, lúc nào, từ địa chỉ nào, máy trả lời gì. */
function decisionCard() {
  if (user.role !== 'Admin' && user.role !== 'Lead') return null;
  const list = (S.decisions ?? []).filter(item => (F.member === 'all' || F.member === item.m) && mins(item.t) <= F.range * 1440);
  return card('', `Quyết định trên web · ${list.length}`, el('span', { class: 'sub', text: 'Ai duyệt gì, lúc nào, từ đâu, và máy trả lời gì' }),
    table([['Lúc'], ['Ai'], ['Việc'], ['Máy'], ['Từ địa chỉ'], ['Kết quả']], list.slice(0, 400).map(item => ({ cells: [ago(mins(item.t)), two(item.byName, item.by),
      two(`${OFFER_WORDS[item.kind]?.[1] ?? item.kind}${item.unchecked ? ' · khi chưa kiểm' : ''}`, item.title), item.machine, el('code', { text: item.from ?? '–' }),
      el('span', {}, decisionState(item), item.result?.message ? ` · ${item.result.message}` : '')] })), 'Chưa có quyết định nào trên web trong phạm vi lọc này.'));
}

/* ---------- Ngăn bên: chi tiết run, log, tài liệu, biểu mẫu ---------- */
const drawer = $('#drawer');
let shown = null, logTimer = 0;
function showDrawer(wide, ...kids) {
  clearInterval(logTimer);
  drawer.className = wide ? 'wide' : '';
  drawer.replaceChildren(...kids.flat().filter(Boolean));
  drawer.hidden = false;
  $('button', drawer)?.focus();
}
function closeDrawer() { clearInterval(logTimer); shown = null; drawer.hidden = true; }
const drawerHead = (title, sub) => el('header', { style: 'display:flex;gap:10px;align-items:start' }, el('div', { style: 'margin-right:auto' }, el('h2', { text: title }), el('p', { class: 'sub', text: sub })), el('button', { class: 'btn', type: 'button', text: 'Đóng', onclick: closeDrawer }));
const CHECK_WORDS = { unchecked: 'Chưa kiểm', passed: 'Đạt', failed: 'Hỏng', overridden: 'Đã merge khi chưa kiểm' };
// An overridden run says what went ahead; an older extension does not send it.
const checkWords = check => {
  const done = check.state === 'overridden' ? check.actions ?? [] : [];
  if (done.includes('push')) return done.includes('merge') ? 'Đã merge và push khi chưa kiểm' : 'Đã push khi chưa kiểm';
  return CHECK_WORDS[check.state] ?? check.state;
};
/* Bản đã deploy của một kho: địa chỉ để mở, GitLab nói gì về lần deploy, và mã QR. Máy theo dõi yêu cầu merge, pipeline của nó,
   rồi mới gọi health: mã chỉ hiện ở trạng thái "up", tức là bản của run này đã lên môi trường (liveAt) và trả lời 2xx, để không ai
   quét một mã dẫn tới bản trước run này. Không có trạng thái (extension cũ) thì không biết bản nào đang chạy. Địa chỉ là của môi
   trường, có cả những gì khác đã merge vào đó. */
const web = value => typeof value === 'string' && /^https?:\/\//.test(value) ? value : '';
const outLink = (href, text) => el('a', { href, target: '_blank', rel: 'noopener noreferrer', text });
function deployState(deploy) {
  const request = web(deploy.mr), pipeline = deploy.pipeline ?? {}, health = deploy.health, live = Boolean(deploy.liveAt);
  // Chạy hay không chỉ có nghĩa sau khi bản này đã lên môi trường.
  const state = ['deployed', 'up', 'down'].includes(deploy.state) && !live ? 'unknown' : deploy.state;
  const words = (kind, ...kids) => el('div', { class: `deploy-state${kind ? ` ${kind}` : ''}` }, ...kids);
  const run = web(pipeline.url) && pipeline.status ? outLink(pipeline.url, `pipeline ${pipeline.status}`) : pipeline.status ? `pipeline ${pipeline.status}` : '';
  if (state === 'waiting') return words('', 'Chờ merge ', request ? outLink(request, 'yêu cầu deploy') : 'yêu cầu deploy');
  if (state === 'closed') return words('down', request ? outLink(request, 'Yêu cầu deploy') : 'Yêu cầu deploy', ' đã đóng, không merge');
  if (state === 'deploying') return words('', 'Đang deploy', run ? ' · ' : '', run);
  if (state === 'pipelineFailed') return words('down', web(pipeline.url) ? outLink(pipeline.url, 'Pipeline lỗi') : 'Pipeline lỗi', pipeline.status ? ` · ${pipeline.status}` : '');
  if (state === 'deployed') return words('', `Đã deploy · ${ago(mins(deploy.liveAt))}`);
  if ((state === 'up' || state === 'down') && health) {
    return words(state, `${state === 'up' ? 'Đang chạy' : 'Không trả lời'}${health.status ? ` · ${health.status}` : ''} · ${ago(mins(health.time))}`);
  }
  if (state === 'up' || state === 'down') return words(state, state === 'up' ? 'Đang chạy' : 'Không trả lời');
  return words('', 'Chưa biết bản nào đang chạy trên môi trường');
}
function deployFacts(deploy) {
  const page = web(deploy.open), live = Boolean(deploy.liveAt);
  // Một địa chỉ dài hơn mức một mã chứa được chỉ có link.
  const code = deploy.state === 'up' && live && page ? globalThis.QR?.svg(page) : null;
  code?.setAttribute('aria-label', `Mã QR của ${page}`);
  return el('div', { class: 'deploy' },
    el('div', { class: 'sub', text: `${deploy.repo} · ${deploy.to ? `${deploy.from} → ${deploy.to}` : deploy.from}` }),
    page ? outLink(page, page) : null, deployState(deploy),
    live && !deploy.pipeline && ['deployed', 'up', 'down'].includes(deploy.state) ? el('div', { class: 'sub', text: 'Không thấy pipeline: tính từ lúc merge' }) : null, code,
    page ? el('div', { class: 'sub' }, 'Địa chỉ của môi trường ', el('code', { text: deploy.to || deploy.from }), ': có cả các thay đổi khác đã merge vào đó.') : null);
}
function runFacts(run) {
  const flow = S.workflows.find(item => item.p === run.p && item.m === run.m && item.runs?.includes(run.id)), link = run.mr && /^https?:\/\//.test(run.mr);
  const deploys = Array.isArray(run.deploys) ? run.deploys : [];
  return [
    el('dl', { class: 'kv' }, el('dt', { text: 'Trạng thái' }), el('dd', {}, status(run.state), run.stale ? ' · máy im lặng' : ''), el('dt', { text: 'Bắt đầu' }), el('dd', { text: ago(mins(run.time)) }),
      run.finished && [el('dt', { text: 'Kết thúc' }), el('dd', { text: ago(mins(run.finished)) })], el('dt', { text: 'Máy' }), el('dd', { text: run.machine }),
      flow && [el('dt', { text: 'Workflow' }), el('dd', { text: `${flow.title}${flow.issue ? ` · ${flow.issue}` : ''}` })],
      run.branch && [el('dt', { text: 'Nhánh' }), el('dd', {}, el('code', { text: run.branch }))],
      el('dt', { text: 'Merge request' }), el('dd', {}, link ? el('a', { href: run.mr, target: '_blank', rel: 'noopener noreferrer', text: run.mr }) : 'Chưa có'),
      deploys.length > 0 && [el('dt', { text: 'Bản đã deploy' }), el('dd', {}, deploys.map(deployFacts))],
      run.verify && [el('dt', { text: 'Verify' }), el('dd', { text: `${run.verify.passed} đạt · ${run.verify.failed} hỏng · ${ago(mins(run.verify.time))}` })],
      run.check && [el('dt', { text: 'Kiểm tra' }), el('dd', {}, el('span', { text: checkWords(run.check) }), (run.check.reasons ?? []).map(reason => el('div', { class: 'sub', text: reason })))],
      el('dt', { text: 'Tổng' }), el('dd', { text: `${usd(run.cost)} · ${compact(run.tokens)} token` })),
    run.note && open(run) && el('p', { class: `note ${run.state === 'failed' ? 'bad' : 'ask'}` }, el('b', { text: run.state === 'failed' ? 'Lỗi: ' : 'Đang hỏi: ' }), run.note),
    table([['Bước'], ['Trạng thái'], ['Lần', true], ['Token', true], ['Chi phí', true], ['Phút', true]], run.steps.map((step, index) => ({ cells: [two(`${index + 1}. ${step.role}`, `${step.model} · ${step.effort}`), status(step.status),
      ...(step.tries ? [String(step.tries), compact(step.tokens), usd(step.cost), String(Math.round(step.ms / 60000))] : ['–', '–', '–', '–'])] })), 'Run này chưa có bước.')
  ];
}
function openRun(run) {
  const facts = el('div', { id: 'run-facts', style: 'display:grid;gap:14px' }, runFacts(run)), hasLog = S.me.details && run.lines > 0;
  const list = actLog([], true), state = el('p', { class: 'sub', style: 'font-size:12px' });
  showDrawer(hasLog, drawerHead(run.title, `${short(run.id)} · ${where(run)}`), facts,
    runOffers(run),
    hasLog ? [el('h3', { style: 'font-size:14px', text: 'Log của các bước' }), list, state] : S.me.details && el('p', { class: 'note', text: 'Chưa có log nào của run này. Máy gửi log khi bật xdevAi.observe.activity.' }),
    el('p', { class: 'note', text: 'Trả lời câu hỏi làm trên máy của chủ run, trong VS Code hoặc qua MCP. Nút duyệt chỉ hiện khi máy đó bật “Approve on the web” và bạn được duyệt việc ấy; máy kiểm lại rồi mới làm.' }));
  shown = { key: run.key, facts };
  if (!hasLog) return;
  let next = 0, busy = false, again = false;
  const load = async () => {
    if (shown?.key !== run.key) return;
    // Asked again while a request is out: one more request follows it, so no line waits for the next round.
    if (busy) return void (again = true);
    busy = true;
    try {
      const { data } = await api(`/api/log?run=${encodeURIComponent(run.key)}&after=${next}`), bottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
      list.append(...data.lines.map(logLine));
      next = data.next;
      // Follows the end of the log unless the reader scrolled up.
      if (data.lines.length && bottom) list.scrollTop = list.scrollHeight;
      state.textContent = data.working ? `Đang chạy · tự cập nhật · ${next} dòng` : `${next} dòng đã lưu`;
    } catch (error) {
      state.textContent = error.message;
    } finally {
      busy = false;
      if (again) { again = false; void load(); }
    }
  };
  shown.load = load;
  void load();
  logTimer = setInterval(load, 3000);
}
/* VS Code mở trang này với ?connect=MÃ: người đã đăng nhập cho phép máy đó gửi dữ liệu dưới tên mình. */
async function connectRequest() {
  const code = new URLSearchParams(location.search).get('connect');
  if (!code) return;
  history.replaceState(null, '', location.pathname);
  const message = el('p', { class: 'msg', role: 'alert' });
  let request;
  try {
    request = (await api(`/api/connect/request?code=${encodeURIComponent(code)}`)).data;
  } catch (error) {
    return showDrawer(false, drawerHead('Kết nối máy', 'Yêu cầu từ VS Code'), el('p', { class: 'note bad', text: error.message }));
  }
  // Máy gửi vào một workspace: chọn trong những workspace mà người này được gửi dữ liệu.
  const able = SPACES.filter(space => space.role !== 'Viewer'), into = el('select', { id: 'connect-space', 'aria-label': 'Workspace nhận dữ liệu' },
    able.map(space => el('option', { value: space.id, selected: space.id === SPACE, text: space.name })));
  const answer = allow => async () => {
    message.textContent = '';
    try {
      const { data } = await api(`/api/connect/answer?w=${into.value || SPACE}`, { code: request.code, allow });
      showDrawer(false, drawerHead(allow ? 'Đã cho phép máy này' : 'Đã từ chối', request.label), el('p', { class: 'note', text: allow
        ? `Quay lại VS Code để chọn dữ liệu sẽ gửi. Máy này gửi dưới tên bạn vào workspace ${data.workspace}; Admin của workspace thu hồi được trong Quản trị.` : 'Máy này không nhận được token.' }));
      if (allow && user.role === 'Admin') void reloadAdmin().catch(() => undefined);
    } catch (error) {
      message.textContent = error.message;
    }
  };
  showDrawer(false, drawerHead('Cho phép máy này kết nối?', `Yêu cầu từ VS Code · ${ago(mins(request.created))}`),
    el('dl', { class: 'kv' }, el('dt', { text: 'Máy' }), el('dd', {}, el('code', { text: request.label })), el('dt', { text: 'Mã' }), el('dd', {}, el('b', { id: 'connect-code', text: request.code })),
      el('dt', { text: 'Gửi dưới tên' }), el('dd', { text: `${user.name} (${user.username})` }), el('dt', { text: 'Vào workspace' }), el('dd', {}, able.length > 1 ? into : able[0]?.name ?? '')),
    el('p', { class: 'note ask', text: 'Chỉ cho phép khi chính bạn vừa chạy “Connect Operations Web” trong VS Code và mã ở đây trùng với mã VS Code đang hiện. Máy được cho phép sẽ gửi dữ liệu dưới tên bạn và đọc được thư viện của workspace đó.' }),
    el('div', { style: 'display:flex;gap:8px' }, el('button', { class: 'btn primary', type: 'button', id: 'connect-allow', text: 'Cho phép', onclick: answer(true) }), el('button', { class: 'btn', type: 'button', text: 'Từ chối', onclick: answer(false) })), message);
}
function openText(title, sub, text) {
  showDrawer(true, drawerHead(title, sub), el('pre', { class: 'doc', tabindex: 0, text }));
}
async function openRemote(title, sub, path, pick) {
  const body = el('pre', { class: 'doc', tabindex: 0, text: 'Đang tải…' });
  showDrawer(true, drawerHead(title, sub), body);
  try { body.textContent = pick((await api(path)).data); } catch (error) { body.textContent = error.message; }
}
function openFlow(flow) {
  const body = el('pre', { class: 'doc', tabindex: 0, text: 'Chọn một tài liệu ở trên.' });
  const pick = async doc => { body.textContent = 'Đang tải…'; try { body.textContent = (await api(`/api/document?workflow=${encodeURIComponent(flow.key)}&name=${encodeURIComponent(doc.name)}`)).data.text; } catch (error) { body.textContent = error.message; } };
  showDrawer(true, drawerHead(flow.title, `${flow.issue ? flow.issue + ' · ' : ''}${where(flow)}`), flowOffers(flow),
    el('div', { style: 'display:flex;flex-wrap:wrap;gap:6px' }, flow.docs.map(doc => el('button', { class: 'btn', type: 'button', text: `${doc.name} · ${bytes(doc.size)}`, onclick: () => pick(doc) }))), body);
  if (flow.docs[0]) void pick(flow.docs[0]);
}
/* Một biểu mẫu trong ngăn bên: gửi, báo lỗi tại chỗ. */
function form(title, sub, fields, label, submit) {
  const message = el('p', { class: 'msg', role: 'alert' }), node = el('form', { class: 'form', onsubmit: async event => {
    event.preventDefault();
    message.textContent = '';
    try { await submit(new FormData(node), node); } catch (error) { message.textContent = error.message; }
  } }, fields, el('button', { class: 'btn primary', type: 'submit', text: label }), message);
  showDrawer(false, drawerHead(title, sub), node);
  $('input,select', node)?.focus();
}
const field = (label, attrs) => el('label', { class: 'field' }, el('span', { text: label }), el('input', attrs));
const choice = (label, name, options, value) => el('label', { class: 'field' }, el('span', { text: label }), el('select', { name }, options.map(([key, text]) => el('option', { value: key, selected: key === value, text }))));
async function reloadAdmin() { ADMIN = (await api('/api/admin')).data; if (view === 'admin') render(); }
function userForm(item) {
  const picked = new Set(item && item.projects !== 'all' ? item.projects : []);
  // Tài khoản còn thuộc workspace khác: Admin ở đây chỉ đổi vai trò và dự án; tên, mật khẩu, khoá là việc của chủ máy chủ.
  const whole = !item || ADMIN.owner || (!item.owner && !item.elsewhere);
  const role = choice('Vai trò trong workspace này', 'role', [['Member', 'Member'], ['Lead', 'Lead'], ['Viewer', 'Viewer'], ['Admin', 'Admin']], item?.role ?? 'Member');
  const scope = choice('Dự án được xem', 'scope', [['all', 'Tất cả dự án'], ['some', 'Chỉ các dự án chọn dưới đây (Member luôn thấy dự án máy mình gửi)']], item ? (item.projects === 'all' ? 'all' : 'some') : 'some');
  // A new account starts with what its role usually sees, until the admin chooses otherwise.
  let chosen = Boolean(item);
  $('select', scope).addEventListener('change', () => { chosen = true; });
  $('select', role).addEventListener('change', event => { if (!chosen) $('select', scope).value = event.target.value === 'Member' ? 'some' : 'all'; });
  form(item ? `Sửa ${item.username}` : 'Thêm người dùng', item ? `${item.name} · ${ADMIN.workspace.name}` : `Người này đăng nhập bằng tên và mật khẩu dưới đây, và vào workspace ${ADMIN.workspace.name}`, [
    !item && field('Tên đăng nhập', { name: 'username', required: true, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' }),
    whole ? field('Tên hiển thị', { name: 'name', required: true, value: item?.name ?? '', autocomplete: 'off' }) : el('p', { class: 'note', text: 'Tài khoản này còn thuộc workspace khác. Ở đây bạn đổi vai trò và dự án; tên, mật khẩu và khoá tài khoản do chủ máy chủ đổi.' }),
    role, scope,
    ADMIN.projects.length ? el('div', { class: 'checks' }, ADMIN.projects.map(project => el('label', {}, el('input', { type: 'checkbox', name: 'project', value: project.id, checked: picked.has(project.id) }), project.name))) : null,
    whole && field(item ? 'Mật khẩu mới (để trống nếu giữ nguyên)' : 'Mật khẩu (từ 10 ký tự)', { name: 'password', type: 'password', minlength: 10, required: !item, autocomplete: 'new-password' }),
    ADMIN.owner && item?.username !== user.username && el('label', { style: 'display:flex;gap:8px;align-items:center;font-size:13px' }, el('input', { type: 'checkbox', name: 'owner', checked: item?.owner }), 'Chủ máy chủ: Admin ở mọi workspace, tạo và xoá workspace'),
    whole && item && item.username !== user.username && el('label', { style: 'display:flex;gap:8px;align-items:center;font-size:13px' }, el('input', { type: 'checkbox', name: 'disabled', checked: item.disabled }), 'Khoá tài khoản này')
  ], item ? 'Lưu' : 'Thêm', async data => {
    const body = { role: data.get('role'), projects: data.get('scope') === 'all' ? 'all' : data.getAll('project') };
    if (whole) body.name = data.get('name');
    if (data.get('password')) body.password = data.get('password');
    if (ADMIN.owner && item?.username !== user.username) body.owner = data.get('owner') === 'on';
    if (item) await api(`/api/admin/users/${encodeURIComponent(item.username)}`, { ...body, ...(whole && item.username !== user.username ? { disabled: data.get('disabled') === 'on' } : {}) }, 'PUT');
    else await api('/api/admin/users', { ...body, username: data.get('username') });
    closeDrawer();
    await reloadAdmin();
  });
}
/* Người đã có tài khoản ở workspace khác vào workspace này với vai trò riêng; mật khẩu giữ nguyên. */
function inviteForm() {
  form('Mời người đã có tài khoản', `Người này dùng tài khoản đang có để vào ${ADMIN.workspace.name}`, [
    field('Tên đăng nhập của người đó', { name: 'username', required: true, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' }),
    choice('Vai trò trong workspace này', 'role', [['Member', 'Member'], ['Lead', 'Lead'], ['Viewer', 'Viewer'], ['Admin', 'Admin']], 'Member'),
    el('p', { class: 'note', text: 'Member thấy dự án máy mình gửi; giao thêm dự án bằng nút Sửa sau khi mời.' })
  ], 'Mời', async data => {
    await api('/api/admin/users', { existing: true, username: data.get('username'), role: data.get('role') });
    closeDrawer();
    await reloadAdmin();
  });
}
async function removeUser(item) {
  if (!confirm(`Bỏ ${item.username} khỏi workspace ${ADMIN.workspace.name}? Token của các máy người này kết nối vào workspace bị thu hồi; dữ liệu đã gửi được giữ lại. Tài khoản không còn thuộc workspace nào thì bị xoá.`)) return;
  try { await api(`/api/admin/users/${encodeURIComponent(item.username)}`, undefined, 'DELETE'); await reloadAdmin(); } catch (error) { alert(error.message); }
}
function spaceForm(item) {
  form(item ? `Đổi tên ${item.name}` : 'Tạo workspace', item ? 'Tên hiện ở ô chọn workspace và trong VS Code' : 'Một nhóm mới với người dùng, máy, dự án và thư viện dùng chung riêng', [
    field('Tên workspace', { name: 'name', required: true, maxlength: 40, value: item?.name ?? '', autocomplete: 'off' }),
    !item && el('p', { class: 'note', text: 'Sau khi tạo, mở workspace đó để thêm người và kết nối máy. Một dự án chỉ thuộc một workspace: workspace của máy gửi nó lần đầu.' })
  ], item ? 'Lưu' : 'Tạo', async data => {
    await api(item ? `/api/admin/workspaces/${item.id}` : '/api/admin/workspaces', { name: data.get('name') }, item ? 'PUT' : 'POST');
    closeDrawer();
    await reloadSpaces();
    await reloadAdmin();
  });
}
async function removeProject(project) {
  if (!confirm(`Xoá dự án ${project.name} cùng mọi run, log, workflow, tài liệu, chi phí và thư viện của nó? Không khôi phục được. Máy nào còn gửi dự án này thì nó hiện lại với các run máy đó còn giữ.`)) return;
  try { await api(`/api/admin/projects/${project.id}`, undefined, 'DELETE'); await reloadAdmin(); await refresh(true); } catch (error) { alert(error.message); }
}
async function removeSpace(item) {
  if (!confirm(`Xoá workspace ${item.name}? Người chỉ thuộc workspace này mất tài khoản.`)) return;
  try { await api(`/api/admin/workspaces/${item.id}`, undefined, 'DELETE'); await reloadSpaces(); await reloadAdmin(); } catch (error) { alert(error.message); }
}
/* Thư viện dùng chung của workspace: Admin và Lead thêm tài liệu, đưa mục của dự án lên, hoặc bỏ đi. */
async function share(change, ask) {
  if (ask && !confirm(ask)) return;
  try { await api('/api/library/shared', change); await loadLibrary(true); } catch (error) { alert(error.message); }
}
function sharedForm(doc) {
  const content = el('textarea', { name: 'content', required: true, rows: 14, maxlength: 200000, spellcheck: 'false', style: 'font-family:var(--mono,monospace);font-size:12px' });
  content.value = doc?.content ?? '';
  const name = field('Tên tài liệu', { name: 'name', required: true, maxlength: 80, value: doc?.name ?? '', readOnly: Boolean(doc), autocomplete: 'off', placeholder: 'Quy ước review' });
  const kind = choice('Loại', 'kind', [['markdown', 'Markdown'], ['text', 'Văn bản'], ['html', 'HTML'], ['json', 'JSON']], doc?.kind ?? 'markdown');
  // Chọn một file thì nội dung của nó vào ô dưới; tên và loại lấy theo file nếu chưa nhập.
  const file = el('input', { type: 'file', accept: '.md,.markdown,.txt,.html,.htm,.json,text/*', onchange: async event => {
    const picked = event.target.files?.[0];
    if (!picked) return;
    content.value = await picked.text();
    const extension = picked.name.split('.').pop().toLowerCase();
    if (!doc && !$('input', name).value) $('input', name).value = picked.name.replace(/\.[^.]+$/, '').slice(0, 80);
    if (!doc) $('select', kind).value = { md: 'markdown', markdown: 'markdown', html: 'html', htm: 'html', json: 'json' }[extension] ?? 'text';
  } });
  form(doc ? `Sửa ${doc.name}` : 'Thêm tài liệu dùng chung', `Máy của mọi dự án trong ${LIB.shared.name} nhận tài liệu này${doc ? `; lưu là thành bản v${doc.version + 1}` : ''}`, [
    name, kind,
    field('Mô tả', { name: 'description', maxlength: 300, value: doc?.description ?? '', autocomplete: 'off' }),
    el('label', { class: 'field' }, el('span', { text: 'Lấy nội dung từ file (không bắt buộc)' }), file),
    el('label', { class: 'field' }, el('span', { text: 'Nội dung (tối đa 200.000 ký tự)' }), content),
    el('p', { class: 'note bad', text: 'Đừng đưa mật khẩu, API key hay dữ liệu cá nhân vào đây: mọi máy của workspace đều nhận.' })
  ], doc ? 'Lưu bản mới' : 'Thêm', async data => {
    await api('/api/library/shared', { document: { name: data.get('name'), kind: data.get('kind'), description: data.get('description'), content: data.get('content') } });
    closeDrawer();
    await loadLibrary(true);
  });
}
async function editShared(doc) {
  try { sharedForm((await api(`/api/artifact?project=${doc.p}&name=${encodeURIComponent(doc.name)}`)).data.artifact); } catch (error) { alert(error.message); }
}
function machineForm() {
  form('Cấp token cho máy', 'Mỗi máy một token. Dữ liệu máy gửi được ghi dưới tên chủ máy.', [
    field('Tên máy', { name: 'label', required: true, maxlength: 40, placeholder: 'AN-LAPTOP', autocomplete: 'off' }),
    choice('Chủ máy', 'owner', ADMIN.users.filter(item => !item.disabled).map(item => [item.username, `${item.name} (${item.username})`]), user.username)
  ], 'Cấp token', async data => {
    const { data: made } = await api('/api/admin/machines', { label: data.get('label'), owner: data.get('owner') });
    showDrawer(false, drawerHead(`Token của ${made.machine.label}`, 'Chỉ hiện một lần. Máy chủ không giữ token, chỉ giữ dấu vết của nó.'),
      el('p', { class: 'token', tabindex: 0, text: made.token }),
      el('button', { class: 'btn', type: 'button', text: 'Chép token', onclick: event => navigator.clipboard?.writeText(made.token).then(() => { event.target.textContent = 'Đã chép'; }, () => { event.target.textContent = 'Không chép được, hãy bôi đen và chép tay'; }) }),
      el('p', { class: 'note', text: `Trên máy đó, trong VS Code chạy “xDev AI: Connect Operations Web”, dán địa chỉ ${location.origin} rồi dán token này.` }));
    await reloadAdmin();
  });
}
async function removeMachine(machine) {
  if (!confirm(`Thu hồi token của máy ${machine.label}? Máy này không gửi được nữa; dữ liệu đã gửi được giữ lại.`)) return;
  try { await api(`/api/admin/machines/${encodeURIComponent(machine.id)}`, undefined, 'DELETE'); await reloadAdmin(); } catch (error) { alert(error.message); }
}
$('#password').addEventListener('click', () => form('Đổi mật khẩu', `${user.name} · ${user.username}`, [
  field('Mật khẩu hiện tại', { name: 'current', type: 'password', required: true, autocomplete: 'current-password' }),
  field('Mật khẩu mới (từ 10 ký tự)', { name: 'next', type: 'password', required: true, minlength: 10, autocomplete: 'new-password' })
], 'Đổi mật khẩu', async data => {
  await api('/api/password', { current: data.get('current'), next: data.get('next') });
  showDrawer(false, drawerHead('Đã đổi mật khẩu', 'Những nơi khác đang đăng nhập bằng tài khoản này phải đăng nhập lại.'));
}));
addEventListener('keydown', event => event.key === 'Escape' && closeDrawer());

/* ---------- Ứng dụng trên điện thoại, và thông báo ---------- */
/* Service worker giữ một trang báo mất mạng và hiện thông báo khi máy chủ đẩy tới. Tải trang không xin quyền nào. */
const PUSH_WORDS = [['plan', 'Plan chờ duyệt'], ['stage', 'Bản nháp của giai đoạn chờ duyệt'], ['question', 'Bước đang hỏi'], ['step', 'Run chờ chạy bước kế'], ['failed', 'Run lỗi'],
  ['merge', 'Merge chờ duyệt, trên máy của bạn'], ['push', 'Push chờ duyệt, trên máy của bạn'], ['deploy', 'Deploy chờ duyệt, trên máy của bạn']];
let installPrompt = null;
const worker = () => navigator.serviceWorker;
if (worker()) {
  worker().register('/sw.js').catch(() => undefined);
  // Bấm vào thông báo khi ứng dụng đang mở: service worker đưa trang tới việc ấy.
  worker().addEventListener('message', event => { if (user && typeof event.data?.open === 'string') void openRequest(new URL(event.data.open, location.origin).searchParams, false); });
}
// Trình duyệt mời cài trang thành ứng dụng: nút “Cài ứng dụng” trong menu thông báo dùng lời mời này.
addEventListener('beforeinstallprompt', event => { event.preventDefault(); installPrompt = event; });
const keyBytes = key => Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
/* Thông báo mở trang tại việc đang chờ: ?open=run/<id> hoặc ?open=flow/<id>, kèm ?w=<workspace> của việc ấy. Đọc một lần khi tải trang, như ?connect=. */
async function openRequest(params = new URLSearchParams(location.search), fromAddress = true) {
  const wanted = params.get('open'), space = params.get('w');
  if (!wanted && !space) return;
  if (fromAddress) history.replaceState(null, '', location.pathname);
  if (space && space !== SPACE && SPACES.some(item => item.id === space)) await switchSpace(space);
  if (!wanted) return;
  const [kind, ...rest] = wanted.split('/'), id = rest.join('/');
  const run = kind === 'run' && S.runs.find(item => item.id === id), flow = kind === 'flow' && S.workflows.find(item => item.id === id);
  if (run) return openRun(run);
  if (flow) return openFlow(flow);
  showDrawer(false, drawerHead('Không mở được việc này', wanted),
    el('p', { class: 'note bad', text: kind === 'run' || kind === 'flow' ? 'Không còn việc này, hoặc bạn không được xem.' : 'Đường dẫn không nêu run hay workflow nào.' }));
}
/* Menu thông báo: bật hoặc tắt trên máy này, các loại việc báo cho bạn, và cài ứng dụng. Trình duyệt chỉ được hỏi quyền khi người dùng bấm bật. */
async function openPush() {
  const message = el('p', { class: 'msg', role: 'alert', id: 'push-msg' });
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent), standalone = navigator.standalone === true || Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches);
  const able = Boolean(worker()) && 'PushManager' in window && 'Notification' in window;
  let info = { kinds: PUSH_WORDS.map(([kind]) => kind), devices: 0 }, subscription = null, hint = false;
  try { info = (await api('/api/push/key')).data; } catch (error) { message.textContent = error.message; }
  if (able) try { subscription = await (await worker().ready).pushManager.getSubscription(); } catch { subscription = null; }
  // Trên iPhone chưa thêm vào màn hình chính: nói cách thêm, một lần.
  if (ios && !standalone) try { hint = !localStorage.getItem('xdev-ops-ios-hint'); localStorage.setItem('xdev-ops-ios-hint', '1'); } catch { hint = true; }
  const turn = on => async () => {
    message.textContent = '';
    try {
      const registration = await worker().ready;
      if (on) {
        if (await Notification.requestPermission() !== 'granted') throw new Error('Trình duyệt chưa cho phép thông báo. Cho phép trong cài đặt của trình duyệt rồi bật lại.');
        const made = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(info.key) });
        await api('/api/push/subscribe', made.toJSON());
      } else {
        const current = await registration.pushManager.getSubscription();
        if (current) {
          await api('/api/push/subscribe', { endpoint: current.endpoint }, 'DELETE');
          await current.unsubscribe();
        }
      }
      await openPush();
    } catch (error) {
      message.textContent = error.message;
    }
  };
  const kinds = el('div', { class: 'checks', id: 'push-kinds' }, PUSH_WORDS.map(([kind, label]) => el('label', {}, el('input', { type: 'checkbox', value: kind, checked: info.kinds.includes(kind), onchange: async () => {
    message.textContent = '';
    try {
      await api('/api/push/kinds', { kinds: [...kinds.querySelectorAll('input:checked')].map(input => input.value) });
      message.textContent = 'Đã lưu.';
    } catch (error) {
      message.textContent = error.message;
    }
  } }), label)));
  showDrawer(false, drawerHead('Thông báo', `${user.name} · ${info.devices ? `${info.devices} máy nhận thông báo` : 'chưa máy nào nhận thông báo'}`),
    able ? el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' }, subscription
      ? el('button', { class: 'btn', type: 'button', id: 'push-off', text: 'Tắt thông báo trên máy này', onclick: turn(false) })
      : el('button', { class: 'btn primary', type: 'button', id: 'push-on', text: 'Bật thông báo trên máy này', onclick: turn(true) }))
      : el('p', { class: 'note', text: ios && !standalone ? 'Trên iPhone, thông báo chỉ có khi mở xDev AI từ màn hình chính (iOS 16.4 trở lên).' : 'Trình duyệt này không nhận được thông báo đẩy.' }),
    hint && el('p', { class: 'note ask', text: 'Cài lên iPhone: Chia sẻ → Thêm vào MH chính, rồi mở xDev AI từ màn hình chính.' }),
    el('h3', { style: 'font-size:14px', text: 'Báo cho bạn khi có' }), kinds,
    el('p', { class: 'sub', style: 'font-size:12px', text: 'Lời báo không mang nội dung của run qua dịch vụ đẩy: điện thoại hỏi máy chủ này việc gì đang chờ. Merge, push và deploy chỉ báo cho chủ máy.' }),
    installPrompt && el('button', { class: 'btn', type: 'button', id: 'install', text: 'Cài ứng dụng', onclick: async () => {
      const offered = installPrompt;
      installPrompt = null;
      await offered.prompt();
      closeDrawer();
    } }),
    message);
}
$('#notify').addEventListener('click', () => void openPush());

/* ---------- Khung ---------- */
function go(next) {
  view = next; closeDrawer(); render(); scrollTo(0, 0);
  if (next === 'library') void loadLibrary(true);
  if (next === 'admin') void reloadAdmin().catch(() => undefined);
  // Trang đã có số liệu của bộ lọc này thì hỏi lại; chưa có thì lúc vẽ đã hỏi.
  if (next === 'value' && VALUE?.query === valueQuery()) void loadValue(true);
}
function options(select, first, list) {
  const signature = JSON.stringify([first, list]);
  if (select.dataset.signature === signature) return;
  const value = select.value || 'all';
  select.dataset.signature = signature;
  select.replaceChildren(el('option', { value: 'all', text: first }), ...list.map(([key, label]) => el('option', { value: key, text: label })));
  select.value = list.some(([key]) => key === value) ? value : 'all';
}
function render() {
  if (!user) return;
  hideTip();
  options($('#f-project'), 'Mọi dự án được xem', S.projects.map(project => [project.id, project.name]));
  options($('#f-member'), 'Cả nhóm', S.members.map(member => [member.id, member.name]));
  F.project = $('#f-project').value; F.member = $('#f-member').value;
  $('#title').textContent = VIEWS[view][0];
  const waiting = attention().length, scope = SCOPE[view], running = S.runs.filter(run => open(run) && run.state === 'working').length;
  const badge = { overview: waiting && [waiting, 'Việc cần người xử lý'], monitor: running && [running, 'Task đang chạy'] };
  $('#nav').replaceChildren(...Object.entries(VIEWS).filter(([key]) => key !== 'admin' || user.role === 'Admin').map(([key, [label]]) =>
    el('button', { type: 'button', 'aria-current': key === view && 'page', onclick: () => go(key) }, label, badge[key] ? el('span', { class: 'count', text: String(badge[key][0]), title: badge[key][1] }) : null)));
  $('#range').replaceChildren(...[7, 14, 30].map(days => el('button', { type: 'button', 'aria-pressed': String(F.range === days), text: `${days} ngày`, onclick: () => { F.range = days; render(); } })));
  $('#range').hidden = Boolean(scope) && scope !== 'hero'; $('#f-project').hidden = scope === 'none'; $('#f-member').hidden = scope === 'none' || scope === 'project';
  const said = scope === 'none' ? 'Chỉ Admin thấy màn hình này.' : scope === 'hero' || scope === 'project' ? ''
    : `Phạm vi: ${scope ? '' : F.range + ' ngày · '}${F.project === 'all' ? 'mọi dự án được xem' : projectOf(F.project)} · ${F.member === 'all' ? 'cả nhóm' : nameOf(F.member)}.`;
  $('#main').replaceChildren(said ? el('p', { class: 'banner', text: said }) : '', ...VIEWS[view][1]().flat().filter(Boolean));
  if (shown && !drawer.hidden) {
    const run = S.runs.find(item => item.key === shown.key);
    if (run) shown.facts.replaceChildren(...runFacts(run).flat().filter(Boolean));
  }
  // Việc đang mở để duyệt: trạng thái của quyết định, như máy báo về.
  if (shown?.offer && !drawer.hidden) shown.state.replaceChildren(...offerStatus(shown.offer));
}
/* What changes on every answer is the server's clock; the page is drawn again only when something else did. */
const meaning = text => text.replace(/^\{"now":\d+,/, '{');
async function refresh(force) {
  lastPoll = Date.now();
  const { data, text } = await api('/api/state');
  lastOk = Date.now();
  const same = meaning(text) === stateText;
  if (same && !force) { S.now = data.now; fetchedAt = performance.now(); return; }
  stateText = meaning(text);
  // Máy chủ trả lời cho workspace người này còn được mở, với vai trò hiện tại: khác với trang đang nghĩ thì hỏi lại danh sách.
  const here = SPACES.find(space => space.id === SPACE), served = data.me.workspace;
  if (served && (served.id !== SPACE || served.name !== here?.name || data.me.role !== here?.role)) await reloadSpaces().catch(() => undefined);
  adopt(data);
  render();
}
async function loadLibrary(force) {
  if (!force && Date.now() - libAt < 30000) return;
  libAt = Date.now();
  try {
    const { data, text } = await api('/api/library');
    if (LIB?.text === text) return;
    LIB = { ...data, text };
    if (view === 'library') render();
  } catch { /* Shown as still loading; the next round tries again. */ }
}
/* Trang Giá trị: vì sao ô tiết kiệm trống, và cách tính từng con số. */
const VALUE_WHY = { active: 'Chưa xong', notDelivered: 'Chưa giao', unknownDelivery: 'Không rõ lúc giao', failed: 'Kiểm tra hỏng', unchecked: 'Chưa kiểm', overridden: 'Giao khi chưa kiểm' };
const VALUE_HOW = [
  'Một thay đổi là các run của một dự án và một người cùng thuộc một yêu cầu: cùng một workflow, cùng một plan chạy song song, hoặc đã gộp vào nhau. Run không thuộc gì là một thay đổi riêng. Thay đổi vào kỳ theo lúc giao; chưa giao thì theo lúc xong, rồi lúc bắt đầu.',
  'Lúc yêu cầu: lúc workflow bắt đầu; thay đổi không có workflow thì từ lúc duyệt plan. Lúc giao: lần merge hoặc push cuối cùng của các run cần giao, khi mọi worktree đã merge hoặc push sau lần commit cuối của run. Run đã gộp vào một run khác của thay đổi thì giao cùng run đó.',
  'Yêu cầu → MR = lúc giao − lúc yêu cầu, theo giờ và phút.',
  'Worker chạy = thời gian các bước của một run cộng lại, lấy run dài nhất.',
  'Chờ người (tối đa) = Yêu cầu → MR − Worker chạy, không dưới 0: mọi lúc giữa yêu cầu và lúc giao mà không worker nào của thay đổi làm việc. Các bước của một run chạy lần lượt, nên phép trừ đúng cho một run; nhiều run thì chỉ trừ run dài nhất, nên run chạy chồng nhau không làm thời gian chờ nhỏ đi.',
  'Mọi cửa duyệt nằm trong thời gian chờ: plan, bản nháp từng giai đoạn, lúc bắt đầu từng bước, câu hỏi của bước bị chặn, cảnh báo khi merge. Vì vậy đó là mức trên của thời gian thay đổi chờ một người, và thời gian ấy là mức trên của sự chú ý của người đó, không phải sự chú ý. Nó gồm cả các lượt của Lead, lệnh verify, dựng worktree, ban đêm, cuối tuần và lúc máy tắt. Thay đổi không có workflow tính từ lúc duyệt plan: viết yêu cầu và đọc plan không nằm trong đó. Việc một người làm trên thay đổi trong lúc worker chạy thì không đo được.',
  'Chi phí AI = tổng của các run, mỗi run lấy số lớn hơn giữa chi phí của run (gồm các lượt review của AI) và tổng chi phí các bước, theo USD. “Thiếu chi phí” khi một bước có token mà chi phí bằng 0.',
  'Lần thử = tổng số lần chạy các bước, kèm số bước đã chạy.',
  'Kiểm tra = trạng thái xấu nhất của các run cần giao, từ xấu đến tốt: Hỏng, Chưa kiểm, Giao khi chưa kiểm, Đạt. Run không có trạng thái kiểm tra tính là Chưa kiểm.',
  'Được tính: thay đổi đã giao và kiểm tra Đạt. Không tính: còn run đang chạy, chưa merge hoặc push, kiểm tra Hỏng hoặc Chưa kiểm, và Giao khi chưa kiểm: đã merge hoặc push khi chưa có gì kiểm tra.',
  'Nhanh hơn baseline = giờ trên đồng hồ của baseline − Yêu cầu → MR theo giờ. Cả hai là giờ trên đồng hồ, một bên nhập, một bên đo. Nên nêu con số này trước.',
  'Giờ tiết kiệm (tối thiểu, theo số đo) = giờ người của baseline − Chờ người (tối đa) theo giờ. Chờ người là mức trên của thời gian của người, nên đây là mức ít nhất thay đổi tiết kiệm được; thay đổi chờ qua đêm có thể dưới 0.',
  'Tiền tiết kiệm (theo số đo) = Giờ tiết kiệm × giá một giờ người − Chi phí AI × số tiền của 1 USD. Không tính cho thay đổi thiếu chi phí. Chưa gồm chi phí các lượt của Lead.',
  'Một baseline cho mọi thay đổi của dự án. Tổng là phép cộng thẳng trên các thay đổi được tính; số âm giữ nguyên.'
];
const valueQuery = () => `w=${SPACE}&days=${F.range}&project=${encodeURIComponent(F.project)}&member=${encodeURIComponent(F.member)}`;
/* Tải số liệu của bộ lọc đang chọn. Không ép thì không hỏi lại khi đang hỏi, hoặc khi số liệu chưa quá 30 giây. Chỉ câu trả lời mới nhất được dùng. */
async function loadValue(force) {
  const query = valueQuery();
  if (!force && (valueWant === query || (VALUE?.query === query && Date.now() - valueAt < 30000))) return;
  const ticket = ++valueSeq;
  valueWant = query; valueAt = Date.now();
  let next;
  try {
    const { data, text } = await api(`/api/value?${query}`);
    next = VALUE?.query === query && VALUE.text === text ? VALUE : { ...data, text, query };
  } catch (error) {
    if (error instanceof Unauthorized) return;
    // Một lần hỏi lỗi không xoá số liệu đang hiện của cùng bộ lọc.
    next = VALUE?.query === query && VALUE.rows ? VALUE : { query, error: error.message };
  } finally {
    if (ticket === valueSeq) valueWant = '';
  }
  if (ticket !== valueSeq || next === VALUE) return;
  VALUE = next;
  if (view === 'value') render();
}
/* Baseline của dự án: Admin hoặc Lead nhập. Máy chủ kiểm từng số và giữ người đặt, lúc đặt. */
function baselineForm() {
  const project = VALUE.project, now = VALUE.baseline;
  const number = (label, name, attrs) => field(label, { name, type: 'number', step: 'any', min: 0, autocomplete: 'off', value: now?.[name] ?? '', ...attrs });
  form(`Baseline của ${projectOf(project)}`, 'Một baseline cho mọi thay đổi của dự án. Lấy số từ hồ sơ công việc trước khi có công cụ, và nêu nguồn khi báo cáo.', [
    number('Giờ người một thay đổi mất trước khi có công cụ, từ yêu cầu đến merge request mở', 'hours', { required: true, max: 10000 }),
    number('Giờ trên đồng hồ từ yêu cầu đến merge request, kể cả đêm và cuối tuần (không bắt buộc)', 'leadHours', { max: 100000 }),
    number('Giá một giờ người', 'rate', { required: true, max: 1e9 }),
    field('Tiền tệ (ba chữ in hoa)', { name: 'currency', required: true, maxlength: 3, autocomplete: 'off', value: now?.currency ?? 'VND' }),
    number('1 USD bằng bao nhiêu đơn vị tiền này (USD là 1)', 'usdRate', { required: true, max: 1e6 }),
    el('p', { class: 'note', text: 'Mọi vai trò xem được các số này: con số mà đầu vào bị giấu thì không kiểm lại được. Baseline mới đổi tiết kiệm của mọi thay đổi; baseline cũ không được giữ.' })
  ], 'Lưu baseline', async data => {
    const read = name => String(data.get(name) ?? '').trim(), lead = read('leadHours');
    await api('/api/value/baseline', {
      project, hours: Number(read('hours')), ...(lead ? { leadHours: Number(lead) } : {}), rate: Number(read('rate')), currency: read('currency').toUpperCase(), usdRate: Number(read('usdRate'))
    }, 'PUT');
    closeDrawer();
    await loadValue(true);
  });
}
async function clearBaseline() {
  if (!confirm(`Bỏ baseline của ${projectOf(VALUE.project)}? Trang thôi tính tiết kiệm cho dự án này đến khi đặt lại.`)) return;
  try { await api('/api/value/baseline', { project: VALUE.project, clear: true }, 'PUT'); await loadValue(true); } catch (error) { alert(error.message); }
}
/* Máy chủ báo ngay khi có thay đổi (server-sent events). Không có đường báo này thì trang tự hỏi lại theo chu kỳ như trước. */
let stream = null, streamTried = 0, wake = 0;
const linked = () => stream?.readyState === 1;
function soon() {
  if (wake) return;
  // Nhiều thay đổi dồn dập chỉ thành một lần hỏi lại.
  wake = setTimeout(() => {
    wake = 0;
    if (!user) return;
    refresh().catch(() => undefined);
    void shown?.load?.();
    if (view === 'library') void loadLibrary(true);
    if (view === 'value') void loadValue(true);
  }, Math.max(0, 400 - (Date.now() - lastPoll)));
}
function listen() {
  if (stream || typeof EventSource !== 'function') return;
  streamTried = Date.now();
  stream = new EventSource(spaced('/api/events'));
  stream.onopen = () => { if (view === 'monitor') render(); };
  stream.onmessage = soon;
  // Trình duyệt tự nối lại khi rớt mạng; máy chủ từ chối hẳn thì đường này đóng và trang quay về hỏi theo chu kỳ.
  stream.onerror = () => { if (stream?.readyState === 2) stream = null; };
}
function unlisten() { stream?.close(); stream = null; clearTimeout(wake); wake = 0; }
function signedOut() {
  unlisten();
  user = undefined; S = EMPTY; stateText = ''; LIB = ADMIN = null; SPACES = []; SPACE = '';
  VALUE = null;
  closeDrawer();
  $('#app').hidden = true;
  void showLogin();
}
async function showLogin() {
  let setup = false;
  try { setup = (await api('/api/session')).data.setup; } catch { /* The form still shows; signing in reports the error. */ }
  $('#login').hidden = false;
  $('#login-form').hidden = setup; $('#setup-form').hidden = !setup;
  $(setup ? '#setup-form input' : '#user').focus();
}
/* Ô chọn workspace, đứng trước ô chọn dự án. Đổi workspace là đổi toàn bộ những gì trang hiển thị. */
const spaceSelect = el('select', { id: 'f-space', 'aria-label': 'Workspace', title: 'Workspace' });
$('#f-project').before(spaceSelect);
function openSpace(id) {
  SPACE = SPACES.some(space => space.id === id) ? id : SPACES[0]?.id ?? '';
  try { localStorage.setItem('xdev-ops-space', SPACE); } catch { /* Private mode: the choice lasts for this visit. */ }
  // Vai trò là vai trò trong workspace đang mở.
  user.role = SPACES.find(space => space.id === SPACE)?.role ?? user.role;
  spaceSelect.replaceChildren(...SPACES.map(space => el('option', { value: space.id, selected: space.id === SPACE, text: space.name })));
  spaceSelect.hidden = !SPACES.length;
  $('#who-role').textContent = user.owner ? 'Chủ máy chủ' : user.role;
}
async function switchSpace(id) {
  unlisten(); closeDrawer();
  openSpace(id);
  S = EMPTY; stateText = ''; LIB = ADMIN = null;
  VALUE = null;
  $('#f-project').value = 'all'; $('#f-member').value = 'all';
  await refresh(true);
  listen();
  go(view === 'admin' && user.role !== 'Admin' ? 'overview' : view);
}
spaceSelect.addEventListener('change', () => switchSpace(spaceSelect.value).catch(() => undefined));
async function reloadSpaces() {
  const { data } = await api('/api/session');
  SPACES = data.workspaces ?? [];
  openSpace(SPACE);
}
async function enter(data) {
  user = data.user; SPACES = data.workspaces ?? [];
  let wanted;
  try { wanted = localStorage.getItem('xdev-ops-space'); } catch { /* Opens the first workspace. */ }
  $('#who-name').textContent = user.name; $('#avatar').textContent = initials(user.name);
  openSpace(wanted);
  await refresh(true);
  $('#login').hidden = true; $('#app').hidden = false;
  const first =new URLSearchParams(location.search).get('view');
  if (first && VIEWS[first] && (first !== 'admin' || user.role === 'Admin')) go(first); else go('overview');
  listen();
  void connectRequest();
  void openRequest();
}
function signIn(formId, messageId, path, read) {
  $(formId).addEventListener('submit', async event => {
    event.preventDefault();
    $(messageId).textContent = '';
    try {
      const { data } = await api(path, read(new FormData(event.target)));
      event.target.reset();
      await enter(data);
    } catch (error) {
      $(messageId).textContent = error.message;
    }
  });
}
signIn('#login-form', '#login-msg', '/api/login', data => ({ username: data.get('username'), password: data.get('password') }));
signIn('#setup-form', '#setup-msg', '/api/setup', data => ({ code: data.get('code'), username: data.get('username'), name: data.get('name'), password: data.get('password') }));
$('#logout').addEventListener('click', async () => { await api('/api/logout', {}).catch(() => undefined); signedOut(); });
$('#f-project').addEventListener('change', render);
$('#f-member').addEventListener('change', render);
const THEMES = [['dark', 'tối'], ['light', 'sáng'], [null, 'theo máy']];
let theme = 0;
function setTheme(index) {
  theme = index;
  if (THEMES[theme][0]) document.documentElement.dataset.theme = THEMES[theme][0]; else delete document.documentElement.dataset.theme;
  $('#theme').textContent = `Giao diện: ${THEMES[theme][1]}`;
  try { localStorage.setItem('xdev-ops-theme', String(theme)); } catch { /* Private mode: the choice lasts for this visit. */ }
}
$('#theme').addEventListener('click', () => setTheme((theme + 1) % 3));
/* Đồng hồ, và hỏi lại máy chủ: vài giây một lần khi đang xem task chạy, thưa hơn ở các màn khác. */
setInterval(() => {
  if (!user) return;
  const now = new Date(), stale = Date.now() - lastOk > 30000;
  $('#clock').textContent = stale ? 'Mất kết nối với máy chủ' : `Trực tiếp · ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  $('#live').classList.toggle('offline', stale);
  $('#live').title = linked() ? 'Máy chủ báo ngay khi có thay đổi' : 'Trang tự hỏi lại máy chủ theo chu kỳ';
  if (!stream && Date.now() - streamTried > 30000) listen();
  if (document.hidden) return;
  // Khi máy chủ đang báo thay đổi, hỏi theo chu kỳ chỉ còn để phòng một tin bị lỡ.
  if (Date.now() - lastPoll >= (linked() ? 30000 : view === 'monitor' || shown ? 3000 : 10000)) refresh().catch(() => undefined);
  if (view === 'library') void loadLibrary();
  if (view === 'value') void loadValue();
}, 1000);
const query = new URLSearchParams(location.search);
let savedTheme = 0;
try { savedTheme = Number(localStorage.getItem('xdev-ops-theme')) || 0; } catch { /* Keeps the default. */ }
setTheme(query.get('theme') ? Math.max(0, THEMES.findIndex(([name]) => name === query.get('theme'))) : Math.min(2, Math.max(0, savedTheme)));
(async () => {
  try {
    const { data } = await api('/api/session');
    if (data.user) return await enter(data);
  } catch { /* Falls through to the sign-in form. */ }
  await showLogin();
})();
