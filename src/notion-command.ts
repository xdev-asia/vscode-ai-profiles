import { readFile, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import * as vscode from 'vscode';
import { pickWorkspaceFolder } from './ai-terminal';
import type { AuditLog } from './audit';
import type { SquadArtifact } from './squad-artifacts';
import type { SquadChat } from './squad-chat';
import {
  documentBlocks, hasNotionServer, NotionClient, notionIntegrationsUrl, notionMcpName, notionPageId, reportTitle, withNotionServer,
  type NotionBlock
} from './notion';

const tokenKey = 'xdevAi.notion.token';
const fileLimit = 1_000_000;

function settings() {
  return vscode.workspace.getConfiguration('xdevAi.notion');
}

function parentSetting(): string | undefined {
  try {
    return notionPageId(settings().get<string>('parentPage', ''));
  } catch {
    return undefined;
  }
}

function kindOf(path: string): 'markdown' | 'html' | 'text' | 'json' {
  if (/\.(md|markdown|mdx)$/i.test(path)) return 'markdown';
  if (/\.json$/i.test(path)) return 'json';
  if (/\.html?$/i.test(path)) return 'html';
  return 'text';
}

/**
 * Notion for shared project documents. xDev AI publishes specs, SDLC reports and Squad artifacts as child pages of
 * one Notion page with the user's integration secret, and can add the hosted Notion MCP server to .mcp.json so
 * agents read and write Notion themselves.
 */
export function registerNotion(context: vscode.ExtensionContext, squad: SquadChat, audit?: AuditLog): void {
  let queue = Promise.resolve();
  const warned = new Set<string>();

  async function connection(ask: boolean): Promise<{ client: NotionClient; parent: string } | undefined> {
    let token = await context.secrets.get(tokenKey);
    let parent = parentSetting();
    if ((!token || !parent) && ask) {
      if (!await connect()) return undefined;
      token = await context.secrets.get(tokenKey);
      parent = parentSetting();
    }
    return token && parent ? { client: new NotionClient(token), parent } : undefined;
  }

  async function connect(): Promise<boolean> {
    const token = await vscode.window.showInputBox({
      title: 'Connect Notion (1/2): integration secret',
      prompt: `Create an internal integration at ${notionIntegrationsUrl}, paste its secret here, and share the documents page with it in Notion (••• › Connections). The secret stays in VS Code secret storage.`,
      password: true, ignoreFocusOut: true,
      validateInput: value => /^\S{20,300}$/.test(value.trim()) ? undefined : 'Paste the integration secret.'
    });
    if (!token) return false;
    const current = settings().get<string>('parentPage', '');
    const link = await vscode.window.showInputBox({
      title: 'Connect Notion (2/2): documents page',
      prompt: 'Link of the Notion page that holds the project\'s shared documents. Each document becomes a page under it.',
      value: current, ignoreFocusOut: true,
      validateInput: value => {
        try {
          notionPageId(value);
          return undefined;
        } catch (error) {
          return error instanceof Error ? error.message : 'Enter a Notion page link.';
        }
      }
    });
    if (!link) return false;
    const parent = notionPageId(link);
    const client = new NotionClient(token.trim());
    const page = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Checking the Notion page…' },
      () => client.page(parent));
    if (page.archived) throw new Error(`The Notion page “${page.title || parent}” is in the trash. Restore it or choose another page.`);
    await context.secrets.store(tokenKey, token.trim());
    // The page link is not a secret: kept in the workspace settings, every teammate publishes to the same page.
    await settings().update('parentPage', link.trim(),
      vscode.workspace.workspaceFolders?.length ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
    void audit?.record('user', 'notion_connect', true, { page: parent });
    void vscode.window.showInformationMessage(`Notion is connected. Documents are published under “${page.title || 'Untitled'}”.`);
    return true;
  }

  async function publish(what: string, title: string, blocks: readonly NotionBlock[], show: boolean, source: 'user' | 'mcp' = 'user') {
    const notion = await connection(show);
    if (!notion) return undefined;
    try {
      const run = () => notion.client.publish(notion.parent, title, blocks);
      const page = show
        ? await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Publishing “${title}” to Notion…` }, run)
        : await run();
      void audit?.record(source, 'notion_publish', true, { what, title: page.title, page: page.id, created: page.created });
      if (show) {
        const openPage = 'Open in Notion';
        if (await vscode.window.showInformationMessage(`${page.created ? 'Published' : 'Updated'} “${page.title}” in Notion.`, openPage) === openPage) {
          void vscode.env.openExternal(vscode.Uri.parse(page.url));
        }
      }
      return page;
    } catch (error) {
      void audit?.record(source, 'notion_publish', false, { what, title }, error);
      throw error;
    }
  }

  async function publishFile(target?: vscode.Uri): Promise<void> {
    let uri = target instanceof vscode.Uri ? target : vscode.window.activeTextEditor?.document.uri;
    if (!uri || uri.scheme !== 'file') {
      uri = (await vscode.window.showOpenDialog({
        title: 'Publish which document to Notion?', canSelectMany: false, filters: { Documents: ['md', 'markdown', 'txt', 'json'] },
        defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri
      }))?.[0];
    }
    if (!uri) return;
    if ((await stat(uri.fsPath)).size > fileLimit) throw new Error('Publish a document of up to 1 MB.');
    const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
    const content = open ? open.getText() : await readFile(uri.fsPath, 'utf8');
    if (!content.trim()) throw new Error('The document is empty.');
    await publish('file', vscode.workspace.asRelativePath(uri, true), documentBlocks(content, kindOf(uri.fsPath)), true);
  }

  async function publishReport(show = true): Promise<void> {
    const report = squad.workflowReport();
    await publish('report', reportTitle(report), documentBlocks(report), show);
  }

  // For MCP clients: the same publishing, without dialogs. The tool asks the user first.
  squad.notion = {
    async status() {
      const parent = parentSetting();
      return {
        connected: Boolean(await context.secrets.get(tokenKey)) && Boolean(parent), parentPage: parent,
        syncArtifacts: settings().get<boolean>('syncArtifacts', false), publishReportOnRelease: settings().get<boolean>('publishReportOnRelease', false)
      };
    },
    async publish(what, name) {
      if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace to publish to Notion.');
      let title: string;
      let blocks: NotionBlock[];
      if (what === 'report') {
        const report = squad.workflowReport();
        title = reportTitle(report);
        blocks = documentBlocks(report);
      } else if (what === 'artifact') {
        if (!squad.artifacts) throw new Error('Shared artifacts are not available in this window.');
        const artifact = await squad.artifacts.read(name);
        title = artifact.name;
        blocks = documentBlocks(artifact.content, artifact.kind);
      } else {
        const folder = vscode.workspace.workspaceFolders?.find(candidate => candidate.uri.scheme === 'file');
        if (!folder || typeof name !== 'string' || !name.trim()) throw new Error('Name a document of the workspace folder.');
        const file = resolve(folder.uri.fsPath, name);
        const inside = relative(folder.uri.fsPath, file);
        if (!inside || inside.startsWith('..') || isAbsolute(inside) || !/\.(md|markdown|mdx|txt|json)$/i.test(file)) {
          throw new Error('Publish a .md, .txt, or .json document inside the workspace folder.');
        }
        if ((await stat(file)).size > fileLimit) throw new Error('Publish a document of up to 1 MB.');
        const content = await readFile(file, 'utf8');
        if (!content.trim()) throw new Error('The document is empty.');
        title = inside.replace(/\\/g, '/');
        blocks = documentBlocks(content, kindOf(file));
      }
      const page = await publish(what, title, blocks, false, 'mcp');
      if (!page) throw new Error('Notion is not connected. The user runs “xDev AI: Connect Notion for Shared Documents” in VS Code and types the secret there.');
      return { title: page.title, url: page.url, created: page.created };
    }
  };

  async function publishArtifacts(): Promise<void> {
    const artifacts = squad.artifacts;
    if (!artifacts) throw new Error('Shared artifacts are not available in this window.');
    const list = await artifacts.list();
    if (!list.length) throw new Error('This project has no shared artifacts yet.');
    const picked = await vscode.window.showQuickPick(list.map(item => ({ label: item.name, description: `${item.kind} · v${item.version} · ${item.author}`, picked: true, item })), {
      title: 'Publish which shared artifacts to Notion?', canPickMany: true, ignoreFocusOut: true
    });
    if (!picked?.length) return;
    if (!await connection(true)) return;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Publishing artifacts to Notion…' }, async progress => {
      for (const [index, { item }] of picked.entries()) {
        progress.report({ message: `${index + 1}/${picked.length} ${item.name}` });
        const { content } = await artifacts.read(item.id);
        await publish('artifact', item.name, documentBlocks(content, item.kind), false);
      }
    });
    void vscode.window.showInformationMessage(`Published ${picked.length} artifact${picked.length === 1 ? '' : 's'} to Notion.`);
  }

  async function addMcp(): Promise<void> {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace to change its .mcp.json.');
    const folder = await pickWorkspaceFolder('Add the Notion MCP server to which folder?');
    if (folder === null) return;
    if (!folder || folder.uri.scheme !== 'file') throw new Error('Open a local folder to add the Notion MCP server.');
    const file = join(folder.uri.fsPath, '.mcp.json');
    const text = await readFile(file, 'utf8').catch(() => undefined);
    const grant = 'Give Squad Workers Access';
    if (hasNotionServer(text)) {
      if (await vscode.window.showInformationMessage(`${folder.name}/.mcp.json already has the “${notionMcpName}” server.`, grant) === grant) {
        void vscode.commands.executeCommand('xdevAi.squad.mcp');
      }
      return;
    }
    await writeFile(file, withNotionServer(text), 'utf8');
    void audit?.record('user', 'notion_mcp_added', true, { folder: folder.name });
    const choice = await vscode.window.showInformationMessage(
      `Added the Notion MCP server to ${folder.name}/.mcp.json. In Claude Code, run /mcp and sign in to Notion once per account. ` +
      'Squad workers run without a browser, so give them the server only for accounts that are signed in.', grant, 'Open .mcp.json');
    if (choice === grant) void vscode.commands.executeCommand('xdevAi.squad.mcp');
    else if (choice) void vscode.window.showTextDocument(vscode.Uri.file(file));
  }

  /** Runs in the background: a failure is shown once per message, not on every save. */
  function background(what: string, task: () => Promise<void>): void {
    queue = queue.then(task).catch(error => {
      const message = error instanceof Error ? error.message : `Could not publish the ${what} to Notion.`;
      if (warned.has(message)) return;
      warned.add(message);
      void vscode.window.showWarningMessage(`Notion sync: ${message}`);
    });
  }

  const pending = new Map<string, { artifact: SquadArtifact; content: string }>();
  if (squad.artifacts) {
    context.subscriptions.push(squad.artifacts.onDidSave((artifact, content) => {
      if (!vscode.workspace.isTrusted || !settings().get<boolean>('syncArtifacts', false)) return;
      // Saved again before its turn: only the latest content is sent.
      const waiting = pending.has(artifact.name.toLowerCase());
      pending.set(artifact.name.toLowerCase(), { artifact, content });
      if (waiting) return;
      background('artifact', async () => {
        const latest = pending.get(artifact.name.toLowerCase());
        pending.delete(artifact.name.toLowerCase());
        if (latest) await publish('artifact', latest.artifact.name, documentBlocks(latest.content, latest.artifact.kind), false);
      });
    }));
  }
  context.subscriptions.push(squad.onDidRelease(() => {
    if (!vscode.workspace.isTrusted || !settings().get<boolean>('publishReportOnRelease', false)) return;
    background('report', () => publishReport(false));
  }));

  const run = (task: (...args: never[]) => Promise<unknown>) => async (...args: never[]) => {
    try {
      await task(...args);
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Notion request failed.');
    }
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('xdevAi.notion.connect', run(connect)),
    vscode.commands.registerCommand('xdevAi.notion.disconnect', run(async () => {
      await context.secrets.delete(tokenKey);
      void audit?.record('user', 'notion_disconnect', true);
      void vscode.window.showInformationMessage('Notion is disconnected on this computer. The documents page setting is kept for teammates.');
    })),
    vscode.commands.registerCommand('xdevAi.notion.publishFile', run(publishFile as (...args: never[]) => Promise<void>)),
    vscode.commands.registerCommand('xdevAi.notion.publishReport', run(() => publishReport())),
    vscode.commands.registerCommand('xdevAi.notion.publishArtifacts', run(publishArtifacts)),
    vscode.commands.registerCommand('xdevAi.notion.addMcp', run(addMcp))
  );
}
