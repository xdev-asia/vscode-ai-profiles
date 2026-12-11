import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { createServer as createProbe, type AddressInfo } from 'node:net';
import * as vscode from 'vscode';
import { type Accounts } from './accounts';
import type { AuditLog } from './audit';
import type { TerminalAccounts } from './ai-terminal';
import {
  hasXdevServer, mcpFileFor, mcpSettingKeys, mcpTokenVariable, mcpUrlVariable, notifyMcpChanged, setMcpControl, withXdevServer,
  type McpControl, type McpPanelState, type McpSettingKey
} from './mcp-control';
import { accountManageTools, accountReadTools } from './mcp-accounts';
import { checkSettingValue, lockedSetting, settingTarget, type SettingSchema } from './mcp-settings';
import {
  accountControlLevels, confirmModes, confirmTool, mcpContext, squadControlLevels, type AccountHost, type ApiProfileRequest, type ConfirmationRequest
} from './mcp-shared';
import { squadContext, squadReadTools } from './mcp-squad';
import { squadProjectTools } from './mcp-squad-project';
import { squadRunTools } from './mcp-squad-run';
import type { McpConnection, McpTool } from './mcp-transport';
import { workflowTools } from './mcp-workflow';
import type { SquadChat } from './squad-chat';
import type { TerminalProfiles } from './terminal-profiles';
import type { Overview } from './overview';

// What other modules and the tests import from here.
export {
  accountControlLevels, confirmModes, squadControlLevels, type AccountControlLevel, type AccountHost, type ApiProfileRequest, type ConfirmationRequest,
  type ConfirmMode, type PendingConfirmation, type SquadControlLevel
} from './mcp-shared';
export { checkSettingValue, lockedSetting, settingTarget, type SettingSchema } from './mcp-settings';

const providerId = 'xdevAi.mcp';
const tokenKey = 'mcp.token.v1';
interface HttpDefinition {
  readonly label: string;
  uri: vscode.Uri;
}

// Native MCP discovery is optional on the older workspace hosts supported by xDev AI.
interface NativeMcpApi {
  McpHttpServerDefinition?: new (label: string, uri: vscode.Uri, headers?: Record<string, string>, version?: string) => HttpDefinition;
  lm?: {
    registerMcpServerDefinitionProvider?(id: string, provider: {
      onDidChangeMcpServerDefinitions: vscode.Event<void>;
      provideMcpServerDefinitions(): HttpDefinition[];
      resolveMcpServerDefinition(server: HttpDefinition): HttpDefinition | undefined;
    }): vscode.Disposable;
  };
}

export function xdevMcpTools(squad: SquadChat, accounts: Accounts, profiles: TerminalProfiles, host?: AccountHost): McpTool[] {
  // Each group of tools is a module of its own. The groups share one context, which carries the `vscode` of this module.
  const ctx = mcpContext(squad, accounts, profiles, host, vscode);
  const { level, squadLevel, viaClient } = ctx;
  const squadTools = squadContext(ctx);
  return [
    ...workflowTools(ctx),
    ...(level() === 'off' ? [] : accountReadTools(ctx)),
    ...(level() === 'manage' ? accountManageTools(ctx) : []),
    ...(squadLevel() === 'off' ? [] : squadReadTools(squadTools)),
    ...(squadLevel() === 'run' ? [...squadRunTools(squadTools), ...squadProjectTools(squadTools)] : []),
    ...(viaClient() ? [confirmTool(ctx)] : [])
  ];
}

function clientConfig(client: string, { url, headers }: McpConnection): string {
  if (client === 'Claude Code (command)') return `claude mcp add --transport http xdev_ai ${url} --header "Authorization: ${headers.Authorization}"`;
  if (client === 'Codex') return `[mcp_servers.xdev_ai]\nurl = ${JSON.stringify(url)}\nhttp_headers = { Authorization = ${JSON.stringify(headers.Authorization)} }\n`;
  const server = client === 'Gemini CLI' ? { httpUrl: url, headers } : { type: 'http', url, headers };
  return JSON.stringify({ [client === 'VS Code' ? 'servers' : 'mcpServers']: { xdev_ai: server } }, null, 2);
}

export interface XdevMcpOptions {
  audit?: AuditLog;
  terminals?: TerminalAccounts;
  overview?(): Promise<Overview>;
  addApiProfile?(request: ApiProfileRequest): Promise<boolean>;
  /** `confirmed` skips the VS Code dialog because the user already confirmed in the client. */
  removeApiProfile?(id: string, confirmed?: boolean): Promise<boolean>;
}

/** What a quick setup lets AI clients do. The user picks one in VS Code; a client can never raise these. */
const setupPresets = [
  {
    label: 'Full control', description: 'For an AI lead you talk to away from VS Code',
    detail: 'Manage accounts, plan and run Squad work, and confirm changes in the AI client.',
    values: { accountControl: 'manage', squadControl: 'run', confirmIn: 'client' }
  },
  {
    label: 'Lead Squad', description: 'Plan and run work',
    detail: 'Read accounts and quota, plan and run Squad work. Confirmations stay in VS Code.',
    values: { accountControl: 'read', squadControl: 'run', confirmIn: 'vscode' }
  },
  {
    label: 'Read only', description: 'Watch',
    detail: 'See accounts, quota, and Squad runs. No changes.',
    values: { accountControl: 'read', squadControl: 'read', confirmIn: 'vscode' }
  }
] as const;

/** The preferred port when it is free, else the next one, else any free port. */
function freePort(preferred: number): Promise<number> {
  const attempt = (port: number) => new Promise<number>((resolve, reject) => {
    const probe = createProbe();
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', () => {
      const chosen = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(chosen));
    });
  });
  return attempt(preferred).catch(() => attempt(preferred + 1)).catch(() => attempt(0));
}

function firstSentence(text: string): string {
  const end = text.search(/[.:](\s|$)/);
  return end < 0 ? text : text.slice(0, end + 1).replace(/:$/, '.');
}

function mcpSettings() {
  const config = vscode.workspace.getConfiguration('xdevAi.mcp');
  const level = config.get<string>('accountControl', 'read');
  const squadLevel = config.get<string>('squadControl', 'off');
  const confirmIn = config.get<string>('confirmIn', 'vscode');
  return {
    autoStart: config.get<boolean>('autoStart', false),
    port: Math.trunc(config.get<number>('port', 0)),
    level: accountControlLevels.find(candidate => candidate === level) ?? 'read',
    squadLevel: squadControlLevels.find(candidate => candidate === squadLevel) ?? 'off',
    confirmIn: confirmModes.find(candidate => candidate === confirmIn) ?? 'vscode'
  };
}

export function registerXdevMcp(
  context: vscode.ExtensionContext, squad: SquadChat, accounts: Accounts, profiles: TerminalProfiles, options: XdevMcpOptions = {}
): void {
  let connection: McpConnection | undefined;
  let starting: Promise<void> | undefined;
  let manageOpen = false;
  let disposed = false;
  /** Set while a setup changes several settings, so the server restarts once at the end. */
  let configuring = false;
  /** The fixed port was taken when this window's server started, so it runs on a free port. */
  let portBusy = false;
  let dialogs: Promise<unknown> = Promise.resolve();
  const changed = new vscode.EventEmitter<void>();
  const stop = () => {
    connection?.dispose();
    connection = undefined;
    portBusy = false;
    changed.fire();
  };
  context.subscriptions.push({ dispose() { disposed = true; setMcpControl(undefined); stop(); } }, changed, changed.event(notifyMcpChanged));
  const version = String(context.extension.packageJSON.version);
  const settingSchemas = ((context.extension.packageJSON as { contributes?: { configuration?: { properties?: Record<string, SettingSchema> } } })
    .contributes?.configuration?.properties) ?? {};
  const { audit, terminals } = options;

  /** Confirmations a client waits for, which a user at VS Code can also answer. */
  const waiting = new Map<string, ConfirmationRequest & { answer(approved: boolean | undefined): void }>();
  const waitingItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  waitingItem.command = 'xdevAi.reviewMcpConfirmations';
  waitingItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  const showWaiting = () => {
    if (!waiting.size) { waitingItem.hide(); return; }
    waitingItem.text = `$(shield) MCP: ${waiting.size} to confirm`;
    waitingItem.tooltip = 'An AI client connected through xDev AI MCP waits for your answer. Click to review.';
    waitingItem.show();
  };
  /** Keeps text from an account or profile name from turning into a link in a notification. */
  const plain = (text: string) => text.replace(/[\[\]]/g, '');
  context.subscriptions.push(waitingItem, vscode.commands.registerCommand('xdevAi.reviewMcpConfirmations', async () => {
    if (!waiting.size) {
      void vscode.window.showInformationMessage('No xDev AI MCP confirmation is waiting.');
      return;
    }
    let id = [...waiting.keys()][0];
    if (waiting.size > 1) {
      const pick = await vscode.window.showQuickPick([...waiting].map(([key, request]) => ({ label: request.title, detail: request.detail.split('\n', 1)[0], key })), {
        title: 'xDev AI MCP confirmations', placeHolder: 'An AI client asked for these. Choose one to answer.'
      });
      if (!pick) return;
      id = pick.key;
    }
    const request = waiting.get(id);
    if (!request) return;
    const decline = 'Decline';
    const choice = await vscode.window.showWarningMessage(request.title, {
      modal: true, detail: `An AI client connected through xDev AI MCP asked for this.\n\n${request.detail}`
    }, request.label, decline);
    // Closing the dialog leaves the request waiting; it can still be answered here or in the client.
    if (choice !== request.label && choice !== decline) return;
    const current = waiting.get(id);
    // The client may have answered while the dialog was open.
    if (!current) void vscode.window.showInformationMessage('This request was already answered in the AI client.');
    else current.answer(choice === request.label);
  }));

  const host: AccountHost = {
    confirmations: new Map(),
    level: () => mcpSettings().level,
    squadLevel: () => mcpSettings().squadLevel,
    confirmIn: () => mcpSettings().confirmIn,
    notify(request, settled) {
      // A message with buttons cannot be closed by an extension and would stay after the client answered. A progress
      // notice closes when its task ends, so it lasts exactly as long as the confirmation.
      const id = randomUUID();
      return new Promise<boolean | undefined>(resolve => {
        const done = (answer: boolean | undefined) => {
          if (!waiting.delete(id)) return;
          showWaiting();
          resolve(answer);
        };
        waiting.set(id, { ...request, answer: done });
        showWaiting();
        void settled.then(() => done(undefined));
        const text = `xDev AI MCP: ${plain(request.title)} [Review](command:xdevAi.reviewMcpConfirmations) or answer in the AI client that asked.`;
        void vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: text, cancellable: true }, (_progress, cancel) => {
          // Cancel on the notice declines; the client is told when it asks.
          cancel.onCancellationRequested(() => done(false));
          return new Promise<void>(close => void settled.then(close));
        });
      });
    },
    usage: terminals ? id => terminals.usage.usage(id) : undefined,
    refreshUsage: terminals ? () => terminals.usage.refresh(true) : undefined,
    perform: terminals?.perform,
    overview: options.overview,
    terminalSession: terminals?.terminalSession,
    auditLog: audit ? last => audit.read(last) : undefined,
    settings() {
      const config = vscode.workspace.getConfiguration();
      return { values: Object.fromEntries(Object.keys(settingSchemas).map(key => [key, config.get(key)])), locked: Object.keys(settingSchemas).filter(lockedSetting) };
    },
    setting(key, value) {
      const checked = checkSettingValue(settingSchemas, key, value);
      const config = vscode.workspace.getConfiguration();
      const target = settingTarget(settingSchemas[key], Boolean(vscode.workspace.workspaceFolders?.length)) === 'workspace'
        ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
      return { from: config.get(key), apply: async () => { await config.update(key, checked, target); } };
    },
    openTerminals: terminals?.openTerminals,
    reopenTerminals: terminals?.reopenTerminals,
    closeTerminal: terminals?.closeTerminal,
    changed: terminals?.changed,
    confirm(title, detail, label, signal) {
      // One dialog at a time, so a client cannot stack prompts behind each other.
      const shown = dialogs.then(async () => {
        signal.throwIfAborted();
        const choice = await vscode.window.showWarningMessage(title, { modal: true, detail }, label);
        signal.throwIfAborted();
        return choice === label;
      });
      dialogs = shown.catch(() => undefined);
      return shown;
    },
    audit: audit ? (action, ok, details, error) => void audit.record('mcp', action, ok, details, error) : undefined,
    addApiProfile: options.addApiProfile,
    removeApiProfile: options.removeApiProfile,
    async setPool(mode, ids) {
      const config = vscode.workspace.getConfiguration('xdevAi.squad');
      const target = vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
      await config.update('accountPool', mode, target);
      await config.update('poolAccounts', ids, target);
    }
  };

  async function token(rotate = false): Promise<string> {
    const { newMcpToken, validMcpToken } = await import('./mcp-transport.js');
    const saved = rotate ? undefined : await context.secrets.get(tokenKey);
    if (validMcpToken(saved)) return saved;
    const next = newMcpToken();
    await context.secrets.store(tokenKey, next);
    return next;
  }

  function start(): Promise<void> {
    starting ??= (async () => {
      const { startMcp } = await import('./mcp-transport.js');
      const tools = xdevMcpTools(squad, accounts, profiles, host);
      const port = mcpSettings().port;
      const saved = await token();
      let busy = false;
      const next = await startMcp(version, tools, { port, token: saved }).catch(error => {
        if (!port || (error as NodeJS.ErrnoException)?.code !== 'EADDRINUSE') throw error;
        // Each window serves its own workspace. When another window holds the fixed port, this one takes a free
        // port: the AI terminals it opens get its address, and clients configured for the fixed port reach the other window.
        busy = true;
        return startMcp(version, tools, { port: 0, token: saved });
      });
      if (disposed) { next.dispose(); return; }
      portBusy = busy;
      connection?.dispose();
      connection = next;
      changed.fire();
    })().finally(() => { starting = undefined; });
    return starting;
  }

  async function restart(): Promise<void> {
    stop();
    await start();
  }

  const nativeMcp: NativeMcpApi = vscode as typeof vscode & NativeMcpApi;
  const Definition = nativeMcp.McpHttpServerDefinition;
  if (typeof nativeMcp.lm?.registerMcpServerDefinitionProvider === 'function' && typeof Definition === 'function') {
    try {
      context.subscriptions.push(nativeMcp.lm.registerMcpServerDefinitionProvider(providerId, {
        onDidChangeMcpServerDefinitions: changed.event,
        provideMcpServerDefinitions: () => connection && vscode.workspace.isTrusted
          ? [new Definition('xDev AI', vscode.Uri.parse(connection.url), undefined, version)] : [],
        resolveMcpServerDefinition: server => connection && vscode.workspace.isTrusted && server.uri.toString() === connection.url
          ? new Definition(server.label, server.uri, connection.headers, version) : undefined
      }));
    } catch (error) {
      console.warn('xDev AI could not register native MCP discovery.', error);
    }
  }

  const ready = () => vscode.workspace.isTrusted && Boolean(vscode.workspace.workspaceFolders?.length);

  /** The .mcp.json of a workspace folder: the given one, else the first. */
  const localFolders = () => (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
  const folderFile = (chosen?: string) => mcpFileFor(localFolders().map(folder => folder.uri.fsPath), chosen);
  const readFolderFile = (chosen?: string) => {
    try {
      const file = folderFile(chosen);
      return file ? readFileSync(file, 'utf8') : undefined;
    } catch {
      return undefined;
    }
  };
  const copyConfiguration = async () => {
    if (!connection) throw new Error('Start xDev AI MCP first.');
    const client = await vscode.window.showQuickPick(['Claude Code', 'Claude Code (command)', 'Codex', 'Gemini CLI', 'VS Code'], {
      title: 'Copy xDev AI MCP Configuration', placeHolder: 'The copied configuration includes a private token'
    });
    if (!client || !connection) return;
    await vscode.env.clipboard.writeText(clientConfig(client, connection));
    void vscode.window.showInformationMessage(mcpSettings().port
      ? 'xDev AI MCP configuration copied. Keep it private; it keeps working until you rotate the token or change the port.'
      : 'xDev AI MCP configuration copied. Keep it private. The port changes when MCP restarts; set xdevAi.mcp.port to keep it.');
  };
  let toolCache: { key: string; tools: McpPanelState['tools'] } | undefined;
  let fileCache: { time: number; setUp: boolean; folders: { name: string; setUp: boolean }[] } | undefined;
  async function configureFolder(values: Record<string, unknown>, label: string, chosen?: string): Promise<number> {
    const file = folderFile(chosen);
    const folder = file && vscode.workspace.workspaceFolders?.find(candidate => folderFile(candidate.uri.fsPath) === file);
    if (!ready() || !folder || !file) throw new Error('Open a trusted workspace folder to set up xDev AI MCP.');
    const settings = mcpSettings();
    withXdevServer(readFolderFile(chosen), settings.port || 7788);
    const config = vscode.workspace.getConfiguration('xdevAi.mcp');
    const port = settings.port || await freePort(7788);
    configuring = true;
    try {
      for (const [key, value] of Object.entries(values)) {
        if (key !== 'port' && key !== 'autoStart') await config.update(key, value, vscode.ConfigurationTarget.Global);
      }
      // A fixed port and automatic start keep the folder's configuration working after VS Code restarts.
      if (port !== settings.port) await config.update('port', port, vscode.ConfigurationTarget.Global);
      if (!settings.autoStart) await config.update('autoStart', true, vscode.ConfigurationTarget.Global);
    } finally {
      configuring = false;
    }
    await restart();
    await writeFile(file, withXdevServer(readFolderFile(chosen), port));
    fileCache = undefined;
    void audit?.record('user', 'mcp_setup_folder', true, { folder: folder.name, preset: label, port });
    notifyMcpChanged();
    return port;
  }
  const control: McpControl = {
    state() {
      const settings = mcpSettings();
      const key = `${settings.level}|${settings.squadLevel}|${settings.confirmIn}`;
      if (toolCache?.key !== key) {
        toolCache = {
          key, tools: xdevMcpTools(squad, accounts, profiles, host).map(({ name, description, annotations }) => ({
            name, summary: firstSentence(description ?? ''), kind: annotations?.readOnlyHint ? 'read' as const : 'change' as const
          }))
        };
      }
      // The panel refreshes often while a worker runs; the file is read at most every two seconds.
      if (!fileCache || Date.now() - fileCache.time > 2_000) {
        fileCache = {
          time: Date.now(), setUp: hasXdevServer(readFolderFile()),
          folders: localFolders().map(folder => ({ name: folder.name, setUp: hasXdevServer(readFolderFile(folder.uri.fsPath)) }))
        };
      }
      return {
        ready: ready(), running: Boolean(connection), url: connection?.url, port: settings.port, portBusy, autoStart: settings.autoStart,
        accountControl: settings.level, squadControl: settings.squadLevel, confirmIn: settings.confirmIn,
        folder: vscode.workspace.workspaceFolders?.[0]?.name, folderSetUp: fileCache.setUp, folders: fileCache.folders, tools: toolCache.tools
      };
    },
    async start() {
      if (!ready()) throw new Error('Open a trusted workspace folder to start xDev AI MCP.');
      await start();
    },
    stop,
    async restart() {
      if (!ready()) throw new Error('Open a trusted workspace folder to start xDev AI MCP.');
      await restart();
    },
    async set(key, value) {
      const allowed: Record<Exclude<McpSettingKey, 'port'>, readonly unknown[]> = {
        accountControl: accountControlLevels, squadControl: squadControlLevels, confirmIn: confirmModes, autoStart: [true, false]
      };
      const name = mcpSettingKeys.find(candidate => candidate === key);
      if (!name) throw new Error('Unknown MCP setting.');
      if (name === 'port') {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 65535) throw new Error('Enter a port from 0 to 65535. 0 takes a free port on every start.');
      } else if (!allowed[name].includes(value)) throw new Error('Unknown MCP setting.');
      await vscode.workspace.getConfiguration('xdevAi.mcp').update(name, value, vscode.ConfigurationTarget.Global);
      void audit?.record('user', 'mcp_setting', true, { key: name, value });
    },
    copyConfiguration,
    configureFolder,
    async setUpFolder(chosenFolder?: string) {
      const all = localFolders();
      if (!ready() || !all.length) throw new Error('Open a trusted workspace folder to set up xDev AI MCP.');
      let folder: vscode.WorkspaceFolder | undefined = all[0];
      if (chosenFolder !== undefined) {
        const shown = chosenFolder.slice(0, 200);
        const byPath = all.find(candidate => isAbsolute(chosenFolder) && relative(candidate.uri.fsPath, chosenFolder) === '');
        const byName = all.filter(candidate => candidate.name === chosenFolder);
        if (byPath) folder = byPath;
        else if (byName.length > 1) throw new Error(`More than one folder is named “${shown}”. Give the path of the one to set up.`);
        else folder = byName[0];
        if (!folder) {
          const remote = (vscode.workspace.workspaceFolders ?? []).find(candidate => candidate.uri.scheme !== 'file' && (candidate.name === chosenFolder || candidate.uri.fsPath === chosenFolder));
          throw new Error(remote ? `“${shown}” is not on this computer, so xDev AI cannot write a .mcp.json there.`
            : `“${shown}” is not a folder of this workspace. Folders: ${all.map(candidate => candidate.name).join(', ')}.`);
        }
      } else if (all.length > 1) {
        const picked = await vscode.window.showQuickPick(all.map(candidate => ({
          label: candidate.name, description: candidate.uri.fsPath,
          detail: hasXdevServer(readFolderFile(candidate.uri.fsPath)) ? 'Set up' : 'Not set up', folder: candidate
        })), { title: 'Set up xDev AI MCP for which folder?', placeHolder: 'Workspace folder', ignoreFocusOut: true });
        if (!picked || disposed) return;
        folder = picked.folder;
      }
      const chosen = folder.uri.fsPath;
      const file = folderFile(chosen);
      if (!file) throw new Error('Open a trusted workspace folder to set up xDev AI MCP.');
      const settings = mcpSettings();
      // A .mcp.json that cannot take the server stops the setup here, before any setting changes or the server restarts.
      withXdevServer(readFolderFile(chosen), settings.port || 7788);
      const keep = 'Keep current settings';
      const pick = await vscode.window.showQuickPick([
        ...setupPresets.map(({ label, description, detail }) => ({ label, description, detail })),
        { label: keep, detail: `Accounts: ${settings.level} · Squad: ${settings.squadLevel} · Confirm in: ${settings.confirmIn === 'client' ? 'the AI client' : 'VS Code'}` }
      ], { title: `Set up xDev AI MCP in ${folder.name}`, placeHolder: 'The .mcp.json is written in this folder; what clients may do applies to every folder.' });
      if (!pick || disposed) return;
      const preset = setupPresets.find(candidate => candidate.label === pick.label);
      await configureFolder(preset?.values ?? {}, pick.label, chosen);
      const open = 'Open AI Terminal';
      const show = 'Show .mcp.json';
      void vscode.window.showInformationMessage(
        `xDev AI MCP is set up for ${folder.name} (${pick.label}). Claude Code sessions that xDev AI opens in this folder find the server in .mcp.json and ask once to use it. Reopen AI terminals that were already open.`, open, show
      ).then(choice => {
        if (choice === open) return vscode.commands.executeCommand('xdevAi.openTerminal');
        if (choice === show) return vscode.window.showTextDocument(vscode.Uri.file(file));
      });
    },
    async environment(): Promise<Record<string, string>> {
      if (!ready()) return {};
      // A terminal opened while the server starts waits for its address, which may differ from the fixed port.
      await starting?.catch(() => undefined);
      return connection ? { [mcpUrlVariable]: connection.url, [mcpTokenVariable]: await token() } : {};
    }
  };
  setMcpControl(control);
  const runSetup = (folder?: unknown) => control.setUpFolder(
    typeof folder === 'string' ? folder : folder && typeof folder === 'object' && typeof (folder as vscode.Uri).fsPath === 'string' ? (folder as vscode.Uri).fsPath : undefined
  ).catch(error =>
    void vscode.window.showErrorMessage(`xDev AI MCP could not be set up. ${error instanceof Error ? error.message : ''}`));
  context.subscriptions.push(vscode.commands.registerCommand('xdevAi.initMcp', runSetup));
  const autoStart = () => {
    if (disposed || connection || !ready() || !mcpSettings().autoStart) return;
    start().catch(error => {
      void vscode.window.showWarningMessage(`xDev AI MCP did not start automatically. ${error instanceof Error ? error.message : ''}`);
    });
  };

  context.subscriptions.push(
    vscode.workspace.onDidGrantWorkspaceTrust(autoStart),
    vscode.workspace.onDidChangeWorkspaceFolders(autoStart),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration('xdevAi.mcp')) return;
      notifyMcpChanged();
      if (configuring) return;
      if (connection) {
        // Tools and their access level are fixed for a running server, so restart it with the new settings.
        restart().catch(error => void vscode.window.showErrorMessage(`xDev AI MCP could not restart. ${error instanceof Error ? error.message : ''}`));
      } else autoStart();
    }),
    vscode.commands.registerCommand('xdevAi.rotateMcpToken', async () => {
      const rotate = 'Rotate Token';
      if (await vscode.window.showWarningMessage('Rotate the xDev AI MCP token?', {
        modal: true, detail: 'Clients using the current token lose access until you copy the new configuration to them.'
      }, rotate) !== rotate) return;
      await token(true);
      void audit?.record('user', 'mcp_rotate_token', true);
      if (connection) await restart();
      void vscode.window.showInformationMessage('The xDev AI MCP token was rotated. Copy the client configuration again.');
    })
  );
  autoStart();

  context.subscriptions.push(vscode.commands.registerCommand('xdevAi.manageMcp', async () => {
    if (manageOpen || disposed) return;
    if (!ready()) {
      void vscode.window.showWarningMessage('Open a trusted workspace folder to start xDev AI MCP.');
      return;
    }
    manageOpen = true;
    try {
      const settings = mcpSettings();
      const setupLabel = 'Set Up for This Folder';
      const startLabel = 'Start MCP';
      const stopLabel = 'Stop MCP';
      const restartLabel = 'Restart MCP';
      const copyLabel = 'Copy Client Configuration';
      const rotateLabel = 'Rotate Token';
      const levelLabel = `Account Control: ${settings.level}`;
      const squadLabel = `Squad Control: ${settings.squadLevel}`;
      const confirmLabel = `Confirm Changes In: ${settings.confirmIn === 'client' ? 'the AI client' : 'VS Code'}`;
      const autoLabel = `Start Automatically: ${settings.autoStart ? 'on' : 'off'}`;
      const auditLabel = 'Show Audit Log';
      const items: vscode.QuickPickItem[] = [
        { label: setupLabel, detail: 'Choose what AI clients may do, keep a fixed port, start the server, and add it to the .mcp.json of this folder.' },
        ...(connection ? [{ label: copyLabel }, { label: restartLabel }, { label: stopLabel }] : [{ label: startLabel }]),
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        { label: levelLabel, description: 'off · read · manage', detail: 'What AI clients may do with your accounts. Changes always ask you first when they delete, sign in, or bypass.' },
        { label: squadLabel, description: 'off · read · run', detail: 'Whether an AI client may act as the Squad lead: plan work, hand tasks to your accounts, and run worker steps.' },
        { label: confirmLabel, description: 'vscode · client', detail: 'Choose the AI client when you work away from VS Code, for example through Claude Code Remote Control.' },
        { label: autoLabel, description: settings.port ? `port ${settings.port}` : 'random port', detail: 'Set xdevAi.mcp.port so client configuration keeps working after a restart.' },
        { label: rotateLabel },
        { label: auditLabel }
      ];
      const action = (await vscode.window.showQuickPick(items, {
        title: `xDev AI MCP · ${connection ? `Running at ${connection.url}` : 'Stopped'}`,
        placeHolder: connection ? 'Connect a client or change the server' : 'Enable local MCP access for this workspace window'
      }))?.label;
      if (disposed || !action) return;
      if (action === setupLabel) await control.setUpFolder();
      if (action === stopLabel) stop();
      if (action === startLabel || action === restartLabel) {
        await (action === startLabel ? start() : restart());
        void vscode.window.showInformationMessage('xDev AI MCP is running. Open MCP: List Servers in VS Code or copy the configuration for another client.');
      }
      if (action === levelLabel) {
        const level = await vscode.window.showQuickPick(accountControlLevels.map(id => ({
          label: id, picked: id === settings.level,
          description: { off: 'No account tools', read: 'List accounts, quota, and picks', manage: 'Also rename, tag, open, sign in, delete (with confirmation), and set the Squad pool' }[id]
        })), { title: 'xDev AI MCP account control' });
        if (level) {
          await vscode.workspace.getConfiguration('xdevAi.mcp').update('accountControl', level.label, vscode.ConfigurationTarget.Global);
          void audit?.record('user', 'mcp_account_control', true, { level: level.label });
        }
      }
      if (action === squadLabel) {
        const level = await vscode.window.showQuickPick(squadControlLevels.map(id => ({
          label: id, picked: id === settings.squadLevel,
          description: {
            off: 'No Squad tools',
            read: 'See the plan, runs, steps, results, and diffs',
            run: 'Also submit plans, approve them, run and skip steps, request changes, and commit a run locally'
          }[id]
        })), { title: 'xDev AI MCP Squad control', placeHolder: 'Merging, pushing, and deploying always stay in VS Code' });
        if (level) {
          await vscode.workspace.getConfiguration('xdevAi.mcp').update('squadControl', level.label, vscode.ConfigurationTarget.Global);
          void audit?.record('user', 'mcp_squad_control', true, { level: level.label });
        }
      }
      if (action === confirmLabel) {
        const mode = await vscode.window.showQuickPick([
          { label: 'vscode', picked: settings.confirmIn === 'vscode', description: 'A dialog in VS Code. The AI client cannot answer it.' },
          {
            label: 'client', picked: settings.confirmIn === 'client', description: 'The AI client asks you, and a VS Code notification also works.',
            detail: 'Keep permission prompts on in that client: with prompts skipped, the AI can confirm for you.'
          }
        ], { title: 'Where xDev AI MCP confirms sign-in, bypass, delete, and stage approval' });
        if (mode) {
          await vscode.workspace.getConfiguration('xdevAi.mcp').update('confirmIn', mode.label, vscode.ConfigurationTarget.Global);
          void audit?.record('user', 'mcp_confirm_in', true, { mode: mode.label });
        }
      }
      if (action === autoLabel) {
        await vscode.workspace.getConfiguration('xdevAi.mcp').update('autoStart', !settings.autoStart, vscode.ConfigurationTarget.Global);
      }
      if (action === rotateLabel) await vscode.commands.executeCommand('xdevAi.rotateMcpToken');
      if (action === auditLabel) await vscode.commands.executeCommand('xdevAi.showAuditLog');
      if (action === copyLabel && connection) await copyConfiguration();
    } catch (error) {
      void vscode.window.showErrorMessage(`xDev AI MCP could not complete the operation. ${error instanceof Error ? error.message : ''}`);
    } finally {
      manageOpen = false;
    }
  }));
}
