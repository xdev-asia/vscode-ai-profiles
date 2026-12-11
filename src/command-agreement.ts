import { createHash, createHmac } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { entryText, readService, serviceEntry } from './squad-services';

/**
 * The agreement of a person at this computer to the commands that xDev AI runs by itself (S9,
 * docs/specs/2026-12-10-command-agreement-design.md). Plain values in and out: nothing here reads a setting, the
 * workspace state or the secret key. The services are here; the worktree set-up and check commands, whose entry is
 * the list of one repository, are in command-agreement-lists.ts. The store is kept per setting and per repository.
 */
export const servicesSetting = 'xdevAi.squad.services';
export const setupSetting = 'xdevAi.squad.worktreeSetupCommands';
/**
 * The checks of a repository are kept under this key whichever setting supplies them: its own list in
 * xdevAi.sdlc.repositoryVerifyCommands replaces this one, and while both are empty the allowed commands that look
 * like checks stand in. What is agreed is the commands that would run, not the setting they come from.
 */
export const checksSetting = 'xdevAi.sdlc.verifyCommands';
export const repositoryChecksSetting = 'xdevAi.sdlc.repositoryVerifyCommands';

/** The commands an agreement is for: a repository's service, its worktree set-up, or its checks. */
export type CommandKind = 'services' | 'setup' | 'checks';
export const commandKinds: readonly CommandKind[] = ['services', 'setup', 'checks'];

/** The key each kind is kept under in the store. */
export const kindSetting: Readonly<Record<CommandKind, string>> = { services: servicesSetting, setup: setupSetting, checks: checksSetting };

/** The kind of the commands a setting holds, for the settings a person agrees to; undefined for any other. */
export function settingKind(setting: string): CommandKind | undefined {
  return setting === servicesSetting ? 'services' : setting === setupSetting ? 'setup'
    : setting === checksSetting || setting === repositoryChecksSetting ? 'checks' : undefined;
}

const nouns: Readonly<Record<CommandKind, string>> = { services: 'service commands', setup: 'worktree set-up commands', checks: 'check commands' };

/** How a sentence names the commands of a kind, such as "check commands". */
export function commandsNoun(kind: CommandKind): string {
  return nouns[kind];
}

/** The titles of the two commands, as the Command Palette shows them after “xDev AI:”. */
export const reviewTitle = 'Review Workspace Commands';
export const withdrawTitle = 'Withdraw Agreement to Workspace Commands';

/** What a person agreed to for the entry of one repository: the commands as written, and each variable's value as a keyed hash. */
export interface AgreedService {
  /** The repository's folder on this computer. */
  root: string;
  /** As written in the setting, trimmed, before `${runId}` is replaced. */
  start: string;
  ready?: string;
  stop?: string;
  /** Variable name -> HMAC-SHA-256 of its value, under the key kept in the secret storage. Never the value. */
  env: Record<string, string>;
}

/** The parts of an entry that can differ from what was agreed, in the order they are named; `commands` is of a list. */
export type AgreementPart = 'folder' | 'commands' | 'start' | 'ready' | 'stop' | 'variables';
const partOrder: readonly AgreementPart[] = ['folder', 'commands', 'start', 'ready', 'stop', 'variables'];

/**
 * Whether xDev AI may run the commands of an entry: `own` (only the person's user settings name the repository),
 * `agreed`, `needed` (from a workspace file, never agreed) or `changed` (from a workspace file, agreed to another text).
 */
export type AgreementState =
  | { state: 'own' }
  | { state: 'agreed' }
  | { state: 'needed' }
  | { state: 'changed'; changed: AgreementPart[] };

/** What workspaceState keeps under xdevAi.commands.agreed: per setting, per repository as a run knows it. */
export type AgreementStore = Record<string, Record<string, AgreedService>>;

/** Where a setting's value comes from, as VS Code's inspect() gives it; only the workspace levels matter here. */
export interface InspectedSetting {
  workspaceValue?: unknown;
  workspaceFolderValue?: unknown;
}

/** A value of a variable as it is kept: HMAC-SHA-256 with the secret key, never the value. */
export function valueHash(value: string, key: Uint8Array): string {
  return createHmac('sha256', key).update(value, 'utf8').digest('base64');
}

/**
 * A fingerprint of the variables of an entry's terms: a hash of their names and the keyed hashes of their values, never
 * a value. A service keeps the one it was started with, so that its kept stop gets only those variables (part 8).
 */
export function variablesFingerprint(env: Readonly<Record<string, string>>): string {
  return createHash('sha256').update(JSON.stringify(env), 'utf8').digest('base64');
}

/**
 * The terms of an entry as they would be kept: the commands trimmed and before `${runId}` is replaced, the variables
 * by name with the keyed hash of each value, in the order of their names. Undefined for something that is no entry.
 * `readySeconds` is not part of it: it changes a time limit, not what runs.
 */
export function serviceTerms(entry: unknown, root: string, key: Uint8Array): AgreedService | undefined {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const record = entry as Record<string, unknown>;
  if (typeof record.start !== 'string') return undefined;
  const text = (name: 'ready' | 'stop') => typeof record[name] === 'string' ? (record[name] as string).trim() : undefined;
  const ready = text('ready');
  const stop = text('stop');
  const env = record.env && typeof record.env === 'object' && !Array.isArray(record.env) ? record.env as Record<string, unknown> : {};
  return {
    root, start: record.start.trim(), ...(ready !== undefined ? { ready } : {}), ...(stop !== undefined ? { stop } : {}),
    env: Object.fromEntries(Object.keys(env).sort().map(name => [name, valueHash(String(env[name]), key)]))
  };
}

/** The kept terms of a repository, or undefined for anything that is not a kept agreement. */
export function storedTerms(value: unknown): AgreedService | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { root, start, ready, stop, env } = value as Record<string, unknown>;
  if (typeof root !== 'string' || typeof start !== 'string' || (ready !== undefined && typeof ready !== 'string') || (stop !== undefined && typeof stop !== 'string')) return undefined;
  if (!env || typeof env !== 'object' || Array.isArray(env) || !Object.values(env).every(item => typeof item === 'string')) return undefined;
  return { root, start, ...(ready !== undefined ? { ready } : {}), ...(stop !== undefined ? { stop } : {}), env: env as Record<string, string> };
}

/** The kept agreements of one setting, read from what workspaceState holds; anything else is no agreement. */
export function storedSetting(store: unknown, setting = servicesSetting): Record<string, AgreedService> {
  const kept = store && typeof store === 'object' && !Array.isArray(store) ? (store as Record<string, unknown>)[setting] : undefined;
  if (!kept || typeof kept !== 'object' || Array.isArray(kept)) return {};
  return Object.fromEntries(Object.entries(kept).flatMap(([repo, value]) => {
    const terms = storedTerms(value);
    return terms ? [[repo, terms]] : [];
  }));
}

/** Two folders of this computer are the same: resolved, and on Windows without regard to case, the drive letter included. */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') return win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase();
  return posix.resolve(a) === posix.resolve(b);
}

/**
 * Whether only the person's own settings name the repository: no workspace-level value (the workspace settings, the
 * workspace file, the folder's settings) holds a key that resolves to it. A repository both sources name is not.
 */
export function ownEntry(inspected: InspectedSetting | undefined, repo: string): boolean {
  return !serviceEntry(inspected?.workspaceValue, repo) && !serviceEntry(inspected?.workspaceFolderValue, repo);
}

/** What differs between the terms of an entry now and what was agreed; empty when nothing does. */
export function changedParts(terms: AgreedService, agreed: AgreedService, platform: NodeJS.Platform = process.platform): AgreementPart[] {
  const differs = new Set<AgreementPart>();
  if (!samePath(terms.root, agreed.root, platform)) differs.add('folder');
  for (const part of ['start', 'ready', 'stop'] as const) if (terms[part] !== agreed[part]) differs.add(part);
  const names = Object.keys(terms.env);
  if (names.length !== Object.keys(agreed.env).length || names.some(name => !Object.hasOwn(agreed.env, name) || agreed.env[name] !== terms.env[name])) differs.add('variables');
  return partOrder.filter(part => differs.has(part));
}

/** The state of an entry: its own, agreed, never agreed, or changed with the parts that changed. */
export function agreementState(terms: AgreedService, agreed: AgreedService | undefined, own: boolean, platform: NodeJS.Platform = process.platform): AgreementState {
  if (own) return { state: 'own' };
  if (!agreed) return { state: 'needed' };
  const changed = changedParts(terms, agreed, platform);
  return changed.length ? { state: 'changed', changed } : { state: 'agreed' };
}

/** Whether the state lets xDev AI run the entry's commands. */
export function mayRun(state: AgreementState | undefined): boolean {
  return !state || state.state === 'own' || state.state === 'agreed';
}

/** Why a repository's entry is refused (readService), whatever the run; undefined for a usable entry or none. */
export function readServiceProblem(setting: unknown, repo: string): string | undefined {
  return readService(setting, repo, 'agreement').problem;
}

/** One repository's entry with its terms and state; undefined when the setting has no entry for it or the entry is refused. */
export interface ServiceAgreement {
  repo: string;
  /** The key of the setting the entry is written under. */
  key: string;
  terms: AgreedService;
  agreed?: AgreedService;
  state: AgreementState;
}

/**
 * The agreement of one repository's entry, from one read of the setting. A refused entry (readService gives a
 * problem) has no state: nothing of it runs anyway, and it cannot be agreed to.
 */
export function serviceAgreement(input: {
  setting: unknown; inspected: readonly InspectedSetting[]; repo: string; root: string | undefined; store: unknown; key: Uint8Array; platform?: NodeJS.Platform;
}): ServiceAgreement | undefined {
  const found = serviceEntry(input.setting, input.repo);
  if (!found || readServiceProblem(input.setting, input.repo)) return undefined;
  const terms = serviceTerms(found.entry, input.root ?? '', input.key);
  if (!terms) return undefined;
  const own = input.inspected.every(item => ownEntry(item, input.repo));
  const agreed = storedSetting(input.store)[input.repo];
  return { repo: input.repo, key: found.key, terms, ...(agreed ? { agreed } : {}), state: agreementState(terms, agreed, own, input.platform) };
}

/** The fields of PreflightRepo that carry the state of each kind. */
const factFields = {
  services: ['serviceAgreement', 'serviceChanged'], setup: ['setupAgreement', 'setupChanged'], checks: ['checksAgreement', 'checksChanged']
} as const;

/** What PreflightRepo holds of the agreements: for each kind, `needed` or `changed` with the parts. */
export type AgreementFacts = {
  [K in CommandKind as typeof factFields[K][0]]?: 'needed' | 'changed';
} & {
  [K in CommandKind as typeof factFields[K][1]]?: readonly AgreementPart[];
};

/**
 * What the check of the setup gets of a state (PreflightRepo.serviceAgreement and serviceChanged for the services,
 * setupAgreement and checksAgreement for the lists): nothing when the commands may run.
 */
export function agreementFacts(state: AgreementState | undefined, kind: CommandKind = 'services'): AgreementFacts {
  const [field, parts] = factFields[kind];
  if (state?.state === 'needed') return { [field]: 'needed' };
  if (state?.state === 'changed') return { [field]: 'changed', [parts]: state.changed };
  return {};
}

/** How a repository is named in a sentence: '.' is the workspace folder. */
export function repositoryLabel(repo: string): string {
  return repo === '.' ? 'the workspace folder' : `“${repo}”`;
}

/** The parts that changed, as a sentence names them. */
export function partsText(parts: readonly AgreementPart[]): string {
  return parts.join(', ');
}

/** The title of the question for one repository. */
export function agreementTitle(repo: string, kind: CommandKind = 'services'): string {
  return `Let xDev AI run the ${commandsNoun(kind)} of ${repositoryLabel(repo)}?`;
}

export const agreementEnd = 'xDev AI runs these commands on this computer at each step of a run and for its checks, and again without a question until they change.';

/**
 * The text of the question: where the entry comes from, every command whole on its own line with the agreed line under
 * it when it changed, the folder, and the names of the variables (never a value) with those whose value changed.
 * What is shown is exactly what is kept on Agree. `source` names the settings file, such as "the workspace settings".
 */
export function agreementText(repo: string, terms: AgreedService, agreed: AgreedService | undefined, source = 'the workspace settings', platform: NodeJS.Platform = process.platform): { title: string; detail: string } {
  const lines: string[] = [];
  const row = (label: string, now: string | undefined, was: string | undefined, same = now === was) => {
    if (now === undefined && was === undefined) return;
    lines.push(`${`${label}:`.padEnd(8)}${now ?? '(none)'}`);
    if (agreed && !same) lines.push(`  was:  ${was ?? '(none)'}`);
  };
  row('folder', terms.root, agreed?.root, agreed ? samePath(terms.root, agreed.root, platform) : true);
  row('start', terms.start, agreed?.start);
  row('ready', terms.ready, agreed?.ready);
  row('stop', terms.stop, agreed?.stop);
  const names = Object.keys(terms.env);
  const old = agreed ? Object.keys(agreed.env) : [];
  if (names.length || old.length) {
    const marked = names.map(name => !agreed ? name : !Object.hasOwn(agreed.env, name) ? `${name} (new)` : agreed.env[name] !== terms.env[name] ? `${name} (value changed)` : name);
    lines.push(`${'env:'.padEnd(8)}${marked.join(', ') || '(none)'}`);
    const sameNames = names.length === old.length && names.every(name => old.includes(name));
    if (agreed && !sameNames) lines.push(`  was:  ${old.join(', ') || '(none)'}`);
  }
  return {
    title: agreementTitle(repo),
    detail: `They come from ${source}, which the repository can carry.\n\n${lines.join('\n')}\n\n${agreementEnd}`
  };
}

/** The command that shows the questions, as a sentence names it. */
const review = `“xDev AI: ${reviewTitle}”`;

/**
 * Why a step does not start (the service or the worktree set-up commands of its repository), or why the checks of a
 * repository ran no command: its commands are not agreed to.
 */
export function notAgreedText(where: string, kind: CommandKind = 'services'): string {
  return kind === 'checks'
    ? `The check commands of ${where} are not agreed to on this computer, so none of them ran. Read them with ${review}, then run the checks again.`
    : `The ${commandsNoun(kind)} of ${where} are not agreed to on this computer. Read them with ${review}, then run the step again.`;
}

/**
 * The finding of the check of the setup, for a plan or the workspace. Without the service or the set-up commands no
 * step starts; without the checks, the checks of a run there fail without running a command.
 */
export function agreementFindingText(repo: string, state: 'needed' | 'changed', changed: readonly AgreementPart[] = [], kind: CommandKind = 'services'): string {
  const where = repo === '.' ? 'the workspace folder' : repo;
  const how = `Read and agree to them with ${review}, or call xdev_squad_agree_commands.`;
  const what = kind === 'checks' ? 'so the checks of a run there fail without running a command' : 'so no step can start there';
  return state === 'needed'
    ? `The ${commandsNoun(kind)} of ${where} are not agreed to on this computer, ${what}. ${how}`
    : `The ${commandsNoun(kind)} of ${where} changed since they were agreed to on this computer (${partsText(changed)}), ${what}. ${how}`;
}

/** What Finish says of a service that nothing may stop: started before stops were kept, and its entry is not agreed to. */
export function leftRunningText(where: string): string {
  return `The service of ${where} was left running: it was started before xDev AI kept the stop command of a service, and its commands are not agreed to on this computer, so xDev AI cannot stop it. Agree with ${review}; its stop then runs when the run is removed.`;
}

/** Why a run cannot be removed: a service of it runs, and no stop that may run is known for it. */
export function cannotStopText(where: readonly string[]): string {
  const names = where.join(', ');
  return `The service of ${names} is still running and its commands are not agreed to on this computer, so xDev AI cannot stop it. Agree with ${review} and remove the run again, or choose “Remove and leave the service running”.`;
}

/** The second choice of Remove. */
export const leaveRunningLabel = 'Remove and leave the service running';

/**
 * Why a new run, or a combined run, has no room: the run that would make room has a service that no stop that may
 * run is known for. Squad never removes that run for room, nor cuts it from the list of runs.
 */
export function noRoomText(limit: number, run: string, where: readonly string[]): string {
  return `Squad keeps ${limit} runs per project, and the run that would make room, “${run}”, cannot be removed: the service of ${where.join(', ')} is still running and its commands are not agreed to on this computer, so xDev AI cannot stop it. Agree with ${review}, or remove that run with “${leaveRunningLabel}”.`;
}

/** Said in the confirmation of xdev_settings_set, inside the command block, when its yes is also the agreement. */
export const settingAgreementSentence = 'Your yes is also this computer\'s agreement to run them.';

/** One line of a confirmation of xdev_settings_set is cut at 200 characters (`quoted` in squad-services.ts). */
const lineLimit = 200;
const plainName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const whole = (item: unknown) => typeof item !== 'string' && typeof item !== 'number' ? true : JSON.stringify(String(item)).length <= lineLimit;

/**
 * Whether the confirmation of xdev_settings_set shows every part of a services value whole: no repository key, command
 * or variable name is cut. Only then can its yes be the agreement.
 */
export function servicesShownWhole(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value).every(([repo, entry]) => {
    if (!whole(repo)) return false;
    const record = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry as Record<string, unknown> : {};
    if (!['start', 'ready', 'stop'].every(part => whole(record[part]))) return false;
    const env = record.env && typeof record.env === 'object' && !Array.isArray(record.env) ? Object.keys(record.env) : [];
    return env.every(name => plainName.test(name) || whole(name));
  });
}

/**
 * The same for a value of the worktree set-up, verify or repository verify commands: a list, or lists by repository.
 * No key and no command is cut.
 */
export function listShownWhole(value: unknown): boolean {
  const entries = (list: unknown) => !Array.isArray(list) || list.every(entry => whole(entryText(entry)));
  if (Array.isArray(value)) return entries(value);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).every(([repo, list]) => whole(repo) && entries(list));
}

/** A repository with an entry of a value xdev_settings_set writes, the key of that entry, and the folder it runs in. */
export interface WrittenFolder { repo: string; key: string; folder: string }

/**
 * The lines of the confirmation of xdev_settings_set that name the folder of each entry, which is part of what is agreed
 * to (part 1). A repository whose folder is not shown is not agreed to.
 */
export function folderLines(folders: readonly WrittenFolder[]): string[] {
  return folders.map(item => `${JSON.stringify(item.key)} folder: ${item.folder}`);
}

/** The longest text of a question an MCP client is shown whole (`detail` of a confirmation in src/mcp.ts). */
export const clientDetailLimit = 4_000;

/** What a person agrees to for one repository's worktree set-up or checks: the commands as they run, in their order. */
export interface AgreedCommands {
  /** The repository's folder on this computer. */
  root: string;
  commands: string[];
}

/** An entry that waits for an agreement, with the question for it. */
export interface PendingAgreement {
  commands: CommandKind;
  repo: string;
  /** For a service, the key its entry is written under; for a list, where it is written, such as xdevAi.sdlc.verifyCommands. */
  key: string;
  state: 'needed' | 'changed';
  changed?: AgreementPart[];
  title: string;
  detail: string;
  /** What Agree keeps: compared with the entry again before it is kept. */
  terms: AgreedService | AgreedCommands;
}

/** One entry with its state, as the MCP tools list it: no command text, no value. */
export interface AgreementItem {
  commands: CommandKind;
  repo: string;
  /** Where the entry is written: `xdevAi.squad.services["api"]`, `xdevAi.sdlc.verifyCommands`, … */
  from: string;
  /** For a service, the key its entry is written under. */
  key?: string;
  state: AgreementState['state'];
  changed?: AgreementPart[];
}

/** One repository's commands of one kind. */
export interface AgreementOf { commands: CommandKind; repo: string }

/**
 * What the agreement offers Squad and MCP clients (set by command-agreement-command.ts on the SquadChat). Nothing here
 * agrees by itself: `agree` and `agreeWritten` are called after a person's yes.
 */
export interface SquadCommandAgreement {
  /**
   * Every repository with an entry of xdevAi.squad.services, and every repository with worktree set-up or check
   * commands, with its state; a refused service entry is left out. `kinds` limits it to those kinds, so that a
   * question about the services alone does not look for the repositories of the lists.
   */
  list(kinds?: readonly CommandKind[]): Promise<AgreementItem[]>;
  /** The entries that wait for an agreement, each with its question. */
  pending(): Promise<PendingAgreement[]>;
  /** Keeps the agreement for one repository's commands when they are still `shown`; false, and nothing kept, when they differ. */
  agree(commands: CommandKind, repo: string, shown: AgreedService | AgreedCommands, via: 'user' | 'mcp'): Promise<boolean>;
  /**
   * The repositories of the workspace whose commands `value` would supply when written to `setting`, and the folder each
   * runs in: what the confirmation shows. Nothing for a setting that is not agreed to.
   */
  folders(setting: string, value: unknown): Promise<WrittenFolder[]>;
  /**
   * After xdev_settings_set wrote `value` to `setting`: keeps the agreement for each repository whose commands in effect
   * are now exactly what `value` supplies, in the folder `folders` showed for it. Returns the repositories agreed to.
   */
  agreeWritten(setting: string, value: unknown, folders: readonly WrittenFolder[], via: 'user' | 'mcp'): Promise<string[]>;
  /** The question of withdrawing: what it names. */
  withdrawal(): Promise<{ title: string; detail: string; agreed: AgreementOf[] }>;
  /** Clears every agreement of this workspace. */
  withdraw(via: 'user' | 'mcp'): Promise<AgreementOf[]>;
}
