import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { userAmpSettingsPath, writeAmpSettingsOverride } from './amp-settings.js';
import { buildAmpCliArgs, buildAmpSdkOptions } from './amp-transport.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'amp-settings-test-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('Amp settings override', () => {
  it('reads AMP_SETTINGS_FILE, then XDG_CONFIG_HOME', () => {
    expect(userAmpSettingsPath({ AMP_SETTINGS_FILE: '/x/s.json', XDG_CONFIG_HOME: '/cfg' })).toBe('/x/s.json');
    expect(userAmpSettingsPath({ XDG_CONFIG_HOME: '/cfg' })).toBe('/cfg/amp/settings.json');
    expect(userAmpSettingsPath({ XDG_CONFIG_HOME: '' })).toBe(userAmpSettingsPath({}));
  });

  it('copies user settings and adds ask_user_choice to the disabled tools', async () => {
    const source = path.join(dir, 'user.json');
    const original = JSON.stringify({ 'amp.mcpServers': { a: { command: 'x' } }, 'amp.tools.disable': ['Bash'] });
    await writeFile(source, original);

    const target = writeAmpSettingsOverride(path.join(dir, 'state'), { AMP_SETTINGS_FILE: source });

    expect(target).toBe(path.join(dir, 'state', 'amp-settings.json'));
    expect(JSON.parse(await readFile(target ?? '', 'utf8'))).toEqual({
      'amp.mcpServers': { a: { command: 'x' } },
      'amp.tools.disable': ['Bash', 'ask_user_choice'],
    });
    expect((await stat(target ?? '')).mode & 0o777).toBe(0o600);
    expect(await readFile(source, 'utf8')).toBe(original);
  });

  it('writes only the disabled tool when the user has no settings file, as Amp reads a missing file', async () => {
    for (const env of [{ XDG_CONFIG_HOME: path.join(dir, 'missing') }, { AMP_SETTINGS_FILE: path.join(dir, 'missing.json') }]) {
      const target = writeAmpSettingsOverride(dir, env);
      expect(JSON.parse(await readFile(target ?? '', 'utf8'))).toEqual({ 'amp.tools.disable': ['ask_user_choice'] });
    }
  });

  it('keeps the user file in charge when its path is relative, because Amp resolves it from the session directory', () => {
    expect(writeAmpSettingsOverride(dir, { AMP_SETTINGS_FILE: 'missing.json' })).toBeUndefined();
    expect(writeAmpSettingsOverride(dir, { XDG_CONFIG_HOME: 'missing' })).toBeUndefined();
  });

  it('reads settings.jsonc only when settings.json is missing, as Amp does', async () => {
    const ampDir = path.join(dir, 'amp');
    await mkdir(ampDir);
    await writeFile(path.join(ampDir, 'settings.jsonc'), '{ // comment\n"a": 1 }');
    expect(userAmpSettingsPath({ XDG_CONFIG_HOME: dir })).toBe(path.join(ampDir, 'settings.jsonc'));
    const target = writeAmpSettingsOverride(path.join(dir, 'state'), { XDG_CONFIG_HOME: dir });
    expect(JSON.parse(await readFile(target ?? '', 'utf8'))).toEqual({ a: 1, 'amp.tools.disable': ['ask_user_choice'] });
    await writeFile(path.join(ampDir, 'settings.json'), '{}');
    expect(userAmpSettingsPath({ XDG_CONFIG_HOME: dir })).toBe(path.join(ampDir, 'settings.json'));
  });

  it('parses comments and trailing commas without touching strings', async () => {
    const source = path.join(dir, 'user.json');
    await writeFile(source, String.raw`// top
{
  "url": "https://x/*y*/", /* block, } */
  "quote": "a\"//b,]",
  "list": [1, 2, /* last */ ], // line
  "amp.tools.disable": ["Bash",],
}
`);
    const target = writeAmpSettingsOverride(dir, { AMP_SETTINGS_FILE: source });
    expect(JSON.parse(await readFile(target ?? '', 'utf8'))).toEqual({
      url: 'https://x/*y*/',
      quote: 'a"//b,]',
      list: [1, 2],
      'amp.tools.disable': ['Bash', 'ask_user_choice'],
    });
  });

  it('keeps the user file in charge when it cannot be read or parsed', async () => {
    const source = path.join(dir, 'user.json');
    for (const text of ['', '{"a": 1', '{"a": 1} x', "{'a': 1}", '{"a": 1 /* open }', '[]']) {
      await writeFile(source, text);
      expect(writeAmpSettingsOverride(dir, { AMP_SETTINGS_FILE: source })).toBeUndefined();
    }
    expect(writeAmpSettingsOverride(dir, { AMP_SETTINGS_FILE: dir })).toBeUndefined();
  });

  it('passes the settings file to the CLI and the SDK', () => {
    const args = buildAmpCliArgs({ cwd: '/p', settingsFile: '/s/amp-settings.json' });
    expect(args.slice(args.indexOf('--settings-file'), args.indexOf('--settings-file') + 2))
      .toEqual(['--settings-file', '/s/amp-settings.json']);
    expect(buildAmpSdkOptions({ cwd: '/p', settingsFile: '/s/amp-settings.json' }).settingsFile)
      .toBe('/s/amp-settings.json');
  });
});
