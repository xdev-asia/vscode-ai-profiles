import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import {
  agreementText, commandKinds, commandsNoun, kindSetting, partsText, readServiceProblem, repositoryLabel, reviewTitle, samePath, serviceAgreement, servicesSetting,
  serviceTerms, settingKind, storedSetting, variablesFingerprint,
  type AgreedCommands, type AgreedService, type AgreementItem, type AgreementOf, type AgreementState, type CommandKind, type InspectedSetting, type PendingAgreement,
  type ServiceAgreement, type SquadCommandAgreement, type WrittenFolder
} from './command-agreement';
import {
  decidingSettings, listAgreement, listAgreementText, listSettingKeys, listSource, storedLists, writtenList,
  type ListAgreement, type ListKind, type ListLevels, type ListSettingName, type ListSettings
} from './command-agreement-lists';
import { labelRoots, resolveRepository, workspaceRepositories, type LabeledRoot } from './squad-codegraph';
import { serviceEntry } from './squad-services';
import { inOtherFolder } from './squad-verify';
import { git } from './squad-worktree';
import type { RunRecord } from './squad-chat';
import type { CommandList } from './squad-types';

interface Audit { record(source: 'user' | 'mcp', action: string, ok: boolean, details?: Record<string, unknown>): Promise<void> | void }

/** What a person agreed to on this computer, per setting and per repository (AgreementStore). Values only as keyed hashes. */
const agreedKey = 'xdevAi.commands.agreed';
/** The key of the hashes: 32 random bytes made once, kept where xDev AI keeps its tokens. */
const secretKey = 'xdevAi.commands.hashKey';
const reviewCommand = 'xdevAi.squad.reviewCommands';
const reviewLabel = reviewTitle;
const listNames = Object.keys(listSettingKeys) as ListSettingName[];

let state: vscode.Memento | undefined;
let secrets: vscode.SecretStorage | undefined;
let keyLoad: Promise<Uint8Array> | undefined;
/** The warning that is being worked out; every warning waits for the one before it. */
let warning: Promise<void> = Promise.resolve();

/** Resolves when the warnings asked for so far are worked out: for the tests, which wait for what a change said. */
export const warningsSettled = (): Promise<void> => warning;

/**
 * The key of the hashes. A key that cannot be read is replaced by one for this window only, which is not stored:
 * every value then looks changed and the person is asked again, which is the safe way round.
 */
function hashKey(): Promise<Uint8Array> {
  keyLoad ??= (async () => {
    const decode = (text: string | undefined) => {
      const bytes = text ? Buffer.from(text, 'base64') : undefined;
      return bytes?.length === 32 ? bytes : undefined;
    };
    let kept: string | undefined;
    try {
      kept = await secrets?.get(secretKey);
    } catch {
      return randomBytes(32);
    }
    const found = decode(kept);
    if (found) return found;
    const made = randomBytes(32);
    try {
      await secrets?.store(secretKey, made.toString('base64'));
      // Another window may have stored its own key at the same time: the one that is kept is the one used.
      return decode(await secrets?.get(secretKey)) ?? made;
    } catch {
      return made;
    }
  })();
  return keyLoad;
}

/** The folders of the workspace with the labels of their repositories, as the Squad view names them (workspaceRoots there). */
function roots(): LabeledRoot[] {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const first = folders[0]?.uri;
  if (first?.scheme !== 'file') return [];
  const files = folders.filter(folder => folder.uri.scheme === 'file');
  return labelRoots(files.map(folder => ({ name: folder.name, path: folder.uri.fsPath })), name => existsSync(join(first.fsPath, name)));
}

/** A setting's full key split into the section and the name getConfiguration() takes. */
function split(key: string): [string, string] {
  const at = key.lastIndexOf('.');
  return [key.slice(0, at), key.slice(at + 1)];
}

/** The workspace levels of a setting: the workspace (settings or .code-workspace file), and each folder's own settings. */
function levelsOf(key: string): InspectedSetting[] {
  const [section, name] = split(key);
  const of = (scope?: vscode.Uri): InspectedSetting => {
    const found = vscode.workspace.getConfiguration(section, scope).inspect<unknown>(name);
    return { workspaceValue: found?.workspaceValue, workspaceFolderValue: found?.workspaceFolderValue };
  };
  return [of(), ...(vscode.workspace.workspaceFolders ?? []).map(folder => of(folder.uri))];
}

function valueOf(key: string): unknown {
  const [section, name] = split(key);
  return vscode.workspace.getConfiguration(section).get<unknown>(name);
}

/**
 * The file a value comes from, for the question: the settings of the first folder whose own value takes part, else the
 * workspace file or the workspace settings. `parts` are the workspace levels of the settings that decide the value,
 * each with what it reads of a value.
 */
function sourceFile(parts: readonly { levels: readonly InspectedSetting[]; takes: (value: unknown) => boolean }[]): string {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const at = folders.findIndex((_folder, index) => parts.some(part => part.takes(part.levels[index + 1]?.workspaceFolderValue)));
  if (at >= 0) return `the settings of the folder “${folders[at].name}” (.vscode/settings.json)`;
  const file = vscode.workspace.workspaceFile;
  return file?.scheme === 'file' ? `the workspace file ${basename(file.fsPath)}` : 'the workspace settings (.vscode/settings.json)';
}

/**
 * One read of the settings, their workspace levels, the kept agreements and the folders: what every answer of one
 * action comes from. `of` answers for a service, `listOf` for the worktree set-up or check commands of a repository.
 */
interface Reading {
  trusted: boolean;
  setting: unknown;
  list: InspectedSetting[];
  lists: ListSettings;
  levels: ListLevels;
  otherLabels: string[];
  places: LabeledRoot[];
  key: Uint8Array;
  of(repo: string): ServiceAgreement | undefined;
  listOf(kind: ListKind, repo: string): ListAgreement | undefined;
}

async function reading(): Promise<Reading> {
  const services = () => vscode.workspace.getConfiguration('xdevAi.squad').get<unknown>('services') ?? {};
  const first = services();
  // No entry, no hash: the key is made only when there is something to keep. It is awaited before the read, so that
  // the settings, their workspace levels, the store and the folders are of one moment: a setting read before the wait
  // and its levels after it could make an entry from a workspace file look like the person's own. The lists keep no
  // value, so they need no key.
  const key = first && typeof first === 'object' && Object.keys(first).length ? await hashKey() : new Uint8Array(0);
  const setting = services();
  const list = levelsOf(servicesSetting);
  const lists = Object.fromEntries(listNames.map(name => [name, valueOf(listSettingKeys[name])])) as unknown as ListSettings;
  const levels = Object.fromEntries(listNames.map(name => [name, levelsOf(listSettingKeys[name])])) as unknown as ListLevels;
  const store = state?.get<unknown>(agreedKey);
  const places = roots();
  const otherLabels = places.slice(1).map(root => root.label);
  const trusted = vscode.workspace.isTrusted;
  return {
    trusted, setting, list, lists, levels, otherLabels, places, key,
    of: repo => serviceAgreement({ setting, inspected: list, repo, root: resolveRepository(places, repo), store, key }),
    listOf: (kind, repo) => listAgreement({ kind, repo, root: resolveRepository(places, repo), trusted, otherLabels, settings: lists, levels, store })
  };
}

/**
 * xdevAi.squad.services for one action of Squad (the start of a step, the checks of a repository, a stop), with the
 * state of each repository's entry, from one read. A window where the agreement was never registered keeps nothing, so
 * an entry from a workspace file is `needed` there.
 */
export async function serviceCommands(): Promise<{
  trusted: boolean; setting: unknown; agreement(repo: string): AgreementState | undefined; variables(repo: string): string | undefined;
}> {
  const now = await reading();
  return {
    trusted: now.trusted, setting: now.setting, agreement: repo => now.of(repo)?.state,
    variables: repo => {
      const found = now.of(repo);
      return found && variablesFingerprint(found.terms.env);
    }
  };
}

/**
 * The worktree set-up or check commands of a repository with the agreement to them, from one read: the commands that
 * run are the list whose state was worked out. No command in an untrusted workspace.
 */
export async function commandList(kind: ListKind, repo: string): Promise<CommandList> {
  const found = (await reading()).listOf(kind, repo);
  return found ? { commands: found.terms.commands, agreement: found.state, from: found.from } : { commands: [] };
}

/** The state of every kind of commands of a repository from one read, for the check of the setup. */
export async function commandStates(): Promise<{ trusted: boolean; services: unknown; state(kind: CommandKind, repo: string): AgreementState | undefined }> {
  const now = await reading();
  return { trusted: now.trusted, services: now.setting, state: (kind, repo) => kind === 'services' ? now.of(repo)?.state : now.listOf(kind, repo)?.state };
}

/** Every repository of the workspace, found as the Squad view finds them. */
async function workspaceRepos(places: readonly LabeledRoot[]): Promise<string[]> {
  if (!places.length) return [];
  const tops = new Set(places.map(root => root.path));
  return workspaceRepositories(places, path => git(['rev-parse', '--show-toplevel'], path)
    .then(top => tops.has(path) || relative(top.trim(), path) === '', () => false));
}

/** The repositories of the workspace that have an entry in `setting`, found as the Squad view finds them. */
async function repositories(setting: unknown): Promise<string[]> {
  if (!setting || typeof setting !== 'object' || !Object.keys(setting).length) return [];
  return (await workspaceRepos(roots())).filter(repo => serviceEntry(setting, repo));
}

/** A setting with a value that can give commands: a list or an object that is not empty. */
const holds = (value: unknown) => Boolean(value && typeof value === 'object' && Object.keys(value).length);

/**
 * The repositories a list of this kind can be for: every repository of the workspace, and for the checks the workspace
 * folder itself, which the Verify stage checks without a run whether or not it is a repository.
 */
async function listRepositories(now: Reading, kind: ListKind): Promise<string[]> {
  const found = await workspaceRepos(now.places);
  return kind === 'checks' && now.places.length && !found.includes('.') ? ['.', ...found] : found;
}

/** One repository's commands of one kind as every answer gives them, whatever the kind. */
interface Found {
  kind: CommandKind;
  repo: string;
  key: string;
  from: string;
  state: AgreementState;
  terms: AgreedService | AgreedCommands;
  question(): { title: string; detail: string };
}

function found(now: Reading, kind: CommandKind, repo: string): Found | undefined {
  if (kind === 'services') {
    const entry = now.of(repo);
    return entry && {
      kind, repo, key: entry.key, from: `${servicesSetting}["${entry.key}"]`, state: entry.state, terms: entry.terms,
      question: () => agreementText(repo, entry.terms, entry.state.state === 'changed' ? entry.agreed : undefined,
        sourceFile([{ levels: now.list, takes: value => Boolean(serviceEntry(value, repo)) }]))
    };
  }
  const list = now.listOf(kind, repo);
  return list && {
    kind, repo, key: list.from, from: list.from, state: list.state, terms: list.terms,
    question: () => {
      const parts = decidingSettings(kind, repo, list.source, inOtherFolder(repo, now.otherLabels)).map(([name, takes]) => ({ levels: now.levels[name], takes }));
      return listAgreementText(kind, repo, list.terms, list.state.state === 'changed' ? list.agreed : undefined, listSource(list, sourceFile(parts)));
    }
  };
}

/**
 * Whether a workspace level (the workspace settings, the workspace file, a folder's settings) holds a value of a
 * setting of the lists. Without one, every list is the person's own and none waits.
 */
function listsFromWorkspace(now: Reading): boolean {
  return listNames.some(name => now.levels[name].some(item => item.workspaceValue !== undefined || item.workspaceFolderValue !== undefined));
}

/**
 * Every repository with commands of the kinds asked for, in the order they are asked: services, then set-up, then
 * checks. The repositories are looked for only when one can have such commands: a service entry, or a list setting
 * with a value. `waiting` is for a caller that wants only what waits for an agreement: then the lists are looked at
 * only when a workspace level holds a value of their settings, since the allowed commands by default always hold one.
 */
async function everything(now: Reading, { kinds = commandKinds, waiting = false }: { kinds?: readonly CommandKind[]; waiting?: boolean } = {}): Promise<Found[]> {
  const services = kinds.includes('services') && holds(now.setting);
  // No list runs in an untrusted workspace, so none has a state there.
  const lists = now.trusted && (waiting ? listsFromWorkspace(now) : listNames.some(name => holds(now.lists[name])));
  const setup = lists && kinds.includes('setup');
  const checks = lists && kinds.includes('checks');
  if (!services && !setup && !checks) return [];
  const repos = await workspaceRepos(now.places);
  const checked = now.places.length && !repos.includes('.') ? ['.', ...repos] : repos;
  const items: (Found | undefined)[] = [
    ...(services ? repos.filter(repo => serviceEntry(now.setting, repo)).map(repo => found(now, 'services', repo)) : []),
    ...(setup ? repos.map(repo => found(now, 'setup', repo)) : []),
    ...(checks ? checked.map(repo => found(now, 'checks', repo)) : [])
  ];
  return items.filter((item): item is Found => item !== undefined);
}

/** An entry that waits for an agreement. */
type Waiting = Found & { state: Exclude<AgreementState, { state: 'own' } | { state: 'agreed' }> };

function waits(item: Found | undefined): item is Waiting {
  return item?.state.state === 'needed' || item?.state.state === 'changed';
}

/** The kept agreements of one kind. */
function keptOf(raw: unknown, kind: CommandKind): Record<string, AgreedService | AgreedCommands> {
  return kind === 'services' ? storedSetting(raw) : storedLists(raw, kind);
}

/**
 * The repositories whose service the runs of this workspace have running now: `kept` with the stop command it was
 * started with, `bare` without one, as a version before the agreement to service commands started it.
 */
function running(runs: readonly Pick<RunRecord, 'services'>[]): { kept: string[]; bare: string[] } {
  const open = runs.flatMap(run => (run.services ?? []).filter(item => item.started && !item.stopped));
  const of = (items: typeof open) => [...new Set(items.map(item => item.repo))];
  return { kept: of(open.filter(item => item.stop !== undefined)), bare: of(open.filter(item => item.stop === undefined)) };
}

/**
 * The agreement of a person at this computer to the commands that come from a workspace settings file and that xDev
 * AI runs by itself (docs/specs/2026-12-10-command-agreement-design.md): the services, the worktree set-up commands
 * and the checks. The store, the key of its hashes, the commands **Review Workspace Commands** and **Withdraw
 * Agreement to Workspace Commands**, and the warning when an entry waits. Split from command-agreement.ts as
 * knowledge-command.ts is from knowledge.ts.
 */
export function registerCommandAgreement(
  context: vscode.ExtensionContext,
  squad: { commandAgreement?: SquadCommandAgreement; snapshot(): { runs: readonly Pick<RunRecord, 'services'>[] }; forgetSetup?(): void },
  audit: Audit, changed: () => void = () => {}
): void {
  state = context.workspaceState;
  secrets = context.secrets;
  keyLoad = undefined;

  /** The kept findings of a pending plan were worked out with the old state: they are dropped, and the views drawn again. */
  const after = () => {
    squad.forgetSetup?.();
    changed();
  };

  async function keep(kind: CommandKind, repo: string, terms: AgreedService | AgreedCommands, via: 'user' | 'mcp'): Promise<void> {
    const raw = state?.get<unknown>(agreedKey);
    const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const setting = kindSetting[kind];
    await state?.update(agreedKey, { ...base, [setting]: { ...keptOf(raw, kind), [repo]: terms } });
    // Names only: the hash of a value is not written to the log either.
    const details = 'start' in terms
      ? { setting, repo, folder: terms.root, start: terms.start, ready: terms.ready, stop: terms.stop, variables: Object.keys(terms.env) }
      : { setting, repo, folder: terms.root, commands: terms.commands };
    void Promise.resolve(audit.record(via, 'commands_agree', true, details)).catch(() => undefined);
  }

  const agreement: SquadCommandAgreement = {
    async list(kinds) {
      const now = await reading();
      return (await everything(now, { kinds })).map((item): AgreementItem => ({
        commands: item.kind, repo: item.repo, from: item.from, ...(item.kind === 'services' ? { key: item.key } : {}), state: item.state.state,
        ...(item.state.state === 'changed' ? { changed: item.state.changed } : {})
      }));
    },
    async pending() {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace first: no command of its settings runs until then.');
      const now = await reading();
      const pending: PendingAgreement[] = [];
      for (const item of await everything(now, { waiting: true })) {
        if (!waits(item)) continue;
        const { title, detail } = item.question();
        pending.push({
          commands: item.kind, repo: item.repo, key: item.key, state: item.state.state, ...(item.state.state === 'changed' ? { changed: item.state.changed } : {}),
          title, detail, terms: item.terms
        });
      }
      return pending;
    },
    async agree(kind, repo, shown, via) {
      // Read once more: what is kept is what the person read, or nothing.
      const item = found(await reading(), kind, repo);
      if (!item || JSON.stringify(item.terms) !== JSON.stringify(shown)) return false;
      if (item.state.state !== 'own') await keep(kind, repo, item.terms, via);
      after();
      void warn();
      return true;
    },
    async folders(setting, value) {
      const kind = settingKind(setting);
      if (kind === 'services') {
        const places = roots();
        return (await repositories(value)).flatMap((repo): WrittenFolder[] => {
          const entry = serviceEntry(value, repo);
          const folder = resolveRepository(places, repo);
          return entry && folder ? [{ repo, key: entry.key, folder }] : [];
        });
      }
      if (!kind) return [];
      const now = await reading();
      // Nothing of the lists runs in an untrusted workspace, so its yes agrees to nothing.
      if (!now.trusted) return [];
      return (await listRepositories(now, kind)).flatMap((repo): WrittenFolder[] => {
        const folder = resolveRepository(now.places, repo);
        return folder && writtenList(setting, value, repo, now.lists, now.otherLabels).length ? [{ repo, key: repo, folder }] : [];
      });
    },
    async agreeWritten(setting, value, folders, via) {
      const kind = settingKind(setting);
      if (!kind) return [];
      const now = await reading();
      const agreed: string[] = [];
      if (kind === 'services') {
        for (const repo of await repositories(value)) {
          const shown = serviceEntry(value, repo);
          const entry = now.of(repo);
          // An own entry needs nothing, and one agreed to as it is has nothing to add.
          if (!shown || readServiceProblem(value, repo) || !entry || entry.state.state === 'own' || entry.state.state === 'agreed') continue;
          // The folder is part of what is agreed to: only the one the confirmation showed for this repository.
          const folder = folders.find(item => item.repo === repo)?.folder;
          if (!folder || !samePath(folder, entry.terms.root)) continue;
          // The entry in effect must be the one the confirmation showed, whatever else the settings hold.
          const terms = serviceTerms(shown.entry, entry.terms.root, now.key);
          if (!terms || JSON.stringify(terms) !== JSON.stringify(entry.terms)) continue;
          await keep(kind, repo, terms, via);
          agreed.push(repo);
        }
      } else {
        for (const shown of folders) {
          const list = now.listOf(kind, shown.repo);
          if (!list || list.state.state === 'own' || list.state.state === 'agreed' || !samePath(shown.folder, list.terms.root)) continue;
          // The list in effect must be what the written value gives this repository, whatever setting it now comes from.
          if (JSON.stringify(writtenList(setting, value, shown.repo, now.lists, now.otherLabels)) !== JSON.stringify(list.terms.commands)) continue;
          await keep(kind, shown.repo, list.terms, via);
          agreed.push(shown.repo);
        }
      }
      if (agreed.length) {
        after();
        void warn();
      }
      return agreed;
    },
    async withdrawal() {
      const raw = state?.get<unknown>(agreedKey);
      const agreed: AgreementOf[] = commandKinds.flatMap(kind => Object.keys(keptOf(raw, kind)).map(repo => ({ commands: kind, repo })));
      const services = agreed.filter(item => item.commands === 'services').map(item => item.repo);
      const up = running(squad.snapshot().runs);
      // A service without a kept stop is stopped with the agreed entry's stop: after withdrawing, with none.
      const stranded = up.bare.filter(repo => services.includes(repo));
      return {
        agreed,
        title: 'Withdraw the agreement to the commands of this workspace?',
        detail: `${agreed.length ? `Agreed to now on this computer: ${agreed.map(item => `the ${commandsNoun(item.commands)} of ${repositoryLabel(item.repo)}`).join(', ')}.` : 'Nothing is agreed to now.'} `
          + 'Afterwards no command that comes from the workspace settings runs until a person here reads it and agrees again. Commands of your own user settings run as before.'
          + (up.kept.length ? `\n\nRunning now: the service of ${up.kept.map(repositoryLabel).join(', ')}. Each keeps the stop command it was started with, which still runs when its run is finished or removed.` : '')
          + (stranded.length ? `\n\nRunning now, started by an earlier version of xDev AI that kept no stop command: the service of ${stranded.map(repositoryLabel).join(', ')}. After withdrawing, xDev AI cannot stop it until a person here agrees to its commands again; removing its run then asks to leave it running.` : '')
      };
    },
    async withdraw(via) {
      const raw = state?.get<unknown>(agreedKey);
      const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw as Record<string, unknown> } : {};
      const withdrawn: AgreementOf[] = [];
      for (const kind of commandKinds) {
        const repos = Object.keys(keptOf(raw, kind));
        delete base[kindSetting[kind]];
        if (!repos.length) continue;
        withdrawn.push(...repos.map(repo => ({ commands: kind, repo })));
        void Promise.resolve(audit.record(via, 'commands_withdraw', true, { setting: kindSetting[kind], repos })).catch(() => undefined);
      }
      await state?.update(agreedKey, Object.keys(base).length ? base : undefined);
      after();
      void warn();
      return withdrawn;
    }
  };
  squad.commandAgreement = agreement;

  /**
   * Says it when an entry waits for an agreement: once for each state of each entry, and again only after the entry
   * was agreed to, or left the setting, in between. An untrusted workspace says nothing: nothing of it runs.
   * An agreement whose entry left the setting, or whose list has no command now, is forgotten.
   */
  const warned = new Map<string, 'needed' | 'changed'>();
  warning = Promise.resolve();
  function warn(): Promise<void> {
    warning = warning.then(async () => {
      if (!vscode.workspace.isTrusted) {
        warned.clear();
        return;
      }
      const now = await reading();
      const raw = state?.get<unknown>(agreedKey);
      const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw as Record<string, unknown> } : {};
      let forgot = false;
      for (const kind of commandKinds) {
        const kept = keptOf(raw, kind);
        const gone = Object.keys(kept).filter(repo => kind === 'services' ? !serviceEntry(now.setting, repo) : !now.listOf(kind, repo));
        if (!gone.length) continue;
        for (const repo of gone) delete kept[repo];
        base[kindSetting[kind]] = kept;
        forgot = true;
      }
      if (forgot) await state?.update(agreedKey, base);
      const waiting = new Map<string, Waiting>();
      for (const item of await everything(now, { waiting: true })) if (waits(item)) waiting.set(`${item.kind}\n${item.repo}`, item);
      for (const key of [...warned.keys()]) if (!waiting.has(key)) warned.delete(key);
      const fresh = [...waiting].filter(([key, item]) => warned.get(key) !== item.state.state);
      for (const [key, item] of fresh) warned.set(key, item.state.state);
      if (!fresh.length) return;
      const items = fresh.map(([, item]) => item);
      const text = items.map(item => item.state.state === 'changed'
        ? `The ${commandsNoun(item.kind)} of ${repositoryLabel(item.repo)} changed since they were agreed to on this computer (${partsText(item.state.changed)}).`
        : `The ${commandsNoun(item.kind)} of ${repositoryLabel(item.repo)} come from the workspace settings and are not agreed to on this computer.`).join(' ');
      const end = items.every(item => item.kind !== 'checks') ? 'No step can start there until you read and agree to them.'
        : items.every(item => item.kind === 'checks') ? 'The checks of a run there fail until you read and agree to them.'
          : 'Nothing of them runs until you read and agree to them.';
      void Promise.resolve(vscode.window.showWarningMessage(`${text} ${end}`, reviewLabel))
        .then(picked => picked === reviewLabel ? vscode.commands.executeCommand(reviewCommand) : undefined)
        .then(undefined, () => undefined);
    }).catch(() => undefined);
    return warning;
  }

  /** One question per repository and kind that waits, one after the other. Closing one keeps nothing for it and goes on to the next. */
  async function review(): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace to review its commands. No command of its settings runs until then.');
    const pending = await agreement.pending();
    if (!pending.length) {
      void vscode.window.showInformationMessage('No command of this workspace waits for your agreement: each is agreed to on this computer or comes from your own settings.');
      return;
    }
    for (const item of pending) {
      const answer = await vscode.window.showWarningMessage(item.title, { modal: true, detail: item.detail }, 'Agree');
      if (answer !== 'Agree') continue;
      if (!await agreement.agree(item.commands, item.repo, item.terms, 'user')) {
        void vscode.window.showWarningMessage(`The ${commandsNoun(item.commands)} of ${repositoryLabel(item.repo)} changed while the question was open, so nothing was agreed. Run “xDev AI: ${reviewTitle}” again.`);
      }
    }
  }

  async function withdraw(): Promise<void> {
    const asked = await agreement.withdrawal();
    if (!asked.agreed.length) {
      void vscode.window.showInformationMessage('No command is agreed to in this workspace on this computer.');
      return;
    }
    if (await vscode.window.showWarningMessage(asked.title, { modal: true, detail: asked.detail }, 'Withdraw') !== 'Withdraw') return;
    await agreement.withdraw('user');
    void vscode.window.showInformationMessage('The agreement to the commands of this workspace is withdrawn.');
  }

  const watched = [servicesSetting, ...Object.values(listSettingKeys)];
  const guarded = (task: () => Promise<void>) => () => task().catch(error => { void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)); });
  context.subscriptions.push(
    vscode.commands.registerCommand(reviewCommand, guarded(review)),
    vscode.commands.registerCommand('xdevAi.squad.withdrawCommands', guarded(withdraw)),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!watched.some(key => event.affectsConfiguration(key))) return;
      after();
      void warn();
    }),
    // A folder added to the workspace can bring repositories whose commands the workspace file already names.
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      after();
      void warn();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void warn())
  );
  // At the start too: an entry that came with a pull while the window was closed is said, not found at the first step.
  void warn();
}
