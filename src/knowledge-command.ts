import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  canUpdateKnowledge, knowledgeContext, knowledgeEntryFiles, knowledgeIndex, knowledgeRoot, knowledgeState, readKnowledgeSetting, updateKnowledge,
  type KnowledgeGit, type KnowledgeIndex, type KnowledgeSetting, type KnowledgeState
} from './knowledge';

/** The knowledge repository of this window, as Squad and the operations web use it. */
export interface WorkspaceKnowledge {
  root: string;
  setting: KnowledgeSetting;
  index: KnowledgeIndex;
  /** The section Lead and each worker get. */
  context: string;
}

interface Audit { record(source: 'user' | 'mcp', action: string, ok: boolean, details?: Record<string, unknown>): Promise<void> | void }

/** The folder a person chose in this workspace. A setting alone opens nothing: a repository could carry it in .vscode/settings.json. */
const chosenKey = 'xdevAi.knowledge.chosen';
const checkEveryMs = 15 * 60_000;

const run: KnowledgeGit = (args, cwd) => new Promise((resolve, reject) => {
  execFile('git', [...args], { cwd, maxBuffer: 64_000_000, windowsHide: true, timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } },
    (error, stdout, stderr) => error ? reject(new Error(stderr.trim().split('\n').at(-1) || error.message)) : resolve(stdout));
});

let state: vscode.Memento | undefined;
let cached: { key: string; value: WorkspaceKnowledge } | undefined;
let behind: KnowledgeState | undefined;

const settings = () => vscode.workspace.getConfiguration('xdevAi.knowledge');
const roots = () => (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file').map(folder => ({ name: folder.name, path: folder.uri.fsPath }));
const same = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

/** The repository's folder, when the setting names one and a person chose that folder here. */
function chosenRoot(): { root: string; setting: KnowledgeSetting } | undefined {
  if (!vscode.workspace.isTrusted) return undefined;
  const setting = readKnowledgeSetting(settings().get('repository'));
  const root = knowledgeRoot(setting, roots());
  const chosen = state?.get<string>(chosenKey);
  return setting && root && chosen && same(chosen, root) ? { root, setting } : undefined;
}

/** The knowledge repository with its index, read again only when its commit or the setting changed. Undefined when none is chosen. */
export async function workspaceKnowledge(): Promise<WorkspaceKnowledge | undefined> {
  const found = chosenRoot();
  if (!found) return undefined;
  const head = (await run(['rev-parse', 'HEAD'], found.root).catch(() => '')).trim();
  if (!head) return undefined;
  const key = JSON.stringify([found.root, head, found.setting]);
  if (cached?.key !== key) {
    const index = await knowledgeIndex(found.root, found.setting, run);
    cached = { key, value: { root: found.root, setting: found.setting, index, context: knowledgeContext(found.root, index) } };
  }
  return cached.value;
}

/** How the clone stood against its remote at the last check; undefined before the first one or without a repository. */
export const knowledgeBehind = (): KnowledgeState | undefined => chosenRoot() ? behind : undefined;

/** What `xdev_knowledge_status` and the status command say. */
export async function knowledgeStatus(fetch = false): Promise<Record<string, unknown>> {
  const setting = readKnowledgeSetting(settings().get('repository'));
  if (!setting) return { chosen: false, reason: 'No knowledge repository is chosen. The user runs “xDev AI: Choose Knowledge Repository”.' };
  const knowledge = await workspaceKnowledge();
  if (!knowledge) {
    return {
      chosen: false, folder: setting.folder,
      reason: !vscode.workspace.isTrusted ? 'The workspace is not trusted.'
        : !knowledgeRoot(setting, roots()) ? `The setting names “${setting.folder}”, which is no folder of this workspace.`
          : 'The setting names a folder nobody chose in this workspace. The user runs “xDev AI: Choose Knowledge Repository”.'
    };
  }
  const now = await knowledgeState(knowledge.root, run, fetch).catch(() => undefined);
  if (now && (fetch || !behind)) behind = now;
  const { index } = knowledge;
  return {
    chosen: true, folder: knowledge.root, entry: index.entry, include: knowledge.setting.include, documents: index.total, listed: index.entries.length,
    remote: index.remote, branch: index.branch, head: index.head, headDate: index.headDate,
    ...(now ? { behind: now.behind, ahead: now.ahead, localChanges: now.dirty, askedRemote: now.fetched, canUpdate: canUpdateKnowledge(now) } : {})
  };
}

export function registerKnowledge(
  context: vscode.ExtensionContext, squad: { knowledge?: { status(): Promise<Record<string, unknown>> } }, audit: Audit, changed: () => void = () => {}
): void {
  state = context.workspaceState;
  squad.knowledge = { status: () => knowledgeStatus(true) };

  async function choose(): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace to choose its knowledge repository.');
    // A window that opened before an update does not know the setting, and VS Code refuses to save it.
    if (settings().inspect('repository')?.defaultValue === undefined) {
      const reload = 'Reload Window';
      const choice = await vscode.window.showWarningMessage('Reload this window before choosing the knowledge repository.', {
        modal: true, detail: 'xDev AI was updated after this window opened, so VS Code does not know this setting yet. It reads it when the window reloads.'
      }, reload);
      if (choice === reload) await vscode.commands.executeCommand('workbench.action.reloadWindow');
      return;
    }
    const repositories: { label: string; description: string; root: string }[] = [];
    for (const root of roots()) {
      const top = (await run(['rev-parse', '--show-toplevel'], root.path).catch(() => '')).trim();
      if (top) repositories.push({ label: root.name, description: root.path, root: root.path });
    }
    if (!repositories.length) throw new Error('No folder of this workspace is a git repository. Add the knowledge repository to the workspace first.');
    const none = { label: 'None', description: 'Lead and workers read no knowledge repository', root: '' };
    const picked = await vscode.window.showQuickPick([...repositories, none], {
      title: 'Choose Knowledge Repository', placeHolder: 'The git repository of documents every Squad worker may read', ignoreFocusOut: true
    });
    if (!picked) return;
    if (!picked.root) {
      await settings().update('repository', undefined, vscode.ConfigurationTarget.Workspace);
      await context.workspaceState.update(chosenKey, undefined);
      cached = behind = undefined;
      void audit.record('user', 'knowledge_choose', true, { folder: null });
      changed();
      void vscode.window.showInformationMessage('No knowledge repository is used now.');
      return;
    }
    const entry = knowledgeEntryFiles.find(name => existsSync(`${picked.root}/${name}`));
    const old = readKnowledgeSetting(settings().get('repository'));
    const keep = old && old.folder === picked.label ? old : undefined;
    const agreed = await vscode.window.showWarningMessage(`Use “${picked.label}” as the team's knowledge?`, {
      modal: true,
      detail: `Lead and every Squad worker may read all of ${picked.root}. They change nothing there.\n\nWhen this project shares its library with the operations web, the paths and titles of its documents are sent there, not their content.`
    }, 'Use It');
    if (agreed !== 'Use It') return;
    await settings().update('repository', { folder: picked.label, ...(keep?.entry ?? entry ? { entry: keep?.entry ?? entry } : {}), include: keep?.include ?? ['**/*.md'] }, vscode.ConfigurationTarget.Workspace);
    await context.workspaceState.update(chosenKey, picked.root);
    cached = behind = undefined;
    const knowledge = await workspaceKnowledge();
    void audit.record('user', 'knowledge_choose', true, { folder: picked.label, documents: knowledge?.index.total });
    changed();
    void check(false);
    void vscode.window.showInformationMessage(knowledge
      ? `“${picked.label}” is the team's knowledge: ${knowledge.index.total} documents${knowledge.index.entry ? `, starting at ${knowledge.index.entry}` : ''}.`
      : `“${picked.label}” is chosen, but its documents could not be listed.`);
  }

  async function update(): Promise<void> {
    const found = chosenRoot();
    if (!found) throw new Error('No knowledge repository is chosen. Run “xDev AI: Choose Knowledge Repository”.');
    const before = (await run(['rev-parse', 'HEAD'], found.root)).trim();
    behind = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Updating the knowledge repository…' }, () => updateKnowledge(found.root, run));
    cached = undefined;
    const moved = behind.head !== before;
    void audit.record('user', 'knowledge_update', true, { from: before.slice(0, 12), to: behind.head.slice(0, 12) });
    changed();
    void vscode.window.showInformationMessage(moved ? `The knowledge repository is now at ${behind.head.slice(0, 8)}.` : 'The knowledge repository is up to date.');
  }

  /** Asks the remote whether the clone is behind, and offers the update once for each commit it stands at. */
  let told = '';
  async function check(notify = true): Promise<void> {
    const found = chosenRoot();
    if (!found) return;
    const now = await knowledgeState(found.root, run, true).catch(() => undefined);
    if (!now) return;
    const was = behind?.behind;
    behind = now;
    if (was !== now.behind) changed();
    if (!notify || !canUpdateKnowledge(now) || told === now.head) return;
    told = now.head;
    const action = 'Update';
    const choice = await vscode.window.showInformationMessage(`The knowledge repository is ${now.behind} commit${now.behind === 1 ? '' : 's'} behind its remote.`, action);
    if (choice === action) await vscode.commands.executeCommand('xdevAi.knowledge.update');
  }

  const guarded = (task: () => Promise<void>) => () => task().catch(error => { void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)); });
  const first = setTimeout(() => void check(), 30_000);
  const timer = setInterval(() => void check(), checkEveryMs);
  context.subscriptions.push(
    vscode.commands.registerCommand('xdevAi.knowledge.choose', guarded(choose)),
    vscode.commands.registerCommand('xdevAi.knowledge.update', guarded(update)),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration('xdevAi.knowledge')) return;
      cached = behind = undefined;
      changed();
    }),
    { dispose: () => { clearTimeout(first); clearInterval(timer); } }
  );
}
