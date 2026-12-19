import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AMP_SETTINGS_OVERRIDE_FILE, AMP_TOOLS_DISABLE_SETTING, BLOCKING_AMP_TOOLS } from './config.js';

/**
 * The settings file Amp reads when no `--settings-file` is given. Amp prefers
 * `settings.json` and falls back to `settings.jsonc`; on Windows the directory
 * is `%USERPROFILE%\.config\amp`, which `os.homedir()` already gives.
 */
export function userAmpSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AMP_SETTINGS_FILE) return env.AMP_SETTINGS_FILE;
  const dir = path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'amp');
  const json = path.join(dir, 'settings.json');
  const jsonc = path.join(dir, 'settings.jsonc');
  return !existsSync(json) && existsSync(jsonc) ? jsonc : json;
}

const JSON_STRING_OR_COMMENT = /"[^"\\]*(?:\\.[^"\\]*)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;
const JSON_STRING_OR_TRAILING_COMMA = /"[^"\\]*(?:\\.[^"\\]*)*"|,(?=\s*[}\]])/g;

/**
 * Parse JSON with comments and trailing commas, the syntax Amp accepts in both
 * settings files. `Bun.JSONC` also takes input Amp rejects, such as text after
 * the closing brace, and is missing when `dist/index.js` runs under Node.
 */
function parseJsonc(text: string): unknown {
  const keepStrings = (replacement: string) => (match: string) => match.startsWith('"') ? match : replacement;
  return JSON.parse(
    text
      .replace(JSON_STRING_OR_COMMENT, keepStrings(' '))
      .replace(JSON_STRING_OR_TRAILING_COMMA, keepStrings('')),
  );
}

function readUserSettings(source: string): Record<string, unknown> {
  if (!path.isAbsolute(source)) {
    throw new Error('the path is relative, and Amp resolves it from the session directory');
  }
  let text: string;
  try {
    text = readFileSync(source, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const parsed = parseJsonc(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('settings are not a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/**
 * `--settings-file` replaces the user's settings, so write a copy of them with
 * the blocking tools added to `amp.tools.disable`. A missing file, including
 * one named by `AMP_SETTINGS_FILE`, means no user settings to Amp, so the copy
 * then holds only the disabled tools. Amp still merges the workspace's
 * `.amp/settings.json`. Returns undefined, so the CLI keeps the user's own
 * file, when that file cannot be located, read or parsed: an override built
 * without it would drop the user's MCP servers and permissions. Synchronous so
 * a prompt reaches the transport in the same tick it arrives.
 *
 * Every CLI shares this one copy and it is rebuilt from the user's file each
 * time. Execute mode asks nothing interactively, so Amp has no reason to save
 * settings into it; anything it did save would be lost on the next rebuild.
 */
export function writeAmpSettingsOverride(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const source = userAmpSettingsPath(env);
  let settings: Record<string, unknown>;
  try {
    settings = readUserSettings(source);
  } catch (error) {
    console.error(`[amp] cannot merge Amp settings from ${source}; ${BLOCKING_AMP_TOOLS.join(', ')} stays enabled:`, error);
    return undefined;
  }

  const disabled = settings[AMP_TOOLS_DISABLE_SETTING];
  const existing = Array.isArray(disabled) ? disabled.filter((name) => typeof name === 'string') : [];
  settings[AMP_TOOLS_DISABLE_SETTING] = [...new Set([...existing, ...BLOCKING_AMP_TOOLS])];

  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const target = path.join(stateDir, AMP_SETTINGS_OVERRIDE_FILE);
  const temp = `${target}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, target);
  return target;
}
