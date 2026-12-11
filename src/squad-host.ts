/** The WorkerHost that SquadChat runs workers with, built from the Squad view, the settings, and the workspace. */

import { basename, relative } from 'node:path';
import * as vscode from 'vscode';
import { terminalProfileId, type TerminalProfiles } from './terminal-profiles';
import type { WorkerHost } from './squad-chat';
import { readClaudeQuota } from './account-usage';
import { highestUse, type UsageStatus } from './usage-status';
import { removeCodexSessions } from './squad-transcript';
import { formatBytes, freeBytes, removeFolders, sessionFolder } from './squad-storage';
import type { AuditLog } from './audit';
import type { GitBashHolder } from './git-bash-holder';
import { codegraphFolder, exploreRepositories, type CodegraphPauses } from './squad-codegraph';
import { folderFingerprint, workspaceKnowledge } from './knowledge-command';
import { commandList, serviceCommands } from './command-agreement-command';
import { runWorker } from './squad-codex';
import { git, type Worktrees } from './squad-worktree';
import { runCheck, writeChangelog } from './sdlc-check';
import { commentIssue, fetchIssue, parseIssueRef } from './sdlc-issues';
import { readSpecFile } from './spec-kit';
import {
  baseBranchFor, checkTimeoutMs, codegraphTimeoutMs, commitOptions, issueClis, issueExec, minFreeBytes, preflightFacts, probeShell,
  repositoryCommands, repositoryPath, squadOptions, squadSetting, verifyCommandsFor, workerEnv, workerSettings,
  workspaceFolder, workspaceRoots
} from './squad-settings';

/** What the host of the workers reads from the Squad view, each time a worker asks. */
export interface HostView {
  cliExecutable(provider: 'claude' | 'codex'): Promise<string>;
  syncProfiles(): Promise<number>;
  repositories(): Promise<string[]>;
  readonly codegraphPauses: CodegraphPauses;
  readonly gitBash?: Pick<GitBashHolder, 'state'>;
  readonly audit?: AuditLog;
}

/** What SquadChat runs workers with: the settings, the workspace, the worktrees under `worktreeRoot`, and the accounts. */
export function squadHost(view: HostView, { profiles, worktrees, worktreeRoot, usage }: {
  profiles: TerminalProfiles; worktrees: Worktrees; worktreeRoot: string; usage?: Pick<UsageStatus, 'usage'>
}): WorkerHost {
  return {
    // Every provider's accounts: a worker is kept out of all their folders. Claude Code and Codex accounts can work.
    profiles: () => profiles.list(),
    executable: provider => view.cliExecutable(provider === 'codex' ? 'codex' : 'claude'),
    folder: workspaceFolder,
    settings: workerSettings,
    run: request => runWorker(request),
    worktrees,
    repositoryCommands,
    baseBranch: repo => baseBranchFor(repo),
    worktreeLinks: () => squadSetting<unknown[]>('worktreeLinks', ['node_modules']).filter((item): item is string => typeof item === 'string'),
    // With the agreement to the list of each repository, from one read (command-agreement-command.ts).
    setupList: repo => commandList('setup', repo),
    commitOptions: commitOptions,
    prepare: async () => { await view.syncProfiles(); },
    repositories: () => view.repositories(),
    repositoryPath,
    otherFolders: () => workspaceRoots().slice(1).map(root => root.path),
    knowledge: async () => (knowledge => knowledge && { root: knowledge.root, context: knowledge.context })(await workspaceKnowledge()),
    fingerprint: folderFingerprint,
    codeContext: async (request, signal, repositories) => {
      const roots = workspaceRoots();
      if (!roots.length || !squadSetting('codegraph', true)) return undefined;
      const timeoutMs = codegraphTimeoutMs();
      // The repositories the plan may be about, each in its own folder, within one time limit.
      const { text, slow } = await exploreRepositories(roots, repositories?.length ? repositories : ['.'], request, { signal, totalMs: timeoutMs, pauses: view.codegraphPauses });
      for (const { folder, ms } of slow) {
        // A busy, locked, or very large index would otherwise delay every message by the full timeout; only its folder pauses.
        void vscode.window.showWarningMessage(`CodeGraph did not answer in ${basename(folder)} within ${Math.round(ms / 1000)} seconds. Squad plans without it there for the next 10 minutes. A large index may need a longer xdevAi.squad.codegraphTimeoutSeconds; a stale lock clears with "codegraph unlock".`);
      }
      return text;
    },
    codegraphRoot: async repo => {
      if (!squadSetting('codegraph', true)) return undefined;
      return codegraphFolder(workspaceRoots(), repo ?? '.');
    },
    checkDisk: async () => {
      const minimum = minFreeBytes();
      const free = minimum ? await freeBytes(worktreeRoot) : undefined;
      if (free !== undefined && free < minimum) {
        throw new Error(`Only ${formatBytes(free)} is free on the disk that holds Squad worktrees; Squad needs ${formatBytes(minimum)} (xdevAi.squad.minFreeDiskGb). Clean up under Squad → Project, or free disk space.`);
      }
    },
    options: squadOptions,
    verifyCommands: verifyCommandsFor,
    verifyList: repo => commandList('checks', repo ?? '.'),
    preflight: preflightFacts,
    shellStuck: probeShell,
    gitBashHolder: () => view.gitBash?.state() ?? 'none',
    // With the agreement to each entry from a workspace file, from one read (command-agreement-command.ts).
    services: serviceCommands,
    check: (cwd, command, signal, extra) => {
      if (!vscode.workspace.isTrusted) return Promise.reject(new Error('Trust this workspace to run checks.'));
      const repo = relative(workspaceFolder() ?? cwd, cwd);
      const env = workerEnv('Tests', repo && !repo.startsWith('..') ? repo : undefined).env;
      // The variables of a service win over the project's .env values.
      const merged = extra && Object.keys(extra).length ? { ...env, ...extra } : env;
      return runCheck(cwd, command, signal, checkTimeoutMs(), merged ? { ...process.env, ...merged } : process.env);
    },
    writeChangelog,
    issue: async reference => {
      const folder = workspaceFolder();
      const remote = folder ? await git(['remote', 'get-url', 'origin'], folder).catch(() => undefined) : undefined;
      const ref = parseIssueRef(reference, remote);
      return fetchIssue(ref, issueExec(ref.provider), issueClis());
    },
    commentIssue: (issue, body) => commentIssue(issue, body, issueExec(issue.provider), issueClis()),
    readSpec: path => {
      const folder = workspaceFolder();
      if (!folder) return Promise.reject(new Error('Open a folder to read a spec from it.'));
      return readSpecFile(folder, path);
    },
    issueSettings: () => {
      const config = vscode.workspace.getConfiguration('xdevAi.sdlc');
      return { comments: config.get<boolean>('issueComments', true), closeOnMerge: config.get<boolean>('closeIssueOnMerge', true) };
    },
    // git answers with an error when no name is set: the gate then has no person.
    gitUser: async folder => (await git(['config', 'user.name'], folder).catch(() => '')).trim() || undefined,
    audit: (action, ok, details, error) => void view.audit?.record('user', action, ok, details, error),
    quota: async profile => {
      // Codex: the rate-limit windows the account status last read. Claude Code: the newest sample of its status line.
      if (profile.provider !== 'claude') return highestUse(usage?.usage(terminalProfileId(profile)));
      const sample = await readClaudeQuota(profile.configDir);
      return sample.windows.length ? Math.max(...sample.windows.map(window => window.used)) : undefined;
    },
    forgetSessions: async (paths, sessions = []) => {
      const accounts = await profiles.list();
      await removeFolders(accounts.filter(account => account.provider === 'claude').flatMap(account => paths.map(path => sessionFolder(account.configDir, path))));
      // Codex keeps a session by its id, not by its folder: only the sessions of this run are deleted.
      for (const account of accounts.filter(candidate => candidate.provider === 'codex')) {
        const ids = sessions.filter(session => session.profileId === terminalProfileId(account)).map(session => session.sessionId);
        if (ids.length) await removeCodexSessions(account.configDir, ids);
      }
    }
  };
}
