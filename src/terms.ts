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

/** OpenAI's terms for Codex accounts signed in with ChatGPT. Checked on 2026-12-07; the pages are what applies. */
export const openAiTerms = {
  terms: 'https://openai.com/policies/terms-of-use/',
  servicesAgreement: 'https://openai.com/policies/business-terms/',
  /** Terms of Use, Registration. */
  noSharing: 'You may not share your account credentials or make your account available to anyone else.',
  /** Terms of Use, What you cannot do. */
  noCircumventing: 'circumvent any rate limits or restrictions'
} as const;

const providerNames: Record<string, string> = { claude: 'Claude Code', codex: 'Codex' };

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
  /** The Claude Code or Codex accounts steps can move between, two or more of one CLI. */
  accounts: string[];
  /** The CLIs with two or more such accounts. */
  providers: ('claude' | 'codex')[];
  /** Changes when the settings or the accounts change, so the user is asked again only then. */
  key: string;
}

/**
 * Why the pool or the switch at a usage limit needs the user's word: it moves worker steps between two or more
 * accounts of one CLI, Claude Code or Codex. Undefined when nothing moves. A step moves only between accounts of the
 * same CLI at a usage limit; a Codex account is in a pool only when it is named.
 */
export function poolTermsWarning(settings: PoolSettings, profiles: readonly PoolProfile[]): PoolTermsWarning | undefined {
  const modes = [
    ...(settings.accountPool === 'roundRobin' ? ['worker steps take accounts in turn (xdevAi.squad.accountPool: roundRobin)'] : []),
    ...(settings.accountPool === 'quota' ? ['worker steps take the account with the most quota left (xdevAi.squad.accountPool: quota)'] : []),
    ...(settings.onUsageLimit === 'switch' ? ['a step moves to another account at a usage limit (xdevAi.squad.onUsageLimit: switch)'] : [])
  ];
  if (!modes.length) return undefined;
  const named = new Set(settings.poolAccounts.map(item => item.trim()).filter(Boolean));
  const isNamed = (profile: PoolProfile) => named.has(`${profile.provider}:${basename(profile.configDir)}`) || named.has(profile.name);
  const groups = (['claude', 'codex'] as const).map(provider => ({
    provider,
    // With no names, a pool is every enabled Claude Code account (Codex only when named), while the switch at a usage
    // limit moves a step to another enabled account of the same CLI, Codex included.
    members: profiles.filter(profile => profile.provider === provider && !profile.disabled
      && (named.size ? isNamed(profile) : provider === 'claude' || settings.onUsageLimit === 'switch'))
  })).filter(group => group.members.length >= 2);
  if (!groups.length) return undefined;
  const members = groups.flatMap(group => group.members);
  const accounts = members.map(profile => `${profile.name} (${providerNames[profile.provider]})`).sort((a, b) => a.localeCompare(b));
  const ids = members.map(profile => `${profile.provider}:${basename(profile.configDir)}`).sort();
  const key = createHash('sha256').update(JSON.stringify([settings.accountPool, settings.onUsageLimit, ids])).digest('hex').slice(0, 16);
  return { modes, accounts, providers: groups.map(group => group.provider), key };
}

/** The text of the question, for the dialog and for tests. */
export function poolTermsMessage(warning: PoolTermsWarning): { message: string; detail: string } {
  const claude = warning.providers.includes('claude');
  const codex = warning.providers.includes('codex');
  const kinds = warning.providers.map(provider => providerNames[provider]).join(' and ');
  return {
    message: `Squad can move worker steps between ${warning.accounts.length} ${kinds} accounts. Are all of them allowed to be used this way?`,
    detail: `${warning.modes.map(mode => `• ${mode}`).join('\n')}\nAccounts: ${warning.accounts.join(', ')}.\n\n`
      + (claude ? `Anthropic: “${claudeTerms.ordinaryUse}” “${claudeTerms.noSharing}” The Usage Policy also forbids using several accounts to get around product limits.\n\n` : '')
      + (codex ? `OpenAI: “${openAiTerms.noSharing}” You may not “${openAiTerms.noCircumventing}”.\n\n` : '')
      + 'Use this only with accounts your organization pays for this kind of use, '
      + `${claude ? 'such as Claude Console API keys, Amazon Bedrock, Google Cloud, or a Claude Team or Enterprise plan' : ''}${claude && codex ? '; ' : ''}${codex ? 'such as OpenAI API keys or a ChatGPT Business or Enterprise plan' : ''}, `
      + 'each used by the person it belongs to. Do not pool personal subscriptions to get more usage, or other people\'s accounts.\n\n'
      + `Terms: ${[...(claude ? [claudeTerms.legal] : []), ...(codex ? [openAiTerms.terms] : [])].join(' · ')}`
  };
}

/** The line every account export and import shows. */
export const transferTermsNote = 'Move only your own accounts between your own machines. Anthropic\'s Consumer Terms say: '
  + `“${claudeTerms.noSharing}” OpenAI's Terms of Use say: “${openAiTerms.noSharing}” Do not give this file to anyone else.`;
