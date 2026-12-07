/**
 * Issues from GitHub (through the `gh` CLI) and GitLab (through the `glab` CLI) as the start of an SDLC workflow,
 * and the comment written back at Release. The CLIs use their own sign-in; xDev AI keeps no token.
 */
export type IssueProvider = 'github' | 'gitlab';

export interface IssueRef {
  provider: IssueProvider;
  /** The web host, such as github.com or gitlab.example.com. */
  host: string;
  /** owner/repo on GitHub, group/…/project on GitLab. */
  repo: string;
  number: number;
  url: string;
}

export interface Issue extends IssueRef {
  title: string;
  body: string;
  state: string;
  labels: string[];
}

/** Runs a CLI with arguments and optional standard input; resolves with standard output. */
export type Exec = (command: string, args: readonly string[], input?: string) => Promise<string>;

export interface IssueClis {
  github: string;
  gitlab: string;
}

const titleLimit = 300;
const bodyLimit = 3_500;

/** The provider of a host: GitHub for github.com and hosts named like GitHub Enterprise, GitLab for hosts with "gitlab". */
function providerOf(host: string): IssueProvider | undefined {
  if (/(^|\.)github\.com$|github/i.test(host)) return 'github';
  if (/gitlab/i.test(host)) return 'gitlab';
  return undefined;
}

/** Host and project path of a git remote such as git@github.com:o/r.git or https://gitlab.example.com/g/p.git. */
export function parseRemote(remote: string): { host: string; repo: string } | undefined {
  const text = remote.trim();
  const ssh = /^(?:ssh:\/\/)?[\w.-]+@([\w.-]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/.exec(text);
  const https = /^https?:\/\/(?:[^@/]+@)?([\w.-]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/.exec(text);
  const match = https ?? ssh;
  if (!match || !match[2].includes('/')) return undefined;
  return { host: match[1].toLowerCase(), repo: match[2] };
}

/**
 * Reads an issue reference: a GitHub or GitLab issue URL, "owner/repo#12", or "#12" / "12" for the
 * repository of `remote` (the workspace's origin).
 */
export function parseIssueRef(input: unknown, remote?: string): IssueRef {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text || text.length > 500) throw new Error('Enter an issue URL, owner/repo#number, or #number.');
  const url = /^https?:\/\/([\w.-]+)(?::\d+)?\/(.+?)\/(?:-\/)?(issues|pull)\/(\d+)\/?(?:[?#].*)?$/i.exec(text);
  if (url) {
    const host = url[1].toLowerCase();
    // GitLab writes /-/issues/; any other host with owner/repo/issues/N is GitHub Enterprise.
    const provider = /\/-\/issues\//.test(text) ? 'gitlab' : providerOf(host) ?? (url[2].split('/').length === 2 ? 'github' : undefined);
    if (!provider) throw new Error(`${host} is not a GitHub or GitLab host. Use the issue URL from GitHub or GitLab.`);
    if (url[3].toLowerCase() === 'pull') throw new Error('That is a pull request. Enter an issue.');
    return ref(provider, host, url[2], Number(url[4]));
  }
  const short = /^(?:([\w.-]+(?:\/[\w.-]+)+))?#?(\d+)$/.exec(text);
  if (!short) throw new Error('Enter an issue URL, owner/repo#number, or #number.');
  const origin = remote ? parseRemote(remote) : undefined;
  if (!origin) throw new Error('This workspace has no GitHub or GitLab remote "origin". Enter the full issue URL.');
  const provider = providerOf(origin.host);
  if (!provider) throw new Error(`The origin remote (${origin.host}) is not GitHub or GitLab. Enter the full issue URL.`);
  return ref(provider, origin.host, short[1] ?? origin.repo, Number(short[2]));
}

function ref(provider: IssueProvider, host: string, repo: string, number: number): IssueRef {
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error('The issue number is not valid.');
  const path = repo.replace(/\.git$/, '').replace(/^\/+|\/+$/g, '');
  return { provider, host, repo: path, number, url: `https://${host}/${path}/${provider === 'gitlab' ? '-/' : ''}issues/${number}` };
}

/** The --repo argument each CLI understands, with the host for GitHub Enterprise and self-managed GitLab. */
function repoArg(issue: IssueRef): string {
  if (issue.provider === 'github') return issue.host === 'github.com' ? issue.repo : `${issue.host}/${issue.repo}`;
  return `https://${issue.host}/${issue.repo}`;
}

/** A reference that closes the issue when a commit holding it reaches the default branch. */
export function closingReference(issue: IssueRef): string {
  return `Closes ${issue.repo}#${issue.number}`;
}

export async function fetchIssue(issue: IssueRef, exec: Exec, clis: IssueClis): Promise<Issue> {
  const raw = issue.provider === 'github'
    ? await exec(clis.github, ['issue', 'view', String(issue.number), '--repo', repoArg(issue), '--json', 'number,title,body,state,labels,url'])
    : await exec(clis.gitlab, ['issue', 'view', String(issue.number), '--repo', repoArg(issue), '--output', 'json']);
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error(`${issue.provider === 'github' ? 'gh' : 'glab'} did not return the issue as JSON.`);
  }
  const text = (value: unknown) => typeof value === 'string' ? value : '';
  const labels = Array.isArray(data.labels) ? data.labels.map(label => typeof label === 'string' ? label : text((label as { name?: unknown })?.name)).filter(Boolean).slice(0, 20) : [];
  const title = text(data.title).trim().slice(0, titleLimit);
  if (!title) throw new Error(`Issue ${issue.repo}#${issue.number} has no title, or could not be read.`);
  return {
    ...issue,
    url: text(data.url) || text(data.web_url) || issue.url,
    title,
    body: (text(data.body) || text(data.description)).replace(/\r\n/g, '\n').trim(),
    state: (text(data.state) || 'open').toLowerCase(),
    labels
  };
}

export async function commentIssue(issue: IssueRef, body: string, exec: Exec, clis: IssueClis): Promise<void> {
  if (issue.provider === 'github') {
    await exec(clis.github, ['issue', 'comment', String(issue.number), '--repo', repoArg(issue), '--body-file', '-'], body);
  } else {
    await exec(clis.gitlab, ['issue', 'note', String(issue.number), '--repo', repoArg(issue), '--message', body]);
  }
}

/**
 * Requirement lines from an issue: its task-list items, else the bullets under a heading such as
 * "Acceptance criteria" or "Requirements". Empty when the issue has neither.
 */
export function issueRequirements(body: string): string[] {
  const lines = body.split('\n');
  const tasks = lines.map(line => /^\s*[-*+]\s+\[[ xX]\]\s+(.+)$/.exec(line)?.[1].trim()).filter((line): line is string => Boolean(line));
  if (tasks.length) return tasks.slice(0, 50);
  const found: string[] = [];
  let inside = false;
  for (const line of lines) {
    const heading = /^\s*(?:#{1,6}\s+|\*\*)(.+?)(?:\*\*)?:?\s*$/.exec(line);
    if (heading) {
      inside = /acceptance|criteria|requirement|definition of done|tiêu chí|yêu cầu/i.test(heading[1]);
      continue;
    }
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
    if (inside && bullet) found.push(bullet[1].trim());
  }
  return found.slice(0, 50);
}

/** The brief of a workflow started from an issue. */
export function issueBrief(issue: Issue, limit: number): string {
  const head = `${issue.title}\n\nIssue: ${issue.url}${issue.labels.length ? `\nLabels: ${issue.labels.join(', ')}` : ''}`;
  const room = Math.max(0, Math.min(bodyLimit, limit - head.length - 2));
  const body = issue.body.length > room ? `${issue.body.slice(0, Math.max(0, room - 1))}…` : issue.body;
  return body ? `${head}\n\n${body}` : head;
}

/** A first Requirements draft from an issue's criteria, in the REQ-n form the workflow reads. */
export function requirementsDraft(issue: Issue): string | undefined {
  const items = issueRequirements(issue.body);
  if (!items.length) return undefined;
  return [`Requirements from ${issue.repo}#${issue.number}:`, '', ...items.map((item, index) => `REQ-${index + 1}: ${item}`)].join('\n');
}
