const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { powershellArguments, powershellQuote } = require('../dist/powershell.js');
const { launchArguments } = require('../dist/remote-review.js');

test('a PowerShell literal doubles every character PowerShell reads as a single quote', () => {
  assert.equal(powershellQuote('plain'), "'plain'");
  assert.equal(powershellQuote("reviewer's"), "'reviewer''s'");
  assert.equal(powershellQuote('project’s ‘x’ ‚y‛'), "'project’’s ‘‘x’’ ‚‚y‛‛'");
  assert.equal(powershellQuote('“kept” $env:X `n ; | &'), "'“kept” $env:X `n ; | &'", 'nothing else is special in a single-quoted string');
  assert.equal(powershellArguments(['a b', "c'd"]), "'a b' 'c''d'");
});

test('the Remote SDLC Review arguments reach a .cmd CLI through PowerShell unchanged', { skip: process.platform !== 'win32' }, () => {
  const work = mkdtempSync(join(tmpdir(), 'xdev-ps-'));
  try {
    const cli = join(work, 'claude.cmd');
    const out = join(work, 'argv.json');
    writeFileSync(join(work, 'argv.cjs'), 'require("node:fs").writeFileSync(process.env.XDEV_TEST_OUT, JSON.stringify(process.argv.slice(2)));');
    writeFileSync(cli, `@echo off\r\n"${process.execPath}" "${join(work, 'argv.cjs')}" %*\r\n`);
    for (const bypass of [false, true]) {
      const args = launchArguments('SDLC · project', bypass ? 'bypassPermissions' : 'manual', 'project', bypass);
      const result = spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoLogo', '-NoProfile', '-Command', `& $env:XDEV_AI_CLI_PATH ${powershellArguments(args)}; exit $LASTEXITCODE`],
        { cwd: work, env: { ...process.env, XDEV_AI_CLI_PATH: cli, XDEV_TEST_OUT: out }, encoding: 'utf8', timeout: 30_000 });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), args);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
