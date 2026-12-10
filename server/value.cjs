'use strict';
/**
 * The value page of the operations web: what each change took, as machines measured it, and what it saved against a
 * baseline that an Admin or a Lead entered for the project. A change is the runs of one request: a workflow with its
 * runs, the tasks of one parallel plan, or a run alone, each with the runs merged into one of its own. The page and the
 * CSV show what valueRows() returns and compute nothing. The extension works out the same measured figures for
 * xdev_workflow_metrics (`changeFigures()` in src/value.ts), and a test holds the two equal. Nothing here is an
 * estimate: a figure that cannot be measured is null, with the reason.
 */
const hourMs = 3_600_000;
const dayMs = 86_400_000;
/** Worst first: the check of a change is the worst check of the runs that need delivery. */
const CHECK_ORDER = ['failed', 'unchecked', 'overridden', 'passed'];
const CHECK_ACTIONS = ['merge', 'push'];
const CSV_HEADER = [
  'project', 'member', 'kind', 'id', 'title', 'requested_at', 'delivered_at', 'lead_minutes', 'worker_minutes', 'wait_minutes_max', 'cost_usd', 'tries', 'steps',
  'check', 'counted', 'reason', 'baseline_lead_hours', 'faster_hours', 'baseline_hours', 'rate', 'currency', 'usd_rate', 'saved_hours', 'saved_money'
];

const round = (value, places) => value === null || value === undefined ? null : Math.round(value * 10 ** places) / 10 ** places;
const iso = time => time === undefined ? null : new Date(time).toISOString();
function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** The runs of one project and one member, grouped into changes by the workflow that lists them, their parallel plan, and the run they went into. */
function changes(runs, workflows) {
  const parent = runs.map((_, index) => index);
  const find = index => parent[index] === index ? index : (parent[index] = find(parent[index]));
  const join = (one, other) => { parent[find(other)] = find(one); };
  const at = new Map(runs.map((run, index) => [run.id, index]));
  const plans = new Map();
  runs.forEach((run, index) => {
    if (run.batch) {
      if (plans.has(run.batch)) join(plans.get(run.batch), index);
      else plans.set(run.batch, index);
    }
    const into = run.combinedInto ? at.get(run.combinedInto) : undefined;
    if (into !== undefined) join(into, index);
  });
  // The oldest workflow first, so a run that two workflows list stays with the one that started first.
  const flows = [...workflows].sort((a, b) => (a.started ?? a.time) - (b.started ?? b.time));
  const listed = flows.map(flow => (flow.runs ?? []).map(id => at.get(id)).filter(index => index !== undefined));
  for (const indexes of listed) for (const index of indexes.slice(1)) join(indexes[0], index);
  const flowOf = new Map();
  flows.forEach((flow, position) => {
    const root = listed[position].length ? find(listed[position][0]) : undefined;
    if (root !== undefined && !flowOf.has(root)) flowOf.set(root, flow);
  });
  const groups = new Map();
  runs.forEach((run, index) => groups.set(find(index), [...(groups.get(find(index)) ?? []), run]));
  return [...groups].map(([root, group]) => ({ runs: group, workflow: flowOf.get(root) }));
}

/** The measured figures of one change: the same formulas as `changeFigures()` in src/value.ts, on what the server keeps of each run. */
function figures(group, workflow) {
  const runs = [...group].sort((a, b) => a.time - b.time), ids = new Set(runs.map(run => run.id)), first = runs[0];
  // A run that was merged into another run of this change is delivered with it.
  const due = runs.filter(run => run.branch && !(run.combinedInto && run.combinedInto !== run.id && ids.has(run.combinedInto)));
  const active = runs.some(run => run.status === 'active');
  // Only the time a machine sent: the time the server received a payload is never taken as a delivery.
  const delivered = !active && due.length && due.every(run => run.delivered !== undefined) ? Math.max(...due.map(run => run.delivered)) : undefined;
  // The start the machine sent for the workflow; one sent without it is timed from the plan, never from when the server first saw it.
  const requested = workflow?.started ?? first.time;
  const leadMs = delivered === undefined ? null : delivered - requested;
  const workerMs = Math.max(0, ...runs.map(run => run.steps.reduce((sum, step) => sum + step.ms, 0)));
  const check = due.length ? CHECK_ORDER[Math.min(...due.map(run => CHECK_ORDER.indexOf(run.check?.state ?? 'unchecked')))] : 'unchecked';
  // What an overridden change went ahead with, merge first; an older extension does not say.
  const actions = check === 'overridden' ? CHECK_ACTIONS.filter(action => due.some(run => run.check?.state === 'overridden' && run.check.actions?.includes(action))) : [];
  const missing = due.filter(run => run.delivered === undefined);
  const reason = active ? 'active'
    : !due.length ? 'notDelivered'
      : missing.length ? (missing.every(run => run.mr) ? 'unknownDelivery' : 'notDelivered')
        : check === 'passed' ? null : check;
  const steps = runs.flatMap(run => run.steps);
  return {
    kind: workflow ? 'workflow' : 'run', id: workflow?.id ?? first.id, title: workflow ? workflow.title : first.title, runs: runs.map(run => run.id),
    requestedAt: iso(requested), requestedFrom: workflow?.started !== undefined ? 'workflow' : 'plan', deliveredAt: iso(delivered),
    leadMs, workerMs, waitMs: leadMs === null ? null : Math.max(0, leadMs - workerMs),
    costUsd: round(runs.reduce((sum, run) => sum + Math.max(run.runCost ?? 0, run.steps.reduce((all, step) => all + step.cost, 0)), 0), 4),
    costMissing: steps.some(step => step.tokens > 0 && !(step.cost > 0)),
    tries: steps.reduce((sum, step) => sum + step.tries, 0), steps: steps.filter(step => step.tries || step.cost || step.tokens || step.ms).length,
    check, ...(actions.length ? { actions } : {}), counted: reason === null, reason
  };
}

/**
 * What a change saved against the project's baseline. Only a counted change has a saving, and only one project is
 * set against its baseline at a time. `saving` says why the cells are empty. Nothing is raised to 0.
 */
function saved(row, project, baseline) {
  const none = why => ({ fasterHours: null, savedHours: null, savedMoney: null, saving: why });
  if (project === 'all') return none('allProjects');
  if (!baseline) return none('noBaseline');
  if (!row.counted) return none(row.reason);
  const hours = baseline.hours - row.waitMs / hourMs;
  return {
    fasterHours: baseline.leadHours ? round(baseline.leadHours - row.leadMs / hourMs, 4) : null,
    savedHours: round(hours, 4),
    // Lead's own turns are on no run, so this cost is too low by them: the page says so.
    savedMoney: row.costMissing ? null : round(hours * baseline.rate - row.costUsd * baseline.usdRate, 2),
    saving: null
  };
}

/**
 * The rows and totals of the value page for runs and workflows a user may see. `baselines` maps a project id to its
 * baseline; `filter` is `{ days, project, member }`, where `all` means every project or member. A row is in the period
 * by its delivery time, else by its newest finish, else by its request. The newest request comes first.
 */
function valueRows(runs, workflows, baselines, filter, now) {
  const days = filter.days, project = filter.project ?? 'all', member = filter.member ?? 'all', from = now - days * dayMs;
  const pass = item => (project === 'all' || item.p === project) && (member === 'all' || item.m === member);
  const owners = new Map();
  const ownerOf = item => {
    const key = `${item.p}\n${item.m}`;
    if (!owners.has(key)) owners.set(key, { p: item.p, m: item.m, runs: [], workflows: [] });
    return owners.get(key);
  };
  for (const run of runs) if (pass(run)) ownerOf(run).runs.push(run);
  for (const workflow of workflows) if (pass(workflow) && owners.has(`${workflow.p}\n${workflow.m}`)) ownerOf(workflow).workflows.push(workflow);
  const baseline = project === 'all' ? null : baselines.get(project) ?? null;
  const rows = [];
  for (const owner of owners.values()) {
    for (const change of changes(owner.runs, owner.workflows)) {
      const row = figures(change.runs, change.workflow);
      const finished = Math.max(0, ...change.runs.map(run => run.finished ?? 0));
      const at = row.deliveredAt ? Date.parse(row.deliveredAt) : finished || Date.parse(row.requestedAt);
      if (at < from) continue;
      rows.push({ key: `${owner.p}/${owner.m}/${row.id}`, p: owner.p, m: owner.m, ...row, ...saved(row, project, baseline) });
    }
  }
  rows.sort((a, b) => Date.parse(b.requestedAt) - Date.parse(a.requestedAt) || a.key.localeCompare(b.key));
  const counted = rows.filter(row => row.counted), sum = (list, pick) => list.reduce((total, row) => total + pick(row), 0);
  const priced = project !== 'all' && Boolean(baseline), money = counted.filter(row => row.savedMoney !== null);
  const lead = median(counted.map(row => row.leadMs));
  return {
    days, project, member, baseline, rows,
    // Plain sums and medians over the counted rows, as they are.
    totals: {
      changes: rows.length, counted: counted.length, overridden: rows.filter(row => row.reason === 'overridden').length,
      leadMedianMs: lead === null ? null : Math.round(lead), waitMs: counted.length ? sum(counted, row => row.waitMs) : null,
      costUsd: round(sum(counted, row => row.costUsd), 4), costAllUsd: round(sum(rows, row => row.costUsd), 4),
      fasterMedianHours: priced ? round(median(counted.filter(row => row.fasterHours !== null).map(row => row.fasterHours)), 4) : null,
      savedHours: priced ? round(sum(counted, row => row.savedHours), 4) : null,
      savedMoney: priced ? round(sum(money, row => row.savedMoney), 2) : null,
      moneyLeftOut: priced ? counted.length - money.length : 0
    }
  };
}

/**
 * The rows as CSV, one line per change, times in UTC. Text a machine sent that starts like a formula gets a leading
 * apostrophe, so a spreadsheet shows it instead of running it. `rows` carry `project` and `member` as names.
 */
function valueCsv(rows, baseline) {
  const text = value => {
    const plain = String(value ?? ''), safe = /^[=+\-@\t\r]/.test(plain) ? `'${plain}` : plain;
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const number = value => value === null || value === undefined ? '' : String(value);
  const minutes = ms => ms === null ? '' : String(round(ms / 60_000, 2));
  const lines = rows.map(row => [
    text(row.project), text(row.member), row.kind, text(row.id), text(row.title), row.requestedAt, row.deliveredAt ?? '',
    minutes(row.leadMs), minutes(row.workerMs), minutes(row.waitMs), number(row.costUsd), number(row.tries), number(row.steps), row.check,
    row.counted ? 'yes' : 'no', row.reason ?? '',
    number(baseline?.leadHours), number(row.fasterHours), number(baseline?.hours), number(baseline?.rate), baseline?.currency ?? '', number(baseline?.usdRate),
    number(row.savedHours), number(row.savedMoney)
  ].join(','));
  // The byte order mark lets a spreadsheet read the names and titles as UTF-8.
  return `﻿${[CSV_HEADER.join(','), ...lines].join('\r\n')}\r\n`;
}

/** Checks a baseline typed on the page. Returns `{ baseline }`, or `{ error }` with what to type. */
function readBaseline(input) {
  const within = (value, low, high, above) => typeof value === 'number' && Number.isFinite(value) && (above ? value > low : value >= low) && value <= high;
  const lead = input.leadHours;
  if (!within(input.hours, 0, 10_000, true)) return { error: 'Giờ người mỗi thay đổi phải lớn hơn 0 và không quá 10.000.' };
  if (lead !== undefined && lead !== null && !within(lead, 0, 100_000, true)) return { error: 'Giờ trên đồng hồ phải lớn hơn 0 và không quá 100.000, hoặc để trống.' };
  if (!within(input.rate, 0, 1e9)) return { error: 'Giá một giờ người từ 0 đến 1.000.000.000.' };
  if (typeof input.currency !== 'string' || !/^[A-Z]{3}$/.test(input.currency)) return { error: 'Tiền tệ là ba chữ in hoa, như VND hoặc USD.' };
  if (!within(input.usdRate, 0, 1e6, true) || (input.currency === 'USD' && input.usdRate !== 1)) {
    return { error: '1 USD bằng bao nhiêu đơn vị tiền này: lớn hơn 0 và không quá 1.000.000; với USD là 1.' };
  }
  return { baseline: { hours: input.hours, ...(lead !== undefined && lead !== null ? { leadHours: lead } : {}), rate: input.rate, currency: input.currency, usdRate: input.usdRate } };
}

module.exports = { valueRows, valueCsv, readBaseline, CSV_HEADER };
