import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import {
  agreementText, readServiceProblem, repositoryLabel, partsText, samePath, serviceAgreement, servicesSetting, serviceTerms, storedSetting, variablesFingerprint,
  type WrittenFolder, type AgreedService, type AgreementState, type InspectedSetting, type PendingAgreement, type ServiceAgreement, type SquadCommandAgreement
} from './command-agreement';
import { labelRoots, resolveRepository, workspaceRepositories, type LabeledRoot } from './squad-codegraph';
import { serviceEntry } from './squad-services';
import { git } from './squad-worktree';
import type { RunRecord } from './squad-chat';

interface Audit { record(source: 'user' | 'mcp', action: string, ok: boolean, details?: Record<string, unknown>): Promise<void> | void }

/** What a person agreed to on this computer, per setting and per repository (AgreementStore). Values only as keyed hashes. */
const agreedKey = 'xdevAi.commands.agreed';
/** The key of the hashes: 32 random bytes made once, kept where xDev AI keeps its tokens. */
const secretKey = 'xdevAi.commands.hashKey';
const reviewCommand = 'xdevAi.squad.reviewCommands';
const reviewLabel = 'Review Service Commands';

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

/** The workspace levels of the setting: the workspace (settings or .code-workspace file), and each folder's own settings. */
function inspected(): InspectedSetting[] {
  const of = (scope?: vscode.Uri): InspectedSetting => {
    const found = vscode.workspace.getConfiguration('xdevAi.squad', scope).inspect<unknown>('services');
    return { workspaceValue: found?.workspaceValue, workspaceFolderValue: found?.workspaceFolderValue };
  };
  return [of(), ...(vscode.workspace.workspaceFolders ?? []).map(folder => of(folder.uri))];
}

/** Where a repository's entry comes from, for the question. */
function sourceOf(repo: string, list: readonly InspectedSetting[]): string {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const at = list.findIndex((item, index) => index > 0 && serviceEntry(item.workspaceFolderValue, repo));
  if (at > 0 && folders[at - 1]) return `the settings of the folder “${folders[at - 1].name}” (.vscode/settings.json)`;
  const file = vscode.workspace.workspaceFile;
  return file?.scheme === 'file' ? `the workspace file ${basename(file.fsPath)}` : 'the workspace settings (.vscode/settings.json)';
}

/** One read of the setting, its workspace levels, the kept agreements and the folders: what every answer of one action comes from. */
interface Reading {
  trusted: boolean;
  setting: unknown;
  list: InspectedSetting[];
  places: LabeledRoot[];
  key: Uint8Array;
  of(repo: string): ServiceAgreement | undefined;
}

async function reading(): Promise<Reading> {
  const services = () => vscode.workspace.getConfiguration('xdevAi.squad').get<unknown>('services') ?? {};
  const first = services();
  // No entry, no hash: the key is made only when there is something to keep. It is awaited before the read, so that
  // the setting, its workspace levels, the store and the folders are of one moment: a setting read before the wait
  // and its levels after it could make an entry from a workspace file look like the person's own.
  const key = first && typeof first === 'object' && Object.keys(first).length ? await hashKey() : new Uint8Array(0);
  const setting = services();
  const list = inspected();
  const store = state?.get<unknown>(agreedKey);
  const places = roots();
  const trusted = vscode.workspace.isTrusted;
  return {
    trusted, setting, list, places, key,
    of: repo => serviceAgreement({ setting, inspected: list, repo, root: resolveRepository(places, repo), store, key })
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

/** The repositories of the workspace that have an entry in `setting`, found as the Squad view finds them. */
async function repositories(setting: unknown): Promise<string[]> {
  if (!setting || typeof setting !== 'object' || !Object.keys(setting).length) return [];
  const places = roots();
  if (!places.length) return [];
  const tops = new Set(places.map(root => root.path));
  const found = await workspaceRepositories(places, path => git(['rev-parse', '--show-toplevel'], path)
    .then(top => tops.has(path) || relative(top.trim(), path) === '', () => false));
  return found.filter(repo => serviceEntry(setting, repo));
}

function waits(found: ServiceAgreement | undefined): found is ServiceAgreement & { state: { state: 'needed' } | { state: 'changed' } } {
  return found?.state.state === 'needed' || found?.state.state === 'changed';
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
 * The agreement of a person at this computer to the service commands that come from a workspace settings file
 * (docs/specs/2026-12-10-command-agreement-design.md): the store, the key of its hashes, the commands
 * **Review Service Commands** and **Withdraw Agreement to Service Commands**, and the warning when an entry waits.
 * Split from command-agreement.ts as knowledge-command.ts is from knowledge.ts.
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

  async function keep(repo: string, terms: AgreedService, via: 'user' | 'mcp'): Promise<void> {
    const raw = state?.get<unknown>(agreedKey);
    const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    await state?.update(agreedKey, { ...base, [servicesSetting]: { ...storedSetting(raw), [repo]: terms } });
    // Names only: the hash of a value is not written to the log either.
    void Promise.resolve(audit.record(via, 'commands_agree', true, {
      setting: servicesSetting, repo, folder: terms.root, start: terms.start, ready: terms.ready, stop: terms.stop, variables: Object.keys(terms.env)
    })).catch(() => undefined);
  }

  const agreement: SquadCommandAgreement = {
    async list() {
      const now = await reading();
      return (await repositories(now.setting)).flatMap(repo => {
        const found = now.of(repo);
        return found ? [{ repo, key: found.key, state: found.state.state, ...(found.state.state === 'changed' ? { changed: found.state.changed } : {}) }] : [];
      });
    },
    async pending() {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace first: no service command of its settings runs until then.');
      const now = await reading();
      const pending: PendingAgreement[] = [];
      for (const repo of await repositories(now.setting)) {
        const found = now.of(repo);
        if (!waits(found)) continue;
        const { title, detail } = agreementText(repo, found.terms, found.state.state === 'changed' ? found.agreed : undefined, sourceOf(repo, now.list));
        pending.push({ repo, key: found.key, state: found.state.state, ...(found.state.state === 'changed' ? { changed: found.state.changed } : {}), title, detail, terms: found.terms });
      }
      return pending;
    },
    async agree(repo, shown, via) {
      // Read once more: what is kept is what the person read, or nothing.
      const found = (await reading()).of(repo);
      if (!found || JSON.stringify(found.terms) !== JSON.stringify(shown)) return false;
      if (found.state.state !== 'own') await keep(repo, shown, via);
      after();
      void warn();
      return true;
    },
    async folders(value) {
      const places = roots();
      return (await repositories(value)).flatMap((repo): WrittenFolder[] => {
        const entry = serviceEntry(value, repo);
        const folder = resolveRepository(places, repo);
        return entry && folder ? [{ repo, key: entry.key, folder }] : [];
      });
    },
    async agreeWritten(value, folders, via) {
      const now = await reading();
      const agreed: string[] = [];
      for (const repo of await repositories(value)) {
        const shown = serviceEntry(value, repo);
        const found = now.of(repo);
        // An own entry needs nothing, and one agreed to as it is has nothing to add.
        if (!shown || readServiceProblem(value, repo) || !found || found.state.state === 'own' || found.state.state === 'agreed') continue;
        // The folder is part of what is agreed to: only the one the confirmation showed for this repository.
        const folder = folders.find(item => item.repo === repo)?.folder;
        if (!folder || !samePath(folder, found.terms.root)) continue;
        // The entry in effect must be the one the confirmation showed, whatever else the settings hold.
        const terms = serviceTerms(shown.entry, found.terms.root, now.key);
        if (!terms || JSON.stringify(terms) !== JSON.stringify(found.terms)) continue;
        await keep(repo, terms, via);
        agreed.push(repo);
      }
      if (agreed.length) {
        after();
        void warn();
      }
      return agreed;
    },
    async withdrawal() {
      const agreed = Object.keys(storedSetting(state?.get<unknown>(agreedKey)));
      const up = running(squad.snapshot().runs);
      // A service without a kept stop is stopped with the agreed entry's stop: after withdrawing, with none.
      const stranded = up.bare.filter(repo => agreed.includes(repo));
      return {
        agreed,
        title: 'Withdraw the agreement to the service commands of this workspace?',
        detail: `${agreed.length ? `Agreed to now on this computer: ${agreed.map(repositoryLabel).join(', ')}.` : 'Nothing is agreed to now.'} `
          + 'Afterwards no service command that comes from the workspace settings runs until a person here reads it and agrees again. Entries of your own user settings run as before.'
          + (up.kept.length ? `\n\nRunning now: the service of ${up.kept.map(repositoryLabel).join(', ')}. Each keeps the stop command it was started with, which still runs when its run is finished or removed.` : '')
          + (stranded.length ? `\n\nRunning now, started by an earlier version of xDev AI that kept no stop command: the service of ${stranded.map(repositoryLabel).join(', ')}. After withdrawing, xDev AI cannot stop it until a person here agrees to its commands again; removing its run then asks to leave it running.` : '')
      };
    },
    async withdraw(via) {
      const raw = state?.get<unknown>(agreedKey);
      const agreed = Object.keys(storedSetting(raw));
      const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw as Record<string, unknown> } : {};
      delete base[servicesSetting];
      await state?.update(agreedKey, Object.keys(base).length ? base : undefined);
      void Promise.resolve(audit.record(via, 'commands_withdraw', true, { setting: servicesSetting, repos: agreed })).catch(() => undefined);
      after();
      void warn();
      return agreed;
    }
  };
  squad.commandAgreement = agreement;

  /**
   * Says it when an entry waits for an agreement: once for each state of each entry, and again only after the entry
   * was agreed to, or left the setting, in between. An untrusted workspace says nothing: nothing of it runs.
   * An agreement whose entry left the setting is forgotten.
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
      const kept = storedSetting(raw);
      const gone = Object.keys(kept).filter(repo => !serviceEntry(now.setting, repo));
      if (gone.length) {
        for (const repo of gone) delete kept[repo];
        const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
        await state?.update(agreedKey, { ...base, [servicesSetting]: kept });
      }
      const waiting = new Map<string, ServiceAgreement & { state: { state: 'needed' } | { state: 'changed' } }>();
      for (const repo of await repositories(now.setting)) {
        const found = now.of(repo);
        if (waits(found)) waiting.set(repo, found);
      }
      for (const repo of [...warned.keys()]) if (!waiting.has(repo)) warned.delete(repo);
      const fresh = [...waiting.values()].filter(found => warned.get(found.repo) !== found.state.state);
      for (const found of fresh) warned.set(found.repo, found.state.state);
      if (!fresh.length) return;
      const text = fresh.map(found => found.state.state === 'changed'
        ? `The service commands of ${repositoryLabel(found.repo)} changed since they were agreed to on this computer (${partsText(found.state.changed)}).`
        : `The service commands of ${repositoryLabel(found.repo)} come from the workspace settings and are not agreed to on this computer.`).join(' ');
      void Promise.resolve(vscode.window.showWarningMessage(`${text} No step can start there until you read and agree to them.`, reviewLabel))
        .then(picked => picked === reviewLabel ? vscode.commands.executeCommand(reviewCommand) : undefined)
        .then(undefined, () => undefined);
    }).catch(() => undefined);
    return warning;
  }

  /** One question per repository that waits, one after the other. Closing one keeps nothing for it and goes on to the next. */
  async function review(): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace to review its service commands. No service command of its settings runs until then.');
    const pending = await agreement.pending();
    if (!pending.length) {
      void vscode.window.showInformationMessage('No service command of this workspace waits for your agreement: each is agreed to on this computer or comes from your own settings.');
      return;
    }
    for (const item of pending) {
      const answer = await vscode.window.showWarningMessage(item.title, { modal: true, detail: item.detail }, 'Agree');
      if (answer !== 'Agree') continue;
      if (!await agreement.agree(item.repo, item.terms, 'user')) {
        void vscode.window.showWarningMessage(`The service commands of ${repositoryLabel(item.repo)} changed while the question was open, so nothing was agreed. Run “xDev AI: Review Service Commands” again.`);
      }
    }
  }

  async function withdraw(): Promise<void> {
    const asked = await agreement.withdrawal();
    if (!asked.agreed.length) {
      void vscode.window.showInformationMessage('No service command is agreed to in this workspace on this computer.');
      return;
    }
    if (await vscode.window.showWarningMessage(asked.title, { modal: true, detail: asked.detail }, 'Withdraw') !== 'Withdraw') return;
    await agreement.withdraw('user');
    void vscode.window.showInformationMessage('The agreement to the service commands of this workspace is withdrawn.');
  }

  const guarded = (task: () => Promise<void>) => () => task().catch(error => { void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)); });
  context.subscriptions.push(
    vscode.commands.registerCommand(reviewCommand, guarded(review)),
    vscode.commands.registerCommand('xdevAi.squad.withdrawCommands', guarded(withdraw)),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration(servicesSetting)) return;
      after();
      void warn();
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void warn())
  );
  // At the start too: an entry that came with a pull while the window was closed is said, not found at the first step.
  void warn();
}
