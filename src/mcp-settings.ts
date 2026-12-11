/** Which xDev AI settings an MCP client may change, to what value, and where a change is written. */

export interface SettingSchema {
  type?: string | string[];
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  /** Where VS Code reads the setting from, such as "application". */
  scope?: string;
}

/**
 * Where a change of a setting is written: the workspace when a folder is open, else the user's settings. A setting of
 * application scope, such as xdevAi.gitBashHolder, is read from the user's settings only, and VS Code refuses to
 * write it to a workspace.
 */
export function settingTarget(schema: SettingSchema | undefined, folderOpen: boolean): 'user' | 'workspace' {
  return folderOpen && schema?.scope !== 'application' ? 'workspace' : 'user';
}

/**
 * Settings an MCP client may read but never change: what clients may do, which programs xDev AI starts, and what
 * is sent to the operations web. Changing them would let a client raise its own access, run a program of its
 * choice, or send the project's data somewhere and take instructions from there.
 */
export function lockedSetting(key: string): boolean {
  return /^xdevAi\.(mcp|observe|knowledge)\./.test(key) || /(Executable|Cli)$/.test(key);
}

/** Checks a setting change from a client and returns the value to store; undefined puts the default back. */
export function checkSettingValue(schemas: Record<string, SettingSchema>, key: string, value: unknown): unknown {
  const schema = Object.hasOwn(schemas, key) ? schemas[key] : undefined;
  if (!schema) throw new Error('Unknown setting. Call xdev_settings_get.');
  if (lockedSetting(key)) throw new Error('This setting decides what MCP clients may do, which program runs, or what leaves this machine. Only the user changes it, in VS Code.');
  if (value === null || value === undefined) return undefined;
  const kind = Array.isArray(value) ? 'array' : typeof value;
  const allowed = [schema.type ?? []].flat();
  const fits = allowed.includes(kind) || (kind === 'number' && allowed.includes('integer') && Number.isInteger(value));
  if (allowed.length && !fits) throw new Error(`This setting takes ${allowed.join(' or ')}.`);
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`Use one of: ${schema.enum.join(', ')}.`);
  if (typeof value === 'number' && ((schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum))) {
    throw new Error(`Use a number from ${schema.minimum ?? '−∞'} to ${schema.maximum ?? '∞'}.`);
  }
  if (JSON.stringify(value).length > 20_000) throw new Error('The value is too long.');
  return value;
}
