import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { gitProgram } from './git-program';
import {
  canUpdateKnowledge, defaultKnowledgeInclude, knowledgeContext, knowledgeEntryFiles, knowledgeFingerprint, knowledgeIndex, knowledgeNotice, knowledgeRoot, knowledgeState,
  readKnowledgeSetting, updateKnowledge,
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

/**
 * What a person agreed to in this workspace: the folder, and the include patterns and entry file the setting had then.
 * A setting alone opens nothing: a repository could carry it in .vscode/settings.json, and change it later.
 * The folder stays under the key 0.39.0 wrote, as the plain path it wrote: 0.39.0 reads it as a string, so a window
 * rolled back to it keeps working. The patterns and the entry file are kept beside it, with the folder they were agreed for.
 */
const chosenKey = 'xdevAi.knowledge.chosen';
const agreedKey = 'xdevAi.knowledge.agreed';
interface Agreed { root: string; include: string[]; entry?: string; /** A choice of 0.39.0, which kept the folder only: any entry file stands. */ anyEntry?: boolean }
const checkEveryMs = 15 * 60_000;

const run: KnowledgeGit = (args, cwd) => new Promise((resolve, reject) => {
  execFile(gitProgram(), [...args], { cwd, maxBuffer: 64_000_000, windowsHide: true, timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } },
    (error, stdout, stderr) => error ? reject(new Error(stderr.trim().split('\n').at(-1) || error.message)) : resolve(stdout));
});

let state: vscode.Memento | undefined;
let cached: { key: string; value: WorkspaceKnowledge } | undefined;
let behind: KnowledgeState | undefined;

const settings = () => vscode.workspace.getConfiguration('xdevAi.knowledge');
const roots = () => (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file').map(folder => ({ name: folder.name, path: folder.uri.fsPath }));
const same = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

/** A folder with the patterns and entry file agreed for it, as it is kept; undefined for anything else. */
function terms(value: unknown): Agreed | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { root, include, entry } = value as Record<string, unknown>;
  if (typeof root !== 'string' || !root || !Array.isArray(include) || !include.every(item => typeof item === 'string')) return undefined;
  return { root, include: include as string[], ...(typeof entry === 'string' ? { entry } : {}) };
}

function agreed(): Agreed | undefined {
  const value = state?.get<unknown>(chosenKey);
  // A build before this one kept folder, patterns and entry file together under this key; it is still read.
  if (typeof value !== 'string') return terms(value);
  if (!value) return undefined;
  const kept = terms(state?.get<unknown>(agreedKey));
  if (kept && same(kept.root, value)) return { ...kept, root: value };
  // The folder alone is a choice of 0.39.0, also when it chose another folder after a rollback. It stands for the
  // default patterns, so nobody who chose then is asked again for them.
  return { root: value, include: [...defaultKnowledgeInclude], anyEntry: true };
}

/** A list of patterns whatever their order: the same patterns list the same documents. */
const patterns = (include: readonly string[]) => JSON.stringify([...new Set(include)].sort());

type Choice =
  | { state: 'chosen'; root: string; setting: KnowledgeSetting }
  | { state: 'untrusted' | 'unset' | 'no-folder' | 'not-chosen' | 'unusable' | 'changed'; root?: undefined };

/** Whether the setting names a folder a person chose here, with the patterns and the entry file that person agreed to. */
function choice(): Choice {
  if (!vscode.workspace.isTrusted) return { state: 'untrusted' };
  const setting = readKnowledgeSetting(settings().get('repository'));
  if (!setting) return { state: 'unset' };
  const root = knowledgeRoot(setting, roots());
  if (!root) return { state: 'no-folder' };
  const chosen = agreed();
  if (!chosen || !same(chosen.root, root)) return { state: 'not-chosen' };
  if (!setting.include.length) return { state: 'unusable' };
  // What is listed is what is sent to the operations web, and the entry file is named to every worker: both are part of the choice.
  if (patterns(setting.include) !== patterns(chosen.include) || !(chosen.anyEntry || setting.entry === chosen.entry)) return { state: 'changed' };
  return { state: 'chosen', root, setting };
}

/** The repository's folder, when the setting names one and a person chose that folder here. */
function chosenRoot(): { root: string; setting: KnowledgeSetting } | undefined {
  const found = choice();
  return found.state === 'chosen' ? { root: found.root, setting: found.setting } : undefined;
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

/** What git sees of a folder now, for Squad to compare before and after a worker ran; undefined when git cannot say. */
export const folderFingerprint = (folder: string): Promise<string | undefined> => knowledgeFingerprint(folder, run);

/** How the clone stood against its remote at the last check; undefined before the first one or without a repository. */
export const knowledgeBehind = (): KnowledgeState | undefined => chosenRoot() ? behind : undefined;

/** What a person reads when the folder they chose is not used any more, because the setting no longer says what was agreed. */
const notUsed = {
  changed: 'The knowledge repository is not used: its include patterns or entry file differ from what was chosen.',
  unusable: 'The knowledge repository is not used: the include patterns of its setting are not usable.',
  'not-chosen': 'The knowledge repository is not used: its setting names another folder than the one chosen in this workspace.',
  'no-folder': 'The knowledge repository is not used: the folder its setting names is not in this workspace.',
  unset: 'The knowledge repository is not used: its setting was removed after a folder was chosen in this workspace.'
};

/**
 * The line the Squad view shows about the knowledge repository, and what its button does; undefined when nothing waits
 * for the user. A clone that is behind gets the Overview's line, with **Update** only when nothing of the user's would be
 * touched. A chosen folder that is not used any more gets the warning's words, with **Choose Knowledge Repository**:
 * also when the setting names another folder, or one that is gone, or was removed, after a person chose here. Nothing
 * is shown when nobody chose a folder here.
 */
export function knowledgeLine(): { text: string; action?: 'update' | 'choose' } | undefined {
  const now = choice().state;
  if (now === 'changed' || now === 'unusable' || ((now === 'not-chosen' || now === 'no-folder' || now === 'unset') && agreed())) return { text: notUsed[now], action: 'choose' };
  const state = knowledgeBehind();
  const text = knowledgeNotice(state);
  return text ? { text, ...(state && canUpdateKnowledge(state) ? { action: 'update' as const } : {}) } : undefined;
}

/** What `xdev_knowledge_status` and the status command say. */
export async function knowledgeStatus(fetch = false): Promise<Record<string, unknown>> {
  const setting = readKnowledgeSetting(settings().get('repository'));
  if (!setting) return { chosen: false, reason: 'No knowledge repository is chosen. The user runs “xDev AI: Choose Knowledge Repository”.' };
  const knowledge = await workspaceKnowledge();
  if (!knowledge) {
    const found = choice();
    return {
      chosen: false, folder: setting.folder,
      reason: found.state === 'untrusted' ? 'The workspace is not trusted.'
        : found.state === 'no-folder' ? `The setting names “${setting.folder}”, which is no folder of this workspace.`
          : found.state === 'unusable' ? 'The include patterns of the setting are not usable, so no document is listed and the repository is not used. Each must be a path inside the repository with **, * or ?, such as handbook/**/*.md; braces, brackets and ! are not read. The user corrects them, or runs “xDev AI: Choose Knowledge Repository” again.'
            : found.state === 'changed' ? 'The include patterns or the entry file of the setting changed since this folder was chosen, so the repository is not used. The user runs “xDev AI: Choose Knowledge Repository” again.'
              : found.state === 'chosen' ? (existsSync(found.root)
                ? `The folder ${found.root} was chosen, but it has no commit to read, or is not a git repository any more.`
                : `The folder ${found.root} was chosen, but it is not on this computer any more.`)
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
  context: vscode.ExtensionContext,
  squad: { knowledge?: { status(): Promise<Record<string, unknown>>; update?(apply?: boolean, root?: string): Promise<Record<string, unknown>> } },
  audit: Audit, changed: () => void = () => {}
): void {
  state = context.workspaceState;
  // For MCP clients: the status asks the remote, as the check every 15 minutes does, and the line follows it.
  squad.knowledge = {
    async status() {
      const line = JSON.stringify(knowledgeLine());
      const status = await knowledgeStatus(true);
      if (JSON.stringify(knowledgeLine()) !== line) changed();
      return status;
    },
    async update(apply = true, asked?: string) {
      const { root, before, state: now, message } = await fastForward('mcp', apply, asked);
      return {
        folder: root, ...(apply ? { from: before, moved: now.head !== before } : {}), head: now.head, ...(now.branch ? { branch: now.branch } : {}),
        behind: now.behind, ahead: now.ahead, localChanges: now.dirty, askedRemote: now.fetched, canUpdate: canUpdateKnowledge(now), message
      };
    }
  };

  /**
   * Says it when a folder a person chose is not used any more, because the setting no longer says what was agreed:
   * without a word Lead and the workers would only lose the section. Once for each reason, and again only after
   * the repository was used in between. Nothing is said when no folder was chosen.
   */
  let warned: 'changed' | 'unusable' | undefined;
  let choosing = false;
  function warn(): void {
    const now = choice().state;
    if (now !== 'changed' && now !== 'unusable') {
      warned = undefined;
      return;
    }
    if (warned === now) return;
    warned = now;
    const action = 'Choose Knowledge Repository';
    void Promise.resolve(vscode.window.showWarningMessage(notUsed[now], action))
      .then(picked => picked === action ? vscode.commands.executeCommand('xdevAi.knowledge.choose') : undefined)
      .then(undefined, () => undefined);
  }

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
      choosing = true;
      try {
        await settings().update('repository', undefined, vscode.ConfigurationTarget.Workspace);
        await context.workspaceState.update(chosenKey, undefined);
        await context.workspaceState.update(agreedKey, undefined);
      } finally {
        choosing = false;
      }
      warn();
      cached = behind = undefined;
      void audit.record('user', 'knowledge_choose', true, { folder: null });
      changed();
      void vscode.window.showInformationMessage('No knowledge repository is used now.');
      return;
    }
    const entry = knowledgeEntryFiles.find(name => existsSync(`${picked.root}/${name}`));
    const old = readKnowledgeSetting(settings().get('repository'));
    const keep = old && old.folder === picked.label ? old : undefined;
    // What the person agrees to is what the setting will say: patterns kept from the settings file are shown, not taken silently.
    const start = keep?.entry ?? entry;
    const value = { folder: picked.label, ...(start ? { entry: start } : {}), include: keep?.include.length ? keep.include : [...defaultKnowledgeInclude] };
    const read = readKnowledgeSetting(value);
    const include = read?.include ?? value.include;
    const answer = await vscode.window.showWarningMessage(`Use “${picked.label}” as the team's knowledge?`, {
      modal: true,
      detail: `Lead and every Squad worker may read all of ${picked.root}. They change nothing there.\n\n`
        + `Documents listed: ${include.join(', ')}\nAgents start with: ${read?.entry ?? `the first of ${knowledgeEntryFiles.join(', ')} the repository holds`}\n\n`
        + 'When this project shares its library with the operations web, the paths and titles of its documents are sent there, not their content.'
    }, 'Use It');
    if (answer !== 'Use It') return;
    // The setting changes before what was agreed is kept: in between nothing is to be said about a difference.
    choosing = true;
    try {
      await settings().update('repository', value, vscode.ConfigurationTarget.Workspace);
      await context.workspaceState.update(chosenKey, picked.root);
      await context.workspaceState.update(agreedKey, { root: picked.root, include, ...(read?.entry ? { entry: read.entry } : {}) } satisfies Agreed);
    } finally {
      choosing = false;
    }
    warn();
    cached = behind = undefined;
    const knowledge = await workspaceKnowledge();
    void audit.record('user', 'knowledge_choose', true, { folder: picked.label, documents: knowledge?.index.total });
    changed();
    void check(false);
    void vscode.window.showInformationMessage(knowledge
      ? `“${picked.label}” is the team's knowledge: ${knowledge.index.total} documents${knowledge.index.entry ? `, starting at ${knowledge.index.entry}` : ''}.`
      : `“${picked.label}” is chosen, but its documents could not be listed.`);
  }

  /**
   * What **Update Knowledge Repository** does, for the command and for `xdev_knowledge_update`: asks the remote, and
   * fast-forwards the clone only when nothing of the person's would be touched; otherwise it refuses with the reason.
   * The line of the Squad view follows what the clone is after, also when it was refused. Returns the clone's state, and
   * the message the command shows, with `warning` when the remote could not be asked. With `apply` false it changes
   * nothing: it asks and refuses alike, and says how far behind the clone is. `asked`, the folder a person said yes to
   * updating: another folder chosen since is refused, not updated.
   */
  async function fastForward(source: 'user' | 'mcp', apply = true, asked?: string): Promise<{
    root: string; before: string; state: KnowledgeState; message: string; warning: boolean;
  }> {
    const found = chosenRoot();
    if (!found) throw new Error('No knowledge repository is chosen. Run “xDev AI: Choose Knowledge Repository”.');
    if (asked !== undefined && found.root !== asked) {
      throw new Error(`Another knowledge repository, ${found.root}, was chosen after the yes to update ${asked}. Nothing was updated.`);
    }
    const before = (await run(['rev-parse', 'HEAD'], found.root)).trim();
    const line = JSON.stringify(knowledgeLine());
    try {
      behind = apply
        ? await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Updating the knowledge repository…' }, () => updateKnowledge(found.root, run))
        : await updateKnowledge(found.root, run, false);
    } catch (error) {
      // Refused or failed: the line says what the clone is now, and offers Update only when it still may.
      behind = await knowledgeState(found.root, run, false).catch(() => behind);
      changed();
      throw error;
    }
    const state = behind;
    const moved = state.head !== before;
    if (apply) {
      cached = undefined;
      void audit.record(source, 'knowledge_update', true, { from: before.slice(0, 12), to: state.head.slice(0, 12), askedRemote: state.fetched });
      changed();
    } else if (JSON.stringify(knowledgeLine()) !== line) changed();
    const commits = `${state.behind} commit${state.behind === 1 ? '' : 's'}`;
    // A remote that did not answer says nothing about being up to date.
    const message = !apply && state.behind ? `The knowledge repository is ${commits} behind its remote${state.fetched ? '' : ', as of an earlier fetch: its remote could not be asked now'}.`
      : !state.fetched ? (moved
        ? `The knowledge repository is now at ${state.head.slice(0, 8)}, the newest commit an earlier fetch brought. Its remote could not be asked now.`
        : 'The remote of the knowledge repository could not be asked, so it is not known whether the clone is up to date. Check the network and the sign-in, then update again.')
        : moved ? `The knowledge repository is now at ${state.head.slice(0, 8)}.` : 'The knowledge repository is up to date.';
    return { root: found.root, before, state, message, warning: !state.fetched };
  }

  async function update(): Promise<void> {
    const { message, warning } = await fastForward('user');
    void (warning ? vscode.window.showWarningMessage(message) : vscode.window.showInformationMessage(message));
  }

  /** Asks the remote whether the clone is behind, and offers the update once for each commit it stands at. */
  let told = '';
  async function check(notify = true): Promise<void> {
    const found = chosenRoot();
    if (!found) return;
    const now = await knowledgeState(found.root, run, true).catch(() => undefined);
    // Another folder may have been chosen while the remote was asked.
    if (!now || chosenRoot()?.root !== found.root) return;
    const line = JSON.stringify(knowledgeLine());
    behind = now;
    // The line of the Squad view follows the state: also local changes that came or went at the same count.
    if (JSON.stringify(knowledgeLine()) !== line) changed();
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
      // The state is asked again now, so the line does not wait for the next check; Choose asks once it has saved.
      if (!choosing) void check(false);
      if (!choosing && event.affectsConfiguration('xdevAi.knowledge.repository')) warn();
    }),
    { dispose: () => { clearTimeout(first); clearInterval(timer); } }
  );
  // At the start too: a person who chose on 0.39.0 with patterns of their own is told, not left without the section.
  warn();
}
