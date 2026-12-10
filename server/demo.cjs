#!/usr/bin/env node
/**
 * The operations web with sample data, to look at it before connecting real machines:
 *
 *   node server/demo.cjs [--port 8788]
 *
 * It keeps its data in a temporary folder that is removed when it stops, listens on this machine only, and
 * sends everything the way the xDev AI extension does: over HTTP, with machine tokens. One sample step keeps
 * working, so the Monitor view shows a log that moves.
 */
const { mkdtempSync, rmSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createOps } = require('./ops-server.cjs');

const day = 86_400_000;
const port = Number(process.argv[process.argv.indexOf('--port') + 1]) || 8788;
const password = 'demo-password';
const projects = { shop: { id: '5a1f0c9e2b7d4e63', name: 'shop-api' }, web: { id: '9c3e7b1a4f2d8e05', name: 'web-portal' } };
const stages = ['Requirements', 'Design', 'Plan', 'Build', 'Verify', 'Release'];

async function main() {
  const dataDir = mkdtempSync(join(tmpdir(), 'xdev-ops-demo-'));
  const clock = { back: 13 * day };
  const now = () => Date.now() - clock.back;
  const ops = createOps({ dataDir, now, log: () => {} });
  const server = http.createServer(ops.handle);
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${port}`;

  await ops.createUser({ username: 'admin', name: 'Trần Minh', role: 'Admin', password });
  await ops.createUser({ username: 'linh', name: 'Nguyễn Linh', role: 'Member', password });
  await ops.createUser({ username: 'khoa', name: 'Lê Khoa', role: 'Member', password });
  await ops.createUser({ username: 'guest', name: 'Khách xem', role: 'Viewer', password });

  let cookie = '';
  const page = async (path, body, method) => {
    const response = await fetch(base + path, {
      method: method ?? (body ? 'POST' : 'GET'), headers: { 'X-Requested-With': 'xdev-ops', 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined
    });
    cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
    return response.json();
  };
  await page('/api/login', { username: 'admin', password });
  const machine = async (label, owner) => {
    const { token } = await page('/api/admin/machines', { label, owner });
    return async (path, body) => {
      const response = await fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
      return response.json();
    };
  };
  const machines = { duy: await machine('MINH-PC', 'admin'), linh: await machine('LINH-MBP', 'linh'), khoa: await machine('KHOA-PC', 'khoa') };

  const step = (role, model, effort, status, costUsd = 0, tokens = 0, minutes = 0, attempts = costUsd ? 1 : 0) => ({ role, model, effort, status, attempts, costUsd, tokens, ms: minutes * 60_000 });
  const run = (id, title, status, state, steps, extra = {}) => ({
    id, title, status, state, step: Math.max(0, steps.findIndex(item => item.status !== 'done')), startedAt: new Date(now() - (extra.ago ?? 50) * 60_000).toISOString(),
    ...(status === 'done' ? { finishedAt: new Date(now() - 5 * 60_000).toISOString() } : {}), branch: `xdev/squad/${id}`, steps, ...extra, ago: undefined
  });
  const picture = (project, runs, extra = {}) => ({ v: 1, extension: '0.38.0', project, planTasks: 0, runs, workflow: null, accounts: [], audit: [], ...extra });

  // Two weeks of finished work, a day at a time, so the cost chart has a history.
  const titles = ['Thêm phân trang cho /orders', 'Sửa lỗi làm tròn VAT', 'Tách service thanh toán', 'Cache danh mục sản phẩm', 'Bổ sung kiểm thử giỏ hàng', 'Nâng cấp Node 24', 'Trang hồ sơ người dùng',
    'Sửa lỗi đăng nhập SSO', 'Xuất báo cáo CSV', 'Tối ưu truy vấn tồn kho', 'Thêm webhook đơn hàng', 'Form đổi mật khẩu', 'Dọn cảnh báo ESLint'];
  for (let back = 13; back >= 1; back--) {
    clock.back = back * day;
    const weight = 0.6 + ((back * 7) % 5) / 4;
    const firstTry = back % 3 !== 0;
    // The Value page: the runs of the last nine days were sent by a version that says when each was pushed, with its
    // check; one waited a night for its plan to be read, and one was pushed before anything checked it. Older runs
    // have only their link, so the page cannot say when they were delivered.
    const delivered = back <= 9 ? {
      deliveredAt: new Date(now() - 2 * 60_000).toISOString(),
      check: back === 5 ? { state: 'overridden', reasons: ['No verify command ran on this run.'], actions: ['push'] } : { state: 'passed', reasons: [] }
    } : {};
    await machines.duy(`/api/ingest`, picture(projects.shop, [run(`d${back}`, titles[back % titles.length], 'done', 'done', [
      step('Implement', 'sonnet', 'medium', 'done', 1.35 * weight, 96_000 * weight, 14, firstTry ? 1 : 2),
      step('Review', 'opus', 'high', 'done', 0.58 * weight, 30_000 * weight, 5), step('Tests', 'haiku', 'low', 'done', 0.12 * weight, 22_000 * weight, 4)
    ], {
      ago: back === 4 ? 20 * 60 : 60 + back, ...(back === 5 ? {} : { verify: { at: new Date(now()).toISOString(), passed: 3, failed: 0 } }),
      mergeRequest: `https://git.example.com/shop/shop-api/-/merge_requests/${140 - back}`, ...delivered
    })]));
    if (back % 2) {
      await machines.linh('/api/ingest', picture(projects.web, [run(`l${back}`, titles[(back + 5) % titles.length], 'done', 'done', [
        step('Implement', 'sonnet', 'high', 'done', 0.95 * weight, 70_000 * weight, 11), step('Review', 'sonnet', 'medium', 'done', 0.31 * weight, 24_000 * weight, 4, back % 5 === 0 ? 2 : 1)
      ], { ago: 90 })]));
    }
    if (back % 3 === 1) {
      await machines.khoa('/api/ingest', picture(projects.shop, [run(`k${back}`, titles[(back + 9) % titles.length], 'done', 'done', [
        step('Implement', 'gpt-5.2-codex', 'high', 'done', 0.74 * weight, 64_000 * weight, 9), step('Tests', 'haiku', 'low', 'done', 0.09 * weight, 15_000 * weight, 3)
      ], { ago: 45 })]));
    }
  }

  // Today: a step that works, one that asks, one that failed, and a workflow in the Build stage.
  clock.back = 0;
  const calls = [
    ['read', 'src/orders/orders.controller.ts'], ['read', 'src/orders/orders.service.ts'], ['search', 'rg "healthz" src'], ['read', 'src/app.module.ts'],
    ['edit', 'src/health/health.controller.ts'], ['edit', 'src/health/health.module.ts'], ['edit', 'src/app.module.ts'], ['run', 'npm run lint'], ['edit', 'test/health.e2e-spec.ts'],
    ['run', 'npm test -- health'], ['failed', 'npm test -- health (1 failed)'], ['read', 'test/health.e2e-spec.ts'], ['edit', 'src/health/health.controller.ts'], ['run', 'npm test -- health'],
    ['read', 'docs/runbook.md'], ['edit', 'docs/runbook.md'], ['run', 'npm run build'], ['denied', 'git push origin HEAD'], ['read', 'package.json'], ['run', 'npm test']
  ];
  let since = now() - 6 * 60_000;
  let shown = 7;
  // Counts every call, so the step's cost only grows when its log starts again.
  let ticks = 7;
  const live = () => [{
    run: 'healthz', step: 0, role: 'Implement', since,
    counts: {
      reads: calls.slice(0, shown).filter(([kind]) => kind === 'read' || kind === 'search').length, edits: calls.slice(0, shown).filter(([kind]) => kind === 'edit').length,
      commands: calls.slice(0, shown).filter(([kind]) => kind === 'run').length, problems: calls.slice(0, shown).filter(([kind]) => kind === 'failed' || kind === 'denied').length
    },
    items: calls.slice(0, shown).map(([kind, text], index) => ({ n: index + 1, kind, text, time: Math.min(now(), since + (index + 1) * 40_000) }))
  }];
  const at = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
  const audit = [
    { at: at(240), source: 'user', action: 'workflow_approve_stage', ok: true }, { at: at(50), source: 'mcp', action: 'squad_approve_plan', ok: true },
    { at: at(14), source: 'mcp', action: 'squad_run_step', ok: true }, { at: at(9), source: 'mcp', action: 'squad_push', ok: false, error: 'Running Squad work is turned off.' }
  ];
  const duyToday = () => picture(projects.shop, [
    run('healthz', 'Thêm /healthz và readiness probe', 'active', 'working', [
      step('Implement', 'sonnet', 'medium', 'running', 0.62 + ticks * 0.03, 41_000 + ticks * 2_000, 6 + ticks / 3),
      step('Review', 'opus', 'high', 'pending'), step('Tests', 'haiku', 'low', 'pending')
    ], { ago: 14 }),
    run('refund', 'Hoàn tiền một phần cho đơn đã giao', 'active', 'blocked', [
      step('Implement', 'sonnet', 'high', 'done', 1.12, 83_000, 12), step('Review', 'opus', 'high', 'blocked', 0.21, 11_000, 2)
    ], { ago: 95, note: 'Hoàn tiền tính trên giá trước hay sau khuyến mãi? Spec chưa nói rõ.' })
  ], {
    planTasks: 0,
    workflow: { id: 'wf-ready', title: 'Readiness probe cho shop-api', stages, stage: 3, draft: false, planWaiting: false, startedAt: new Date(now() - 5 * 3_600_000).toISOString(), issue: '#128', runs: ['healthz'] },
    accounts: [
      { name: 'Claude Max (d…@example.com)', provider: 'Claude Code', plan: 'max', state: 'ok', windows: [{ label: '5h', usedPercent: 46 }, { label: '7d', usedPercent: 31 }] },
      { name: 'Claude Team 2', provider: 'Claude Code', plan: 'team', state: 'nearLimit', windows: [{ label: '5h', usedPercent: 93 }, { label: '7d', usedPercent: 64 }] }
    ],
    audit,
    live: live(),
    documents: [
      { workflow: 'wf-ready', name: 'Requirements', text: '# Yêu cầu\n\n- REQ-1: `GET /healthz` trả 200 khi tiến trình sống.\n- REQ-2: `GET /readyz` trả 503 khi chưa nối được cơ sở dữ liệu.\n- REQ-3: Hai đường dẫn không cần đăng nhập.' },
      { workflow: 'wf-ready', name: 'Design', text: '# Thiết kế\n\nThêm `HealthModule` với hai controller. `/readyz` gọi `SELECT 1` với thời hạn 500 ms.\n\n## Rủi ro\n\nProbe gọi quá dày có thể chiếm kết nối: dùng pool riêng 1 kết nối.' },
      { workflow: 'wf-ready', name: 'Plan', text: '# Kế hoạch\n\n1. Implement: T001 viết test thất bại cho /healthz → T002 controller → T003 /readyz.\n2. Review: đối chiếu REQ-1..3.\n3. Tests: chạy toàn bộ e2e.' }
    ]
  });
  await machines.duy('/api/ingest', duyToday());
  await machines.linh('/api/ingest', picture(projects.web, [
    run('profile', 'Trang hồ sơ: đổi ảnh đại diện', 'active', 'waiting', [step('Implement', 'sonnet', 'high', 'done', 0.88, 61_000, 10), step('Review', 'sonnet', 'medium', 'pending')], { ago: 40 }),
    run('sso', 'Sửa vòng lặp chuyển hướng SSO', 'active', 'failed', [step('Implement', 'sonnet', 'high', 'failed', 0.47, 33_000, 7, 2)], { ago: 130, note: 'Kiểm thử e2e thất bại 2 lần: callback trả 302 về /login.' })
  ], {
    planTasks: 3,
    accounts: [{ name: 'Claude Pro', provider: 'Claude Code', plan: 'pro', state: 'ok', windows: [{ label: '5h', usedPercent: 22 }, { label: '7d', usedPercent: 58 }] }],
    audit: [{ at: new Date(now() - 40 * 60_000).toISOString(), source: 'user', action: 'squad_run_step', ok: true }]
  }));
  await machines.khoa('/api/ingest', picture(projects.shop, [
    run('stock', 'Tối ưu truy vấn tồn kho', 'done', 'done', [step('Implement', 'gpt-5.2-codex', 'high', 'done', 0.81, 70_000, 9), step('Tests', 'haiku', 'low', 'done', 0.1, 16_000, 3)],
      {
        ago: 180, verify: { at: new Date(now() - 20 * 60_000).toISOString(), passed: 4, failed: 0 }, mergeRequest: 'https://git.example.com/shop/shop-api/-/merge_requests/141',
        deliveredAt: new Date(now() - 2 * 60_000).toISOString(), costUsd: 0.91, check: { state: 'passed', reasons: [] },
        // Deployed to dev, and it answers: the page shows the address with its QR code.
        deploys: [{
          repo: 'shop-api', from: 'dev', to: 'build-dev', mergeRequest: 'https://git.example.com/shop/shop-api/-/merge_requests/142', open: 'https://shop.dev.example.com', time: at(12),
          state: 'up', mergedAt: at(11), liveAt: at(10), pipeline: { status: 'success', url: 'https://git.example.com/shop/shop-api/-/pipelines/981' }, health: { status: 200, time: at(9) }
        }]
      })
  ], { accounts: [{ name: 'Codex Team', provider: 'Codex', plan: 'team', state: 'signIn', windows: [] }] }));

  await machines.duy('/api/machine/library', {
    v: 1, project: projects.shop,
    skills: { upsert: [
      { name: 'Tasks: Superpowers plan', description: 'Dùng cho sửa lỗi, refactor, hoặc thay đổi đã rõ thiết kế: các bước nhỏ, test trước.', instructions: 'Viết kế hoạch cho một worker chưa biết gì về codebase…\n\n1. Đọc code liên quan trước khi viết task.\n2. Mỗi bước là một việc vài phút: viết test thất bại → chạy → viết code → chạy lại.' },
      { name: 'Tasks: Spec Kit', description: 'Dùng khi công việc có spec (specs/<feature>/spec.md) hoặc là tính năng mới theo user story.', instructions: 'Spec là nguồn sự thật. Đọc spec.md, plan.md, tasks.md…\n\n1. Thứ tự: setup → nền tảng → từng user story (P1 trước) → hoàn thiện.\n2. Đánh số T001, T002; đánh dấu [P] và [US1].' },
      { name: 'Quy ước API', description: 'Áp dụng cho mọi endpoint mới.', instructions: 'Trả lỗi theo RFC 9457 (problem+json). Phân trang bằng cursor, không dùng offset.' }
    ] },
    memory: { upsert: [
      { id: 'note-pnpm', text: 'Dùng pnpm, không dùng npm; lockfile là pnpm-lock.yaml.', source: 'Trần Minh', pinned: true, time: Date.now() - 6 * day },
      { id: 'note-e2e', text: 'Test e2e cần Postgres 16 chạy ở cổng 5433 (docker compose up db-test).', source: 'Implement', pinned: false, time: Date.now() - 2 * day },
      { id: 'note-vat', text: 'VAT làm tròn theo từng dòng hàng, không theo tổng đơn.', source: 'Review', pinned: false, time: Date.now() - day }
    ] },
    artifacts: { upsert: [
      { name: 'Kiến trúc shop-api', kind: 'markdown', description: 'Các module và luồng dữ liệu chính', content: '# Kiến trúc shop-api\n\n- `orders`: đơn hàng và thanh toán\n- `catalog`: sản phẩm, tồn kho\n- `health`: liveness và readiness\n\nMọi module nói chuyện qua sự kiện trên hàng đợi nội bộ.' },
      { name: 'Runbook sự cố thanh toán', kind: 'markdown', description: 'Các bước khi cổng thanh toán lỗi', content: '# Runbook\n\n1. Kiểm tra `/readyz`.\n2. Bật chế độ thanh toán sau.\n3. Báo kênh #ops.' }
    ] }
  });

  // Two workspaces: the first holds everything above and shares a few things with all of its projects; the second starts with one person.
  // The sample days above moved the clock two weeks on, which ended the session.
  const [{ id: first }] = (await page('/api/login', { username: 'admin', password })).workspaces;
  await page(`/api/admin/workspaces/${first}`, { name: 'Nền tảng' }, 'PUT');
  // What a change of shop-api took before the tool, for the Value page: 6 person-hours, two days on the clock.
  await page('/api/value/baseline', { project: projects.shop.id, hours: 6, leadHours: 48, rate: 450_000, currency: 'VND', usdRate: 26_000 }, 'PUT');
  await page('/api/library/shared', { document: { name: 'Quy ước review', kind: 'markdown', description: 'Áp dụng cho mọi dự án của workspace',
    content: '# Quy ước review\n\n1. Mỗi merge request một việc.\n2. Có test cho hành vi mới.\n3. Không merge khi CI đỏ.' } });
  await page('/api/library/shared', { add: { project: projects.shop.id, kind: 'skill', key: 'Quy ước API' } });
  await page('/api/library/shared', { add: { project: projects.shop.id, kind: 'note', key: 'note-pnpm' } });
  const { workspace: mobile } = await page('/api/admin/workspaces', { name: 'Mobile' });
  await page(`/api/admin/users?w=${mobile.id}`, { username: 'an', name: 'Phạm An', role: 'Admin', password });
  await page(`/api/admin/users?w=${mobile.id}`, { existing: true, username: 'linh', role: 'Viewer' });

  // The working step goes on, a call every few seconds, and starts again when it has run through.
  const beat = setInterval(() => {
    if (shown >= calls.length) {
      since = now();
      shown = 0;
    }
    shown++;
    ticks++;
    machines.duy('/api/ingest', duyToday()).catch(() => {});
  }, 4_000);

  console.log(`xDev AI operations web, sample data: ${base}`);
  console.log(`Sign in as admin (owns the server), linh, khoa (Member), guest (Viewer), or an (Admin of the workspace Mobile). Password: ${password}`);
  console.log('Ctrl+C stops it and removes the sample data.');
  const stop = () => {
    clearInterval(beat);
    ops.close();
    server.close();
    server.closeAllConnections();
    rmSync(dataDir, { recursive: true, force: true });
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
