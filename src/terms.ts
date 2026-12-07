import { createHash } from 'node:crypto';
import { basename } from 'node:path';

/**
 * Anthropic's terms that bear on how xDev AI uses Claude accounts, quoted where the extension warns about them.
 * Checked against the pages below on 2026-12-07; the pages, not this file, are what applies.
 */
export const claudeTerms = {
  legal: 'https://code.claude.com/docs/en/legal-and-compliance',
  consumer: 'https://www.anthropic.com/legal/consumer-terms',
  usagePolicy: 'https://www.anthropic.com/legal/aup',
  /** Consumer Terms §2. */
  noSharing: 'You may not share your Account login information, Anthropic API key, or Account credentials with anyone else.',
  /** Claude Code Legal and compliance. */
  ordinaryUse: 'Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK.'
} as const;

interface PoolProfile {
  provider: string;
  name: string;
  configDir: string;
  disabled?: boolean;
}

export interface PoolSettings {
  accountPool: string;
  onUsageLimit: string;
  poolAccounts: readonly string[];
}

export interface PoolTermsWarning {
  /** The setting values that move steps between accounts, in words. */
  modes: string[];
  /** The Claude Code accounts steps can move between. */
  accounts: string[];
  /** Changes when the settings or the accounts change, so the user is asked again only then. */
  key: string;
}

/**
 * Why the pool or the switch at a usage limit needs the user's word: it moves worker steps between two or more
 * Claude Code accounts. Codex accounts are not counted: their terms are OpenAI's. Undefined when nothing moves.
 */
export function poolTermsWarning(settings: PoolSettings, profiles: readonly PoolProfile[]): PoolTermsWarning | undefined {
  const modes = [
    ...(settings.accountPool === 'roundRobin' ? ['worker steps take accounts in turn (xdevAi.squad.accountPool: roundRobin)'] : []),
    ...(settings.accountPool === 'quota' ? ['worker steps take the account with the most quota left (xdevAi.squad.accountPool: quota)'] : []),
    ...(settings.onUsageLimit === 'switch' ? ['a step moves to another account at a usage limit (xdevAi.squad.onUsageLimit: switch)'] : [])
  ];
  if (!modes.length) return undefined;
  const named = new Set(settings.poolAccounts.map(item => item.trim()).filter(Boolean));
  const claude = profiles.filter(profile => profile.provider === 'claude' && !profile.disabled)
    .filter(profile => !named.size || named.has(`claude:${basename(profile.configDir)}`) || named.has(profile.name));
  if (claude.length < 2) return undefined;
  const accounts = claude.map(profile => profile.name).sort((a, b) => a.localeCompare(b));
  const key = createHash('sha256').update(JSON.stringify([settings.accountPool, settings.onUsageLimit, claude.map(profile => basename(profile.configDir)).sort()])).digest('hex').slice(0, 16);
  return { modes, accounts, key };
}

/** The text of the question, for the dialog and for tests. */
export function poolTermsMessage(warning: PoolTermsWarning): { message: string; detail: string } {
  return {
    message: `Squad can move worker steps between ${warning.accounts.length} Claude Code accounts. Are all of them allowed to be used this way?`,
    detail: `${warning.modes.map(mode => `• ${mode}`).join('\n')}\nAccounts: ${warning.accounts.join(', ')}.\n\n`
      + `Anthropic: “${claudeTerms.ordinaryUse}” “${claudeTerms.noSharing}” The Usage Policy also forbids using several accounts to get around product limits.\n\n`
      + 'Use this only with accounts your organization pays for this kind of use, such as Claude Console API keys, Amazon Bedrock, Google Cloud, or a Team or Enterprise plan, '
      + 'each used by the person it belongs to. Do not pool personal Pro, Max, or Ultra subscriptions, or other people\'s accounts.\n\n'
      + `Terms: ${claudeTerms.legal}`
  };
}

/** The line every account export and import shows. */
export const transferTermsNote = 'Move only your own accounts between your own machines. Anthropic\'s Consumer Terms say: '
  + `“${claudeTerms.noSharing}” Do not give this file to anyone else.`;
