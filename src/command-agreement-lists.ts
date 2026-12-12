import {
  agreementTitle, checksSetting, kindSetting, repositoryChecksSetting, samePath, setupSetting,
  type AgreedCommands, type AgreementPart, type AgreementState, type CommandKind, type InspectedSetting
} from './command-agreement';
import { inOtherFolder, listKey, repositoryKeys, repositoryLists, verifyPlanFor, type VerifySource } from './squad-verify';
import { readCommands } from './squad-worker';

/**
 * The agreement to the worktree set-up and check commands, the second pull request of
 * docs/specs/2026-12-10-command-agreement-design.md. For these an entry is the list of one repository, and what is
 * agreed is the commands that would run for it, whatever setting they come from. Plain values in and out, as in
 * command-agreement.ts: nothing here reads a setting or the workspace state.
 */
export type ListKind = Exclude<CommandKind, 'services'>;

/** The settings the two lists are read from, as get() gives them. */
export interface ListSettings {
  worktreeSetupCommands: unknown;
  verifyCommands: unknown;
  repositoryVerifyCommands: unknown;
  workerAllowedCommands: unknown;
  repositoryAllowedCommands: unknown;
}
export type ListSettingName = keyof ListSettings;

/** The full key of each. */
export const listSettingKeys: Readonly<Record<ListSettingName, string>> = {
  worktreeSetupCommands: setupSetting, verifyCommands: checksSetting, repositoryVerifyCommands: repositoryChecksSetting,
  workerAllowedCommands: 'xdevAi.squad.workerAllowedCommands', repositoryAllowedCommands: 'xdevAi.squad.repositoryAllowedCommands'
};

/** The workspace levels of each of those settings (inspect()): the workspace, then each folder. */
export type ListLevels = Readonly<Record<ListSettingName, readonly InspectedSetting[]>>;

/** A key of xdevAi.squad.worktreeSetupCommands as it is read: no slash at the end, '.' for the workspace folder. */
const setupKeyOf = (repo: string) => repo.trim().replace(/\/+$/, '') || '.';

/**
 * The lists of xdevAi.squad.worktreeSetupCommands by key: '*' when the setting is one list for every repository, else
 * the repository's path ('.' for the workspace folder) or folder name.
 */
export function setupLists(configured: unknown): Record<string, unknown[]> {
  if (Array.isArray(configured)) return { '*': configured };
  if (!configured || typeof configured !== 'object') return {};
  return Object.fromEntries(Object.entries(configured as Record<string, unknown>).flatMap(([repo, commands]) =>
    Array.isArray(commands) && repo.trim() ? [[setupKeyOf(repo), commands]] : []));
}

/** Every key of a value of that setting, read as setupLists() reads it, whatever it holds (repositoryKeys() in squad-verify.ts). */
export function setupKeys(configured: unknown): Record<string, true> {
  if (Array.isArray(configured)) return { '*': true };
  if (!configured || typeof configured !== 'object') return {};
  return Object.fromEntries(Object.keys(configured).filter(repo => repo.trim()).map(repo => [setupKeyOf(repo), true]));
}

/** The key of the set-up list a repository gets: '*', else its path, else its folder name. */
export function setupKey(lists: Readonly<Record<string, unknown>>, repo: string): string | undefined {
  return ['*', repo, repo.split('/').at(-1)!].find(key => Object.hasOwn(lists, key));
}

/** The set-up commands that run in a new worktree of a repository, in order: never "*", at most 12. */
export function setupCommandsOf(configured: unknown, repo: string): string[] {
  const lists = setupLists(configured);
  const key = setupKey(lists, repo);
  return readCommands(key === undefined ? [] : lists[key]).commands.filter(command => command !== '*').slice(0, 12);
}

/** Whether a workspace level of a setting holds a value that `takes` reads for the repository. */
function fromWorkspace(levels: readonly InspectedSetting[], takes: (value: unknown) => boolean): boolean {
  return levels.some(item => takes(item.workspaceValue) || takes(item.workspaceFolderValue));
}

/**
 * Whether a workspace-level value of a setting keyed by repository decides the repository's list. VS Code joins an
 * object setting of the user and the workspace key by key: a key of the repository replaces the person's list of that
 * key whatever it holds, and a value that is not an object replaces all of them. An object without such a key, `{}`
 * too, leaves the person's lists as they are.
 */
function keyedBy(keys: (value: unknown) => Record<string, true>, key: (keys: Record<string, true>, repo: string) => string | undefined, repo: string) {
  return (value: unknown) => value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value) || key(keys(value), repo) !== undefined);
}

/**
 * The settings that decide a repository's list, each with what it reads of a value. The checks are read in order until
 * one supplies them: the repository's own list, the verify commands, then the allowed commands that look like checks
 * (in a folder after the first, only its own). A later setting decides only when the earlier ones supply nothing, and
 * a workspace-level value of an earlier one can be what makes them supply nothing, so each one up to the source counts.
 */
export function decidingSettings(kind: ListKind, repo: string, source: VerifySource | undefined, other: boolean): [ListSettingName, (value: unknown) => boolean][] {
  if (kind === 'setup') return [['worktreeSetupCommands', keyedBy(setupKeys, setupKey, repo)]];
  const any = (value: unknown) => value !== undefined;
  const own = keyedBy(repositoryKeys, listKey, repo);
  const found: [ListSettingName, (value: unknown) => boolean][] = [['repositoryVerifyCommands', own]];
  if (source !== 'own') found.push(['verifyCommands', any]);
  if (source === 'allowed') {
    if (!other) found.push(['workerAllowedCommands', any]);
    found.push(['repositoryAllowedCommands', own]);
  }
  return found;
}

/**
 * Whether only the person's own settings decide the list: no workspace-level value (the workspace settings, the
 * workspace file, a folder's settings) of a setting that decides it reads anything for the repository.
 */
export function ownList(levels: ListLevels, deciding: readonly [ListSettingName, (value: unknown) => boolean][]): boolean {
  return !deciding.some(([name, takes]) => fromWorkspace(levels[name], takes));
}

/** What differs between a list now and what was agreed: its folder, and its commands or their order. */
export function listChanges(terms: AgreedCommands, agreed: AgreedCommands, platform: NodeJS.Platform = process.platform): AgreementPart[] {
  const parts: AgreementPart[] = [];
  if (!samePath(terms.root, agreed.root, platform)) parts.push('folder');
  if (terms.commands.length !== agreed.commands.length || terms.commands.some((command, index) => command !== agreed.commands[index])) parts.push('commands');
  return parts;
}

/** The state of a list: own, agreed, never agreed, or changed with the parts that changed. */
export function listState(terms: AgreedCommands, agreed: AgreedCommands | undefined, own: boolean, platform: NodeJS.Platform = process.platform): AgreementState {
  if (own) return { state: 'own' };
  if (!agreed) return { state: 'needed' };
  const changed = listChanges(terms, agreed, platform);
  return changed.length ? { state: 'changed', changed } : { state: 'agreed' };
}

/** A kept list, or undefined for anything that is not one. */
export function storedList(value: unknown): AgreedCommands | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { root, commands } = value as Record<string, unknown>;
  if (typeof root !== 'string' || !Array.isArray(commands) || !commands.every(item => typeof item === 'string')) return undefined;
  return { root, commands: [...commands] as string[] };
}

/** The kept lists of one kind, read from what workspaceState holds; anything else is no agreement. */
export function storedLists(store: unknown, kind: ListKind): Record<string, AgreedCommands> {
  const kept = store && typeof store === 'object' && !Array.isArray(store) ? (store as Record<string, unknown>)[kindSetting[kind]] : undefined;
  if (!kept || typeof kept !== 'object' || Array.isArray(kept)) return {};
  return Object.fromEntries(Object.entries(kept).flatMap(([repo, value]) => {
    const terms = storedList(value);
    return terms ? [[repo, terms]] : [];
  }));
}

/** Where the checks of a repository are written, for the check that fails in their place. */
function checksFrom(source: VerifySource, repo: string, settings: ListSettings, other: boolean): string {
  if (source === 'own') return `${repositoryChecksSetting}["${listKey(repositoryLists(settings.repositoryVerifyCommands), repo)}"]`;
  if (source === 'workspace') return checksSetting;
  return other ? `${listSettingKeys.repositoryAllowedCommands}["${listKey(repositoryLists(settings.repositoryAllowedCommands), repo)}"]` : listSettingKeys.workerAllowedCommands;
}

/** The checks a repository runs, from the values of the settings (verifyPlanFor in squad-verify.ts). */
function checksOf(settings: ListSettings, repo: string, otherLabels: readonly string[]) {
  return verifyPlanFor({
    trusted: true, otherLabels, repo, verifyCommands: settings.verifyCommands, repositoryVerifyCommands: settings.repositoryVerifyCommands,
    workerAllowedCommands: settings.workerAllowedCommands, repositoryAllowedCommands: settings.repositoryAllowedCommands
  });
}

/** One repository's list with its terms and state; undefined when no command of the kind would run there. */
export interface ListAgreement {
  kind: ListKind;
  repo: string;
  /** Where the list is written, such as `xdevAi.sdlc.repositoryVerifyCommands["api"]`. */
  from: string;
  /** For the checks: which setting supplies them (verifyFor). */
  source?: VerifySource;
  /** The settings that decide the list: a workspace-level value of one makes it the workspace's. */
  deciding: ListSettingName[];
  terms: AgreedCommands;
  agreed?: AgreedCommands;
  state: AgreementState;
}

/**
 * The agreement to one repository's worktree set-up or check commands, from one read of the settings: the commands
 * that would run there, the folder, where they come from, and the state. Nothing runs in an untrusted workspace, and
 * a list with no command has no state.
 */
export function listAgreement(input: {
  kind: ListKind; repo: string; root: string | undefined; trusted: boolean; otherLabels: readonly string[];
  settings: ListSettings; levels: ListLevels; store: unknown; platform?: NodeJS.Platform;
}): ListAgreement | undefined {
  const { kind, repo, settings } = input;
  if (!input.trusted) return undefined;
  const other = inOtherFolder(repo, input.otherLabels);
  let commands: string[];
  let from: string;
  let source: VerifySource | undefined;
  if (kind === 'setup') {
    const key = setupKey(setupLists(settings.worktreeSetupCommands), repo);
    commands = setupCommandsOf(settings.worktreeSetupCommands, repo);
    from = key === '*' ? setupSetting : `${setupSetting}["${key}"]`;
  } else {
    const plan = checksOf(settings, repo, input.otherLabels);
    commands = plan.commands;
    source = plan.source;
    from = checksFrom(plan.source, repo, settings, other);
  }
  if (!commands.length) return undefined;
  const deciding = decidingSettings(kind, repo, source, other);
  const terms: AgreedCommands = { root: input.root ?? '', commands };
  const agreed = storedLists(input.store, kind)[repo];
  return {
    kind, repo, from, ...(source ? { source } : {}), deciding: deciding.map(([name]) => name), terms, ...(agreed ? { agreed } : {}),
    state: listState(terms, agreed, ownList(input.levels, deciding), input.platform)
  };
}

/**
 * The commands `value` supplies to a repository when it is written to `setting`, the other settings as they are; empty
 * when the repository's list would come from elsewhere. What xdev_settings_set shows, and agrees to, for it.
 */
export function writtenList(setting: string, value: unknown, repo: string, settings: ListSettings, otherLabels: readonly string[]): string[] {
  if (setting === setupSetting) return setupCommandsOf(value, repo);
  const wanted: VerifySource | undefined = setting === checksSetting ? 'workspace' : setting === repositoryChecksSetting ? 'own' : undefined;
  if (!wanted) return [];
  const plan = checksOf({ ...settings, [setting === checksSetting ? 'verifyCommands' : 'repositoryVerifyCommands']: value }, repo, otherLabels);
  return plan.source === wanted ? plan.commands : [];
}

/** What the question says the list comes from: the setting, and the file that carries it. */
export function listSource(found: Pick<ListAgreement, 'kind' | 'source' | 'from'>, file: string): string {
  return found.kind === 'checks' && found.source === 'allowed'
    ? `the allowed commands that look like checks (${found.from}), because no check is set in ${checksSetting}, in ${file}`
    : `${found.from} in ${file}`;
}

const ends: Readonly<Record<ListKind, string>> = {
  setup: 'xDev AI runs these commands on this computer once in each new worktree of a run, before its first worker, and again without a question until they change.',
  checks: 'xDev AI runs these commands on this computer as the checks of a run (Run Checks, xdev_squad_verify and the Verify stage), and again without a question until they change.'
};

/**
 * The question for one repository's list, as agreementText() is for a service: where it comes from, the folder, and
 * every command whole on its own line, in the order they run, with the agreed ones under them when they changed.
 * What is shown is exactly what is kept on Agree.
 */
export function listAgreementText(
  kind: ListKind, repo: string, terms: AgreedCommands, agreed: AgreedCommands | undefined, source: string, platform: NodeJS.Platform = process.platform
): { title: string; detail: string } {
  const block = (label: string, commands: readonly string[]) => commands.length
    ? commands.map((command, index) => `${(index ? '' : label).padEnd(8)}${command}`)
    : [`${label.padEnd(8)}(none)`];
  const changed = agreed ? listChanges(terms, agreed, platform) : [];
  const lines = [`${'folder:'.padEnd(8)}${terms.root}`];
  if (agreed && changed.includes('folder')) lines.push(`  was:  ${agreed.root}`);
  lines.push(...block('run:', terms.commands));
  if (agreed && changed.includes('commands')) lines.push(...block('  was:', agreed.commands));
  return {
    title: agreementTitle(repo, kind),
    detail: `They come from ${source}, which the repository can carry.\n\n${lines.join('\n')}\n\n${ends[kind]}`
  };
}
