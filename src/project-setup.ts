import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The project settings the Squad view's Project tab edits in place, written to the workspace's
 * .vscode/settings.json so the whole team shares them. Kept free of the VS Code API so tests can check every field.
 */
export type SetupFieldType = 'text' | 'list' | 'enum' | 'boolean' | 'number' | 'pairs';

export interface SetupField {
  /** The full setting key, such as `xdevAi.sdlc.verifyCommands`. */
  key: string;
  group: string;
  label: string;
  type: SetupFieldType;
  options?: readonly string[];
  /** For `pairs`: the values a name may get; any model name when absent. */
  values?: readonly string[];
  min?: number;
  max?: number;
  help: string;
}

export const setupGroups = ['SDLC checks', 'GitLab and GitHub', 'Approvals', 'Team board', 'Workers'] as const;

export const setupFields: readonly SetupField[] = [
  { key: 'xdevAi.sdlc.verifyCommands', group: 'SDLC checks', label: 'Verify commands', type: 'list', help: 'Run in each worktree by the Verify stage. Every one must pass to approve.' },
  { key: 'xdevAi.sdlc.checkTimeoutMinutes', group: 'SDLC checks', label: 'Check timeout (minutes)', type: 'number', min: 1, max: 240, help: 'How long one Verify command may run.' },
  { key: 'xdevAi.squad.workerAllowedCommands', group: 'SDLC checks', label: 'Commands workers may run', type: 'list', help: 'Command prefixes Implement and Tests workers run without asking.' },
  { key: 'xdevAi.squad.baseBranch', group: 'GitLab and GitHub', label: 'Worktrees start from', type: 'text', help: 'For example origin/develop. Empty: the branch your checkout is on.' },
  { key: 'xdevAi.squad.mergeRequests', group: 'GitLab and GitHub', label: 'Push & MR', type: 'enum', options: ['auto', 'gitlab', 'push'], help: 'gitlab opens a merge request with push options, without an API token.' },
  { key: 'xdevAi.squad.mergeRequestTarget', group: 'GitLab and GitHub', label: 'Merge request target', type: 'text', help: 'The branch merge requests go into. Empty: the remote default branch.' },
  { key: 'xdevAi.sdlc.gitlabCli', group: 'GitLab and GitHub', label: 'GitLab CLI', type: 'text', help: 'Reads and comments on GitLab issues. Sign in with glab auth login.' },
  { key: 'xdevAi.sdlc.issueComments', group: 'GitLab and GitHub', label: 'Comment on the issue', type: 'boolean', help: 'A summary on Release, and the merge request link.' },
  { key: 'xdevAi.sdlc.closeIssueOnMerge', group: 'GitLab and GitHub', label: 'Close the issue on merge', type: 'boolean', help: 'The release commit says "Closes #N".' },
  { key: 'xdevAi.squad.planApproval', group: 'Approvals', label: 'Lead\'s plans', type: 'enum', options: ['manual', 'auto'], help: 'manual waits for you to approve each plan.' },
  { key: 'xdevAi.squad.approver', group: 'Approvals', label: 'Steps approved by', type: 'enum', options: ['human', 'ai+human', 'ai'], help: 'Who approves each worker step of a new run.' },
  { key: 'xdevAi.squad.onUsageLimit', group: 'Approvals', label: 'At an account\'s usage limit', type: 'enum', options: ['stop', 'switch'], help: 'stop keeps each step on its own account.' },
  { key: 'xdevAi.squad.team.enabled', group: 'Team board', label: 'Share the Squad Board', type: 'boolean', help: 'On the team branch of this repository. You are asked before anything is shared.' },
  { key: 'xdevAi.squad.team.branch', group: 'Team board', label: 'Team branch', type: 'text', help: 'Must accept pushes from members (not a protected branch for Developers).' },
  { key: 'xdevAi.squad.team.syncSeconds', group: 'Team board', label: 'Sync every (seconds)', type: 'number', min: 15, max: 3600, help: 'How often teammates\' boards are fetched.' },
  { key: 'xdevAi.squad.team.teammateApprovals', group: 'Team board', label: 'Teammates\' requests', type: 'enum', options: ['ask', 'apply', 'ignore'], help: 'ask: you accept each approval or answer first.' },
  { key: 'xdevAi.squad.workerBudgetUsd', group: 'Workers', label: 'Budget per step (USD)', type: 'number', min: 0, max: 1000, help: 'A Claude Code worker step stops at this cost.' },
  { key: 'xdevAi.squad.workerTimeoutMinutes', group: 'Workers', label: 'Time per step (minutes)', type: 'number', min: 1, max: 600, help: 'A worker step is stopped after this time.' },
  { key: 'xdevAi.squad.workerModels', group: 'Workers', label: 'Model per role', type: 'pairs', options: ['Lead', 'Implement', 'Review', 'Tests'], help: 'One "Role: model" per line, such as "Tests: haiku". A role without a line uses the account default. A cheaper model for Review and Tests saves usage.' },
  { key: 'xdevAi.squad.workerEfforts', group: 'Workers', label: 'Effort per role', type: 'pairs', options: ['Lead', 'Implement', 'Review', 'Tests'], values: ['low', 'medium', 'high', 'xhigh', 'max'], help: 'One "Role: effort" per line, such as "Tests: low". Lower effort uses fewer tokens. A role without a line uses the CLI default.' },
  { key: 'xdevAi.squad.worktreeLinks', group: 'Workers', label: 'Linked into worktrees', type: 'list', help: 'Folders shared with each worktree instead of installed again, such as node_modules.' }
];

const fieldsByKey = new Map(setupFields.map(field => [field.key, field]));

export function setupField(key: unknown): SetupField | undefined {
  return typeof key === 'string' ? fieldsByKey.get(key) : undefined;
}

/** A value from the form as the setting stores it; throws with a message for the form when it does not fit. */
export function parseSetupValue(field: SetupField, raw: unknown): unknown {
  switch (field.type) {
    case 'boolean':
      if (typeof raw !== 'boolean') throw new Error(`${field.label}: choose on or off.`);
      return raw;
    case 'enum':
      if (!field.options!.includes(String(raw))) throw new Error(`${field.label}: choose ${field.options!.join(', ')}.`);
      return String(raw);
    case 'number': {
      const value = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
      if (String(raw ?? '').trim() === '' || !Number.isFinite(value)) throw new Error(`${field.label}: enter a number.`);
      if ((field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max)) {
        throw new Error(`${field.label}: enter a number from ${field.min} to ${field.max}.`);
      }
      return value;
    }
    case 'list': {
      const items = (Array.isArray(raw) ? raw.map(String) : String(raw ?? '').split(/\r?\n/)).map(item => item.trim()).filter(Boolean);
      if (items.length > 50 || items.some(item => item.length > 300)) throw new Error(`${field.label}: at most 50 lines of 300 characters.`);
      return [...new Set(items)];
    }
    case 'pairs': {
      const entries = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.entries(raw as Record<string, unknown>).map(([name, value]) => [name, String(value ?? '')])
        : (Array.isArray(raw) ? raw.map(String) : String(raw ?? '').split(/\r?\n/)).map(line => line.trim()).filter(Boolean).map(line => {
          const at = line.search(/[:=]/);
          return at < 0 ? [line, ''] : [line.slice(0, at), line.slice(at + 1)];
        });
      const result: Record<string, string> = {};
      for (const [written, given] of entries) {
        const name = field.options!.find(option => option.toLowerCase() === written.trim().toLowerCase());
        const value = field.values ? given.trim().toLowerCase() : given.trim();
        if (!name) throw new Error(`${field.label}: write each line as "Role: value", with a role from ${field.options!.join(', ')}.`);
        if (field.values ? !field.values.includes(value) : !/^[\w.:[\]-]{1,80}$/.test(value)) {
          throw new Error(`${field.label}: ${name} needs ${field.values ? `one of ${field.values.join(', ')}` : 'a model name such as haiku, sonnet, or opus'}.`);
        }
        result[name] = value;
      }
      // In the order of the roles, so the same choice is always stored the same way.
      return Object.fromEntries(field.options!.filter(option => option in result).map(option => [option, result[option]]));
    }
    case 'text': {
      const value = String(raw ?? '').trim();
      if (value.length > 200 || /[\r\n]/.test(value)) throw new Error(`${field.label}: one line of at most 200 characters.`);
      if (field.key === 'xdevAi.squad.team.branch' && value && (!/^[\w./-]+$/.test(value) || value.includes('..'))) {
        throw new Error(`${field.label}: letters, digits, ".", "_", "-", and "/" only.`);
      }
      return value;
    }
  }
}

export interface DetectedCommands {
  /** What the commands were read from, such as `package.json (pnpm)`. */
  source: string;
  build: string[];
  test: string[];
  lint: string[];
}

const scriptCommand = (manager: string, script: string) => manager === 'npm' ? (script === 'test' ? 'npm test' : `npm run ${script}`) : `${manager} ${script}`;

/** The build, test, and lint commands a repository declares, read from its manifests. Nothing is run. */
export function detectCommands(folder: string): DetectedCommands | undefined {
  const has = (file: string) => existsSync(join(folder, file));
  const read = (file: string) => {
    try {
      return readFileSync(join(folder, file), 'utf8');
    } catch {
      return '';
    }
  };
  if (has('package.json')) {
    let scripts: Record<string, unknown> = {};
    try {
      const manifest = JSON.parse(read('package.json')) as { scripts?: Record<string, unknown> };
      scripts = manifest.scripts && typeof manifest.scripts === 'object' ? manifest.scripts : {};
    } catch {
      // A broken package.json gives no commands.
    }
    const manager = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm';
    const pick = (names: string[]) => names.filter(name => typeof scripts[name] === 'string' && !/no test specified/.test(String(scripts[name]))).slice(0, 2)
      .map(name => scriptCommand(manager, name));
    return {
      source: `package.json (${manager})`,
      build: pick(['build', 'compile', 'typecheck']),
      test: pick(['test', 'test:unit']),
      lint: pick(['lint', 'check'])
    };
  }
  if (has('pom.xml')) return { source: 'pom.xml', build: ['mvn -B -q compile'], test: ['mvn -B test'], lint: [] };
  if (has('gradlew')) return { source: 'Gradle wrapper', build: ['./gradlew build -x test'], test: ['./gradlew test'], lint: [] };
  if (has('go.mod')) return { source: 'go.mod', build: ['go build ./...'], test: ['go test ./...'], lint: ['go vet ./...'] };
  if (has('Cargo.toml')) return { source: 'Cargo.toml', build: ['cargo build'], test: ['cargo test'], lint: ['cargo clippy'] };
  const dotnet = (() => {
    try {
      return readdirSync(folder).some(name => /\.(sln|csproj)$/.test(name));
    } catch {
      return false;
    }
  })();
  if (dotnet) return { source: '.NET solution', build: ['dotnet build'], test: ['dotnet test'], lint: [] };
  if (has('pyproject.toml') || has('requirements.txt')) {
    const text = read('pyproject.toml');
    return { source: has('pyproject.toml') ? 'pyproject.toml' : 'requirements.txt', build: [], test: ['pytest'], lint: /ruff/.test(text) ? ['ruff check .'] : [] };
  }
  if (has('Makefile')) {
    const targets = new Set([...read('Makefile').matchAll(/^([\w-]+):/gm)].map(match => match[1]));
    const pick = (names: string[]) => names.filter(name => targets.has(name)).slice(0, 1).map(name => `make ${name}`);
    return { source: 'Makefile', build: pick(['build', 'all']), test: pick(['test', 'check']), lint: pick(['lint']) };
  }
  return undefined;
}

export type GitHost = 'gitlab' | 'github' | 'other';

/** The host of a remote URL, from its name: GitLab, GitHub, or another (possibly a self-hosted GitLab). */
export function gitHost(remoteUrl: string | undefined): GitHost {
  if (!remoteUrl) return 'other';
  const host = /^[\w+.-]+:\/\/(?:[^@/]+@)?([^/:]+)|^(?:[^@]+@)?([^:/]+):/.exec(remoteUrl.trim());
  const name = (host?.[1] ?? host?.[2] ?? '').toLowerCase();
  if (name === 'github.com' || name.endsWith('.ghe.com')) return 'github';
  return /gitlab/.test(name) ? 'gitlab' : 'other';
}

/**
 * Recommended values for a project: the detected checks, merge requests for its host, approvals by a person,
 * and the team board. `defaultBranch` is the remote's default branch, such as `develop`.
 */
export function setupPreset(
  host: GitHost | 'gitlab', detected: DetectedCommands | undefined, defaultBranch?: string, current?: (key: string) => unknown
): Record<string, unknown> {
  // Review and Tests cost the least to make cheaper. A role the project already chose something for keeps it.
  const cheaper = (key: string, recommended: Record<string, string>): Record<string, unknown> => {
    const field = setupField(key)!;
    let chosen: Record<string, unknown> = {};
    try {
      chosen = parseSetupValue(field, current?.(key) ?? {}) as Record<string, unknown>;
    } catch {
      // A value written by hand that does not fit is replaced by the recommended one.
    }
    return { [key]: Object.fromEntries(field.options!.filter(role => role in chosen || role in recommended).map(role => [role, chosen[role] ?? recommended[role]])) };
  };
  const checks = detected ? [...detected.lint, ...detected.test] : [];
  const allowed = detected ? [...new Set([...detected.build, ...detected.test, ...detected.lint])] : [];
  return {
    ...(checks.length ? { 'xdevAi.sdlc.verifyCommands': checks } : {}),
    ...(allowed.length ? { 'xdevAi.squad.workerAllowedCommands': allowed } : {}),
    ...(defaultBranch ? { 'xdevAi.squad.baseBranch': `origin/${defaultBranch}` } : {}),
    'xdevAi.squad.mergeRequests': host === 'gitlab' ? 'gitlab' : 'auto',
    ...(host === 'gitlab' ? { 'xdevAi.sdlc.gitlabCli': 'glab' } : {}),
    'xdevAi.sdlc.issueComments': true,
    'xdevAi.sdlc.closeIssueOnMerge': true,
    'xdevAi.squad.planApproval': 'manual',
    'xdevAi.squad.approver': 'human',
    'xdevAi.squad.onUsageLimit': 'stop',
    'xdevAi.squad.team.enabled': true,
    'xdevAi.squad.team.teammateApprovals': 'ask',
    ...cheaper('xdevAi.squad.workerModels', { Review: 'sonnet', Tests: 'haiku' }),
    ...cheaper('xdevAi.squad.workerEfforts', { Review: 'medium', Tests: 'low' })
  };
}

export interface PresetChange {
  key: string;
  label: string;
  from: unknown;
  to: unknown;
}

/** One value of a preset change as the confirmation shows it. */
export function showSetupValue(value: unknown): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    return entries.length ? entries.map(([name, item]) => `${name}: ${String(item)}`).join(', ') : 'none';
  }
  return Array.isArray(value) ? (value.length ? value.join(', ') : 'none') : value === '' || value === undefined ? '(empty)' : String(value);
}

/** The preset's changes against the current values, for the confirmation: only what differs. */
export function presetChanges(preset: Record<string, unknown>, current: (key: string) => unknown): PresetChange[] {
  return Object.entries(preset).flatMap(([key, to]) => {
    const field = setupField(key);
    const from = current(key);
    // Pairs are the same whatever order they were written in.
    const same = field?.type === 'pairs' && from && typeof from === 'object' && to && typeof to === 'object'
      ? JSON.stringify(Object.entries(from).sort()) === JSON.stringify(Object.entries(to).sort()) : JSON.stringify(from) === JSON.stringify(to);
    return field && !same ? [{ key, label: field.label, from, to }] : [];
  });
}
