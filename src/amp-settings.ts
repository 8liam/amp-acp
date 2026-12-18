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
  const dir = path.join(env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'amp');
  const json = path.join(dir, 'settings.json');
  const jsonc = path.join(dir, 'settings.jsonc');
  return !existsSync(json) && existsSync(jsonc) ? jsonc : json;
}

/**
 * `--settings-file` replaces the user's settings, so write a copy of them with
 * the blocking tools added to `amp.tools.disable`. Returns undefined, so the
 * CLI keeps the user's own file, unless that file exists and parses as JSON:
 * an override built from nothing would drop the user's MCP servers and
 * permissions. Synchronous so a prompt reaches the transport in the same tick
 * it arrives.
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
    const parsed: unknown = JSON.parse(readFileSync(source, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('settings are not a JSON object');
    }
    settings = parsed as Record<string, unknown>;
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not found' : error;
    console.error(`[amp] cannot merge Amp settings from ${source}; ${BLOCKING_AMP_TOOLS.join(', ')} stays enabled:`, reason);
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
