/**
 * Quoting for the PowerShell command line that starts a CLI installed as a .cmd file on Windows. It has no VS Code
 * imports, so tests can load it alone.
 */

/**
 * A PowerShell single-quoted literal of the text. PowerShell ends such a literal at the ASCII apostrophe and also at
 * the typographic quotes ‘ ’ ‚ ‛, so each of them is doubled; nothing else is special inside it.
 */
export function powershellQuote(text: string): string {
  return `'${text.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;
}

/** The arguments of a command, each as a literal, separated by spaces. */
export function powershellArguments(args: readonly string[]): string {
  return args.map(powershellQuote).join(' ');
}
