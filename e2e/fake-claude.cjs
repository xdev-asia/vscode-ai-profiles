// Stands in for Claude Code in the extension host tests. As a headless worker (`-p`) it reads the prompt from
// standard input and reports like Claude Code does:
// - a task "Create NAME.md" creates that file, after a moment so that parallel runs overlap;
// - a task "Set NAME.md to WORD" writes WORD to that file, so two such tasks conflict;
// - a prompt with "merge" resolves the open merge by keeping both sides of each conflicting file;
// - a task with "Ask first" reports "blocked" with a question, and the answer creates ANSWER.md;
// - a task with "No usage for ACCOUNT-FOLDER" ends as Claude Code does when that account has reached its usage
//   limit; under any other account the rest of the task is done;
// - a prompt with "commit_convention" gets a "commit_message" that quotes it;
// - a task with "Report tests: TEXT" reports TEXT, to the end of the line, as what it says about its tests;
//   any other task reports nothing about tests.
// With XDEV_E2E_WORKER_LOG set, each headless run adds its arguments, folder, and prompt to that file.
// Without `-p` it is the interactive CLI: it prints a line and ends. With `--remote-control` it first writes its
// arguments to .fake-claude-remote.json in its folder, so the suite can check what the session was started with.
// With XDEV_E2E_TERMINAL_LOG set, each interactive start adds its arguments and folder to that file, and with
// XDEV_E2E_STAY the session stays open until its terminal closes, as a real session does.
// `--help` prints the options xDev AI looks for.
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { basename, join } = require('node:path');

if (process.argv.includes('--help')) {
  console.log('Usage: claude [options] [command] [prompt]\n  --remote-control [name]  Start an interactive session with Remote Control enabled\n'
    + '  --permission-mode <mode>  Permission mode to use for the session (choices: "acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan")');
  process.exit(0);
}
if (!process.argv.includes('-p')) {
  // A terminal session starts under a session id; other calls, such as `auth status`, are not sessions.
  const session = process.argv.includes('--session-id') || process.argv.includes('--resume');
  if (session && process.env.XDEV_E2E_TERMINAL_LOG) appendFileSync(process.env.XDEV_E2E_TERMINAL_LOG, `${JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() })}\n`);
  if (session && process.env.XDEV_E2E_STAY) {
    console.log('stand-in for Claude Code, open until the terminal closes');
    setInterval(() => undefined, 60_000);
    return;
  }
  if (process.argv.includes('--remote-control')) {
    writeFileSync(join(process.cwd(), '.fake-claude-remote.json'), JSON.stringify(process.argv.slice(2)));
    // A Remote Control session stays open until its terminal closes.
    console.log('stand-in for Claude Code with Remote Control');
    setInterval(() => undefined, 60_000);
    return;
  }
  console.log('stand-in for Claude Code');
  process.exit(0);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  let prompt = {};
  try {
    prompt = JSON.parse(input) ?? {};
  } catch {
    // Not a worker prompt; report without a file.
  }
  const task = String(prompt.task ?? '');
  // What this run was given, for the suite to check: the arguments, the folder, the prompt, and whether the
  // worktree setup command had run in api/ before the worker started.
  if (process.env.XDEV_E2E_WORKER_LOG) {
    appendFileSync(process.env.XDEV_E2E_WORKER_LOG, `${JSON.stringify({
      argv: process.argv.slice(2), cwd: process.cwd(), prompt, setupRan: existsSync(join(process.cwd(), 'api', '.setup-ran')),
      // The variable of a stand-in service, and whether its start command had run in the worktree before this worker.
      serviceUrl: process.env.E2E_SERVICE_URL, serviceUp: existsSync(join(process.cwd(), 'api', '.service-up')) || existsSync(join(process.cwd(), '.service-up')),
      // The instructions the worker was started with, as far as the file is readable.
      system: (file => { try { return file ? readFileSync(file, 'utf8') : ''; } catch { return ''; } })(process.argv[process.argv.indexOf('--append-system-prompt-file') + 1])
    })}\n`);
  }
  const emit = line => console.log(JSON.stringify(line));
  const report = (output, delay) => setTimeout(() => emit({
    type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0, num_turns: 1, session_id: `fake-${process.pid}`,
    structured_output: { files_changed: [], tests: '', memory: [], ...output }
  }), delay);
  const create = (file, content) => {
    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: join(process.cwd(), file) } }] } });
    writeFileSync(join(process.cwd(), file), `${content}\n`);
  };

  const limited = /No usage for ([\w-]+)/.exec(task)?.[1];
  if (limited && limited === basename(process.env.CLAUDE_CONFIG_DIR ?? '')) {
    emit({ type: 'result', subtype: 'success', is_error: true, total_cost_usd: 0, num_turns: 1, session_id: `fake-${process.pid}`, result: 'You\'ve hit your session limit · resets 3pm' });
    return;
  }
  if (prompt.merge) {
    const files = prompt.merge.conflicting_files ?? [];
    for (const file of files) {
      const path = join(process.cwd(), file);
      emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: path } }] } });
      writeFileSync(path, readFileSync(path, 'utf8').split('\n').filter(line => !/^(<{7}|={7}|>{7})/.test(line)).join('\n'));
    }
    report({ status: 'done', summary: `Resolved the conflicts in ${files.join(', ')} by keeping both sides.`, files_changed: files }, 300);
    return;
  }
  if (typeof prompt.answer === 'string') {
    create('ANSWER.md', prompt.answer);
    report({ status: 'done', summary: `Wrote the answer to ANSWER.md (continuing ${process.argv.includes('--resume') ? 'the earlier session' : 'in a new session'}).`, files_changed: ['ANSWER.md'] }, 300);
    return;
  }
  if (/Ask first/.test(task)) {
    report({ status: 'blocked', summary: 'I need one fact first.', question: 'What should ANSWER.md say?' }, 300);
    return;
  }
  const set = /Set ([\w.-]+\.md) to (\w+)/.exec(task);
  if (set) {
    create(set[1], set[2]);
    report({ status: 'done', summary: `Set ${set[1]} to ${set[2]}.`, files_changed: [set[1]] }, 300);
    return;
  }
  const file = /Create ([\w.-]+\.md)/.exec(task)?.[1];
  if (file) create(file, file);
  const summary = `${file ? `Created ${file}.` : 'Nothing to do.'}${prompt.taken_over ? ' Took the task over.' : ''}`;
  // With a commit convention in the prompt, the change gets a commit message in it.
  const commit = file && prompt.commit_convention ? { commit_message: `docs: add ${file}\n\nWritten per: ${prompt.commit_convention}` } : {};
  // What the worker says about its tests, when the task says what to say.
  const tests = /Report tests: ([^\r\n]+)/.exec(task)?.[1].trim();
  report({ status: 'done', summary, files_changed: file ? [file] : [], ...(tests ? { tests } : {}), ...commit }, Number(process.env.XDEV_E2E_WORK_MS ?? 3_000));
});
