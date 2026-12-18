import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildAmpArchiveArgs,
  buildAmpCliArgs,
  buildAmpSdkOptions,
  createAmpTransport,
  createCliTransport,
  isAmpThreadId,
  isCompiledBinary,
  setAmpThreadArchived,
  type AmpExecutionOptions,
  type AmpPromptContent,
  type AmpStreamMessage,
  type AmpTransport,
} from './amp-transport.js';

const baseOptions: AmpExecutionOptions = {
  cwd: '/tmp/project',
  env: { TERM: 'dumb' },
};

let fixtureDir: string;
let fixturePath: string;

beforeAll(async () => {
  fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'amp-transport-test-'));
  fixturePath = path.join(fixtureDir, 'fake-amp.mjs');
  await writeFile(fixturePath, `
import { createInterface } from 'node:readline';
import { existsSync, writeFileSync } from 'node:fs';
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 25));
let initialized = false;
let repeatPending = false;
// Keep init first in the stream: lines that arrive while it is delayed wait for it.
let initPending;
const repeatMarker = ${JSON.stringify(path.join(fixtureDir, 'repeat-seen'))};
createInterface({ input: process.stdin }).on('line', (line) => {
  if (initPending) initPending.then(() => handleLine(line));
  else handleLine(line);
});
function handleLine(line) {
  const input = JSON.parse(line);
  const prompt = input.message.content.map((part) => part.text).join('');
  if (prompt === 'loud fail') {
    process.stderr.write('x'.repeat(200000) + ' TAIL-MARKER', () => process.exit(2));
    return;
  }
  if (prompt === 'fail') {
    console.error('fixture failure');
    process.exit(2);
  }
  if (prompt === 'stall before init') return;
  if (!initialized) {
    initialized = true;
    const init = () => console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'T-cli-test', process_id: process.pid }));
    if (prompt === 'early wait') {
      initPending = new Promise((resolve) => setTimeout(() => {
        init();
        initPending = undefined;
        resolve();
      }, 5));
      return;
    }
    init();
  }
  if (prompt === 'repeat' && !input.steer && !existsSync(repeatMarker)) {
    writeFileSync(repeatMarker, 'seen');
    repeatPending = true;
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'user', message: { content: input.message.content } }));
      console.log(JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'stale repeated output' }], stop_reason: 'end_turn' },
      }));
      repeatPending = false;
    }, 30);
    return;
  }
  if (prompt === 'repeat' && input.steer && repeatPending) {
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'user', message: { content: input.message.content } }));
      console.log(JSON.stringify({
        type: 'assistant',
        parent_tool_use_id: null,
        message: { content: [{ type: 'text', text: prompt }], stop_reason: 'end_turn' },
        result: { prompt, content: input.message.content, steer: input.steer, processId: process.pid },
      }));
    }, 40);
    return;
  }
  if (prompt === 'too large') {
    process.stdout.write(JSON.stringify({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      error: 'Execute mode input is too large to send safely',
    }) + '\\n', () => process.exit(1));
    return;
  }
  if (prompt === 'stale error then exit') {
    console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, error: 'STALE-ERROR' }));
    process.stdout.write(JSON.stringify({ type: 'user', message: { content: input.message.content } }) + '\\n', () => process.exit(1));
    return;
  }
  console.log(JSON.stringify({ type: 'user', message: { content: input.message.content } }));
  if (prompt === 'malformed') {
    process.stdout.write('not-json\\n');
    return;
  }
  if (prompt === 'wait' && !input.steer) {
    setTimeout(() => console.log(JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'stale output' }], stop_reason: 'end_turn' },
    })), 5);
    return;
  }
  if (prompt === 'ask choice') {
    console.log(JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        content: [
          { type: 'text', text: 'Need a decision.' },
          { type: 'tool_use', id: 'toolu_ask', name: 'ask_user_choice', input: {
            question: 'Which database?',
            options: [{ label: 'Postgres', description: 'relational' }, 'SQLite'],
          } },
        ],
        stop_reason: 'tool_use',
      },
    }));
    return;
  }
  if (prompt === 'go silent') return;
  if (prompt === 'tool then silent') {
    console.log(JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: 'toolu_lost', name: 'Bash', input: { cmd: 'ls' } }], stop_reason: 'tool_use' },
    }));
    return;
  }
  if (prompt === 'slow tool') {
    console.log(JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: 'toolu_slow', name: 'Bash', input: { cmd: 'sleep' } }], stop_reason: 'tool_use' },
    }));
    setTimeout(() => {
      console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_slow', content: 'done' }] } }));
      console.log(JSON.stringify({
        type: 'assistant',
        parent_tool_use_id: null,
        message: { content: [{ type: 'text', text: 'slow done' }], stop_reason: 'end_turn' },
      }));
    }, 400);
    return;
  }
  if (prompt === 'pause') {
    console.log(JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [], stop_reason: 'pause_turn' },
    }));
  }
  console.log(JSON.stringify({
    type: 'assistant',
    parent_tool_use_id: 'nested-tool',
    message: {
      content: [{ type: 'text', text: 'nested response' }],
      stop_reason: 'end_turn',
    },
  }));
  console.log(JSON.stringify({
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      content: [{ type: 'text', text: prompt }],
      stop_reason: prompt === 'stop sequence' ? 'stop_sequence' : 'end_turn',
    },
    result: { prompt, content: input.message.content, steer: input.steer, processId: process.pid },
  }));
}
`);
});

const transports: AmpTransport[] = [];

function fixtureTransport(
  preserveCancelledProcess = true,
  tuning?: Parameters<typeof createCliTransport>[3],
): AmpTransport {
  const transport = createCliTransport(process.execPath, [fixturePath], preserveCancelledProcess, tuning);
  transports.push(transport);
  return transport;
}

afterEach(() => {
  for (const transport of transports.splice(0)) transport.closeAll?.();
});

afterAll(async () => {
  await rm(fixtureDir, { recursive: true, force: true });
});

async function collect(stream: AsyncIterable<AmpStreamMessage>): Promise<AmpStreamMessage[]> {
  const messages: AmpStreamMessage[] = [];
  for await (const message of stream) messages.push(message);
  return messages;
}

describe('Amp transport', () => {
  it('accepts only durable Amp thread IDs', () => {
    expect(isAmpThreadId('T-01a03c00-e608-7007-8181-5c1cc56757be')).toBe(true);
    expect(isAmpThreadId('S-01a03c00-e608-7007-8181-5c1cc56757be')).toBe(false);
    expect(isAmpThreadId('T-test-thread')).toBe(false);
    expect(isAmpThreadId('T-01a03c00-e608-7007-8181-5c1cc56757be; rm -rf /')).toBe(false);
  });

  it('builds exact archive and unarchive arguments', () => {
    const threadId = 'T-01a03c00-e608-7007-8181-5c1cc56757be';

    expect(buildAmpArchiveArgs(threadId, true)).toEqual(['threads', 'archive', threadId]);
    expect(buildAmpArchiveArgs(threadId, false)).toEqual(['threads', 'archive', '--unarchive', threadId]);
    expect(() => buildAmpArchiveArgs('S-not-an-amp-thread', true)).toThrow('Invalid Amp thread ID');
  });

  it('archives and unarchives by invoking the configured Amp CLI directly', async () => {
    const argsPath = path.join(fixtureDir, 'archive-args.json');
    const lifecycleFixture = path.join(fixtureDir, 'fake-archive.mjs');
    const threadId = 'T-01a03c00-e608-7007-8181-5c1cc56757be';
    await writeFile(lifecycleFixture, `
import { writeFile } from 'node:fs/promises';
await writeFile(process.env.ARGS_PATH, JSON.stringify(process.argv.slice(2)));
`);

    await setAmpThreadArchived(threadId, true, {
      command: process.execPath,
      commandArgs: [lifecycleFixture],
      env: { ARGS_PATH: argsPath },
    });
    expect(JSON.parse(await Bun.file(argsPath).text())).toEqual([
      'threads',
      'archive',
      threadId,
    ]);

    await setAmpThreadArchived(threadId, false, {
      command: process.execPath,
      commandArgs: [lifecycleFixture],
      env: { ARGS_PATH: argsPath },
    });
    expect(JSON.parse(await Bun.file(argsPath).text())).toEqual([
      'threads',
      'archive',
      '--unarchive',
      threadId,
    ]);
  });

  it('surfaces Amp CLI archive failures', async () => {
    const lifecycleFixture = path.join(fixtureDir, 'failing-archive.mjs');
    await writeFile(lifecycleFixture, `
console.error('archive fixture failure');
process.exit(3);
`);

    await expect(setAmpThreadArchived(
      'T-01a03c00-e608-7007-8181-5c1cc56757be',
      true,
      { command: process.execPath, commandArgs: [lifecycleFixture] },
    )).rejects.toThrow('Amp CLI process exited with code 3: archive fixture failure');
  });

  it('uses the CLI transport by default', () => {
    const originalTransport = process.env.AMP_ACP_TRANSPORT;
    delete process.env.AMP_ACP_TRANSPORT;
    try {
      expect(createAmpTransport().name).toBe('cli');
    } finally {
      if (originalTransport === undefined) {
        delete process.env.AMP_ACP_TRANSPORT;
      } else {
        process.env.AMP_ACP_TRANSPORT = originalTransport;
      }
    }
  });

  it('selects both supported transports', () => {
    expect(createAmpTransport('sdk').name).toBe('sdk');
    expect(createAmpTransport('cli').name).toBe('cli');
    expect(() => createAmpTransport('other')).toThrow('Unsupported AMP_ACP_TRANSPORT: other');
  });

  it('builds arguments for a new CLI thread', () => {
    expect(buildAmpCliArgs(baseOptions)).toEqual([
      '--execute',
      '--stream-json',
      '--stream-json-input',
      '--no-archive-after-execute',
      '--no-ide',
    ]);
  });

  it('passes a selected model through --model, not --mode or --features', () => {
    expect(buildAmpCliArgs({
      ...baseOptions,
      model: 'anthropic/claude-opus-5-5',
    })).toEqual([
      '--execute',
      '--stream-json',
      '--stream-json-input',
      '--no-archive-after-execute',
      '--no-ide',
      '--model',
      'anthropic/claude-opus-5-5',
    ]);
  });

  it('passes an agent mode through --mode to the CLI and SDK', () => {
    expect(buildAmpCliArgs({ ...baseOptions, agentMode: 'acp-flash' })).toEqual([
      '--execute',
      '--stream-json',
      '--stream-json-input',
      '--no-archive-after-execute',
      '--no-ide',
      '--mode',
      'acp-flash',
    ]);
    expect(buildAmpSdkOptions({ ...baseOptions, agentMode: 'acp-flash' })).toMatchObject({
      mode: 'acp-flash',
      noArchiveAfterExecute: true,
    });
  });

  it('keeps model selection separate from effort and streams thinking', () => {
    expect(buildAmpCliArgs({
      ...baseOptions,
      model: 'anthropic/claude-opus-5-5',
      effort: 'high',
      thinking: true,
    })).toEqual([
      '--execute',
      '--stream-json-thinking',
      '--stream-json-input',
      '--no-archive-after-execute',
      '--no-ide',
      '--model',
      'anthropic/claude-opus-5-5',
      '--effort',
      'high',
    ]);
    expect(buildAmpSdkOptions({
      ...baseOptions,
      effort: 'xhigh',
      thinking: true,
    })).toMatchObject({
      thinking: true,
      noArchiveAfterExecute: true,
    });
    // SDK-only turns retain the existing default-effort behavior.
    expect(buildAmpSdkOptions({
      ...baseOptions,
      effort: 'xhigh',
    })).not.toHaveProperty('effort');
  });

  it('omits model and effort when continuing a thread, which Amp rejects', () => {
    const args = buildAmpCliArgs({
      ...baseOptions,
      model: 'anthropic/claude-opus-5-5',
      effort: 'high',
      continue: 'T-123',
    });
    expect(args.slice(0, 3)).toEqual(['threads', 'continue', 'T-123']);
    expect(args).not.toContain('--model');
    expect(args).not.toContain('--effort');
  });

  it('passes Orb execution options through to the SDK', () => {
    expect(buildAmpSdkOptions({
      ...baseOptions,
      executor: 'orb',
      project: 'acme/widgets',
    })).toMatchObject({
      executor: 'orb',
      project: 'acme/widgets',
    });
  });

  it.each(['local', 'orb'] as const)('honors SDK model selection via the %s CLI route', async (executor) => {
    const modelFixture = path.join(fixtureDir, `model-${executor}.mjs`);
    await writeFile(modelFixture, `#!${process.execPath}
const args = process.argv.slice(2);
const reply = (prompt) => {
  console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: prompt }] } }));
  console.log(JSON.stringify({ type: 'assistant', message: {
    content: [{ type: 'text', text: JSON.stringify({ args, prompt }) }], stop_reason: 'end_turn'
  } }));
};
if (args.includes('--orb-execute')) {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  reply(prompt);
} else {
  const { createInterface } = await import('node:readline');
  createInterface({ input: process.stdin }).on('line', line => reply(JSON.parse(line).message.content[0].text));
}
`, { mode: 0o700 });
    const originalCliPath = process.env.AMP_CLI_PATH;
    process.env.AMP_CLI_PATH = modelFixture;
    try {
      const messages = await collect(createAmpTransport('sdk').execute({
        sessionId: `sdk-model-${executor}`,
        prompt: 'use the selected model',
        options: {
          cwd: fixtureDir,
          executor,
          model: 'openai/gpt-6-sol',
          continue: 'T-01234567-89ab-cdef-0123-456789abcdef',
        },
        signal: new AbortController().signal,
      }));
      const response = messages.at(-1)?.message?.content as { type: string; text: string }[];
      const result = JSON.parse(response[0]!.text);
      expect(result.prompt).toBe('use the selected model');
      expect(result.args).toEqual([
        'threads', 'continue', 'T-01234567-89ab-cdef-0123-456789abcdef',
        '--execute', '--stream-json',
        executor === 'orb' ? '--orb-execute' : '--stream-json-input',
        // The thread already pins its model; Amp rejects --model on continue.
        '--no-archive-after-execute',
        '--no-ide',
      ]);
    } finally {
      if (originalCliPath === undefined) delete process.env.AMP_CLI_PATH;
      else process.env.AMP_CLI_PATH = originalCliPath;
    }
  });

  it('builds arguments for continuing a specific CLI thread', () => {
    expect(buildAmpCliArgs({
      ...baseOptions,
      continue: 'T-test-thread',
      dangerouslyAllowAll: true,
      mcpConfig: { exa: { url: 'https://mcp.exa.ai/mcp' } },
    })).toEqual([
      'threads',
      'continue',
      'T-test-thread',
      '--execute',
      '--stream-json',
      '--stream-json-input',
      '--no-archive-after-execute',
      '--no-ide',
      '--dangerously-allow-all',
      '--mcp-config',
      '{"exa":{"url":"https://mcp.exa.ai/mcp"}}',
    ]);
  });

  it('continues the latest CLI thread when requested', () => {
    expect(buildAmpCliArgs({ ...baseOptions, continue: true }).slice(0, 4)).toEqual([
      'threads',
      'continue',
      '--last',
      '--execute',
    ]);
  });

  it('streams JSON messages from the CLI process', async () => {
    const controller = new AbortController();
    const transport = fixtureTransport();

    const messages = await collect(transport.execute({
      sessionId: 'session-stream',
      prompt: 'hello from ACP',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: controller.signal,
      steer: false,
    }));

    expect(messages).toEqual([
      expect.objectContaining({ type: 'system', subtype: 'init', session_id: 'T-cli-test' }),
      expect.objectContaining({ type: 'user' }),
      expect.objectContaining({ type: 'assistant', parent_tool_use_id: 'nested-tool' }),
      expect.objectContaining({
        type: 'assistant',
        parent_tool_use_id: null,
        result: expect.objectContaining({ prompt: 'hello from ACP', steer: false }),
      }),
    ]);
  });

  it('sends ordered image blocks as one JSON Lines user message', async () => {
    const content: AmpPromptContent[] = [
      { type: 'text', text: 'before' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } },
      { type: 'text', text: 'after' },
    ];

    const messages = await collect(fixtureTransport().execute({
      sessionId: 'session-image',
      prompt: 'beforeafter',
      content,
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
    }));

    expect(messages.at(-1)).toMatchObject({
      result: { prompt: 'beforeafter', content, steer: false },
    });
  });

  it('uploads every Orb image as a private attachment and cleans up on success, failure, and cancellation', async () => {
    const attachmentFixture = path.join(fixtureDir, 'attachments.mjs');
    await writeFile(attachmentFixture, `
import { readFile, stat } from 'node:fs/promises';
const args = process.argv.slice(2);
if (!args.includes('--orb-execute') || args.includes('--stream-json-input')) throw new Error('wrong remote input route');
const images = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--attach') {
    const file = args[++i];
    images.push({ file, data: (await readFile(file)).toString('base64'), mode: (await stat(file)).mode & 0o777 });
  }
}
let text = '';
for await (const chunk of process.stdin) text += chunk;
console.log(JSON.stringify({ type: 'user', message: { content: images } }));
if (text === 'fail') { console.error('upload failed'); process.exit(2); }
if (text === 'wait') await new Promise(resolve => setTimeout(resolve, 30000));
console.log(JSON.stringify({ type: 'result', is_error: false, result: text }));
`);
    const transport = createCliTransport(process.execPath, [attachmentFixture]);
    const content: AmpPromptContent[] = [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BAU=' } },
    ];
    for (const prompt of ['describe both', 'fail', 'wait']) {
      const messages: AmpStreamMessage[] = [];
      const controller = new AbortController();
      const stream = transport.execute({
        sessionId: `orb-${prompt}`,
        prompt,
        content,
        options: { ...baseOptions, cwd: fixtureDir, executor: 'orb' },
        signal: controller.signal,
      });
      const run = async () => {
        for await (const message of stream) messages.push(message);
      };
      if (prompt === 'fail') await expect(run()).rejects.toThrow('upload failed');
      else if (prompt === 'wait') {
        const iterator = stream[Symbol.asyncIterator]();
        messages.push((await iterator.next()).value!);
        controller.abort();
        await expect(iterator.next()).rejects.toThrow('aborted');
      } else await run();
      const images = messages[0]?.message?.content as { file: string; data: string; mode: number }[];
      expect(images.map(({ data }) => data)).toEqual(['AQID', 'BAU=']);
      expect(images.map(({ mode }) => mode)).toEqual([0o600, 0o600]);
      for (const image of images) await expect(access(path.dirname(image.file))).rejects.toThrow();
      if (prompt === 'describe both') expect(messages.at(-1)).toMatchObject({ result: prompt });
    }
  });

  it('continues streaming after an intermediate pause_turn', async () => {
    const transport = fixtureTransport();

    const messages = await collect(transport.execute({
      sessionId: 'session-pause',
      prompt: 'pause',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
      steer: false,
    }));

    expect(messages).toContainEqual(expect.objectContaining({
      type: 'assistant',
      message: expect.objectContaining({ stop_reason: 'pause_turn' }),
    }));
    expect(messages.at(-1)).toMatchObject({
      type: 'assistant',
      result: { prompt: 'pause' },
    });
  });

  it('finishes on other terminal stop reasons', async () => {
    const transport = fixtureTransport();

    const messages = await collect(transport.execute({
      sessionId: 'session-stop-sequence',
      prompt: 'stop sequence',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
      steer: false,
    }));

    expect(messages.at(-1)).toMatchObject({
      type: 'assistant',
      message: { stop_reason: 'stop_sequence' },
      result: { prompt: 'stop sequence' },
    });
  });

  it('includes CLI stderr when the process fails', async () => {
    const transport = fixtureTransport();

    await expect(collect(transport.execute({
      sessionId: 'session-fail',
      prompt: 'fail',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
      steer: false,
    }))).rejects.toThrow('Amp CLI process exited with code 2: fixture failure');
  });

  it('keeps the CLI process alive and writes steering input after cancellation', async () => {
    const controller = new AbortController();
    const transport = fixtureTransport();
    const iterator = transport.execute({
      sessionId: 'session-steer',
      prompt: 'wait',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: controller.signal,
      steer: false,
    })[Symbol.asyncIterator]();

    const initial = (await iterator.next()).value as AmpStreamMessage & { process_id: number };
    expect(initial.type).toBe('system');
    controller.abort();
    await expect(iterator.next()).rejects.toThrow('Amp CLI prompt was cancelled');
    await new Promise((resolve) => setTimeout(resolve, 20));

    const steered = await collect(transport.execute({
      sessionId: 'session-steer',
      prompt: 'wait',
      options: { ...baseOptions, cwd: fixtureDir, continue: 'T-cli-test' },
      signal: new AbortController().signal,
      steer: true,
    }));
    expect(steered).not.toContainEqual(expect.objectContaining({
      message: expect.objectContaining({
        content: [expect.objectContaining({ text: 'stale output' })],
      }),
    }));
    expect(steered.at(-1)).toMatchObject({
      type: 'assistant',
      result: {
        prompt: 'wait',
        steer: true,
        processId: initial.process_id,
      },
    });
  });

  it('delivers delayed initialization after steering an early cancellation', async () => {
    const controller = new AbortController();
    const transport = fixtureTransport();
    const iterator = transport.execute({
      sessionId: 'session-early-steer',
      prompt: 'early wait',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: controller.signal,
      steer: false,
    })[Symbol.asyncIterator]();

    const pending = iterator.next();
    await new Promise((resolve) => setTimeout(resolve, 1));
    controller.abort();
    await expect(pending).rejects.toThrow('Amp CLI prompt was cancelled');
    await new Promise((resolve) => setTimeout(resolve, 50));

    const steered = await collect(transport.execute({
      sessionId: 'session-early-steer',
      prompt: 'change direction',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
      steer: true,
    }));
    expect(steered).toContainEqual(expect.objectContaining({
      type: 'system',
      subtype: 'init',
      session_id: 'T-cli-test',
    }));
    expect(steered.at(-1)).toMatchObject({
      type: 'assistant',
      result: { prompt: 'change direction', steer: true },
    });
  });

  it('does not attribute a cancelled prompt response to a same-text replacement', async () => {
    const controller = new AbortController();
    const transport = fixtureTransport();
    const iterator = transport.execute({
      sessionId: 'session-repeat-steer',
      prompt: 'repeat',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: controller.signal,
      steer: false,
    })[Symbol.asyncIterator]();

    const initial = (await iterator.next()).value as AmpStreamMessage & { process_id: number };
    expect(initial).toMatchObject({ type: 'system', subtype: 'init' });
    controller.abort();
    await expect(iterator.next()).rejects.toThrow('Amp CLI prompt was cancelled');

    const steered = await collect(transport.execute({
      sessionId: 'session-repeat-steer',
      prompt: 'repeat',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
      steer: true,
    }));
    expect(steered).not.toContainEqual(expect.objectContaining({
      message: expect.objectContaining({
        content: [expect.objectContaining({ text: 'stale repeated output' })],
      }),
    }));
    expect(steered.at(-1)).toMatchObject({
      type: 'assistant',
      result: { prompt: 'repeat', steer: false },
    });
    const replacementInit = steered.find((message) => message.type === 'system') as
      | (AmpStreamMessage & { process_id: number })
      | undefined;
    expect(replacementInit?.process_id).not.toBe(initial.process_id);
  });

  it('terminates the CLI process on standard ACP cancellation', async () => {
    const controller = new AbortController();
    const transport = fixtureTransport(false);
    const iterator = transport.execute({
      sessionId: 'session-cancel',
      prompt: 'wait',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: controller.signal,
      steer: false,
    })[Symbol.asyncIterator]();

    const initial = (await iterator.next()).value as AmpStreamMessage & { process_id: number };
    controller.abort();
    await expect(iterator.next()).rejects.toThrow('Amp CLI prompt was cancelled');
    expect(() => process.kill(initial.process_id, 0)).toThrow();

    const restarted = await collect(transport.execute({
      sessionId: 'session-cancel',
      prompt: 'after cancel',
      options: { ...baseOptions, cwd: fixtureDir, continue: 'T-cli-test' },
      signal: new AbortController().signal,
      steer: true,
    }));
    const restartedInit = restarted.find((message) => message.type === 'system') as
      | (AmpStreamMessage & { process_id: number })
      | undefined;
    expect(restartedInit).toBeDefined();
    expect(restartedInit?.process_id).not.toBe(initial.process_id);
  });

  it('terminates a session with malformed output and starts a clean process next time', async () => {
    const transport = fixtureTransport();
    await expect(collect(transport.execute({
      sessionId: 'session-malformed',
      prompt: 'malformed',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
      steer: false,
    }))).rejects.toThrow('Failed to parse JSON response, raw line: not-json');

    const recovered = await collect(transport.execute({
      sessionId: 'session-malformed',
      prompt: 'recovered',
      options: { ...baseOptions, cwd: fixtureDir, continue: 'T-cli-test' },
      signal: new AbortController().signal,
      steer: false,
    }));
    expect(recovered).toContainEqual(expect.objectContaining({ type: 'system' }));
    expect(recovered.at(-1)).toMatchObject({
      type: 'assistant',
      result: { prompt: 'recovered' },
    });
  });
});

describe('Amp CLI hang guards', () => {
  const strayPids: number[] = [];
  let stubbornPath: string;
  let treePath: string;
  let orphanPath: string;

  beforeAll(async () => {
    stubbornPath = path.join(fixtureDir, 'stubborn-amp.mjs');
    await writeFile(stubbornPath, `
import { createInterface } from 'node:readline';
process.on('SIGTERM', () => {});
createInterface({ input: process.stdin }).on('line', (line) => {
  const input = JSON.parse(line);
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'T-cli-test', process_id: process.pid }));
  console.log(JSON.stringify({ type: 'user', message: { content: input.message.content } }));
});
`);
    treePath = path.join(fixtureDir, 'tree-amp.mjs');
    await writeFile(treePath, `
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
process.on('SIGTERM', () => process.exit(0));
createInterface({ input: process.stdin }).on('line', (line) => {
  const input = JSON.parse(line);
  const mcp = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'T-cli-test', process_id: mcp.pid }));
  console.log(JSON.stringify({ type: 'user', message: { content: input.message.content } }));
});
`);
    orphanPath = path.join(fixtureDir, 'orphan-amp.mjs');
    await writeFile(orphanPath, `
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
createInterface({ input: process.stdin }).on('line', (line) => {
  const input = JSON.parse(line);
  const grandchild = spawn('sleep', ['30'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true });
  grandchild.unref();
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'T-cli-test', process_id: grandchild.pid }));
  console.log(JSON.stringify({ type: 'user', message: { content: input.message.content } }));
  setTimeout(() => process.exit(1), 20);
});
`);
  });

  afterAll(() => {
    for (const pid of strayPids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  });

  it('escalates to SIGKILL when the CLI ignores SIGTERM on cancel', async () => {
    const transport = createCliTransport(process.execPath, [stubbornPath], false, { killGraceMs: 100 });
    transports.push(transport);
    const controller = new AbortController();
    const iterator = transport.execute({
      sessionId: 'session-stubborn',
      prompt: 'hello',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: controller.signal,
    })[Symbol.asyncIterator]();
    const init = (await iterator.next()).value as AmpStreamMessage & { process_id: number };
    strayPids.push(init.process_id);
    await iterator.next();
    controller.abort();
    await expect(iterator.next()).rejects.toThrow('Amp CLI prompt was cancelled');
    expect(() => process.kill(init.process_id, 0)).toThrow();
  }, 3000);

  it('waits in closeAll until a CLI that ignores SIGTERM is gone', async () => {
    const transport = createCliTransport(process.execPath, [stubbornPath], false, { killGraceMs: 100 });
    transports.push(transport);
    const iterator = transport.execute({
      sessionId: 'session-close-all',
      prompt: 'hello',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
    })[Symbol.asyncIterator]();
    const init = (await iterator.next()).value as AmpStreamMessage & { process_id: number };
    strayPids.push(init.process_id);
    await iterator.next();
    await transport.closeAll?.();
    expect(() => process.kill(init.process_id, 0)).toThrow();
  }, 3000);

  it('stops Amp\'s child processes with it, by SIGKILL if they ignore SIGTERM', async () => {
    const transport = createCliTransport(process.execPath, [treePath], false, { killGraceMs: 100 });
    transports.push(transport);
    const controller = new AbortController();
    const iterator = transport.execute({
      sessionId: 'session-tree',
      prompt: 'hello',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: controller.signal,
    })[Symbol.asyncIterator]();
    const init = (await iterator.next()).value as AmpStreamMessage & { process_id: number };
    strayPids.push(init.process_id);
    await iterator.next();
    controller.abort();
    await expect(iterator.next()).rejects.toThrow('Amp CLI prompt was cancelled');
    expect(() => process.kill(init.process_id, 0)).toThrow();
  }, 3000);

  it('fails the turn when the CLI exits while a grandchild holds its stdout', async () => {
    const transport = createCliTransport(process.execPath, [orphanPath], false);
    transports.push(transport);
    const iterator = transport.execute({
      sessionId: 'session-orphan',
      prompt: 'hello',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
    })[Symbol.asyncIterator]();
    const init = (await iterator.next()).value as AmpStreamMessage & { process_id: number };
    strayPids.push(init.process_id);
    await expect(collect({ [Symbol.asyncIterator]: () => iterator })).rejects.toThrow('Amp CLI process exited with code 1');
  }, 3000);

  it('ends the turn with the question as text when Amp calls ask_user_choice', async () => {
    const transport = fixtureTransport(false);
    const messages = await collect(transport.execute({
      sessionId: 'session-ask',
      prompt: 'ask choice',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
    }));
    const init = messages[0] as AmpStreamMessage & { process_id: number };
    const last = messages.at(-1);
    expect(last).toMatchObject({ type: 'assistant', message: { stop_reason: 'end_turn' } });
    const content = last?.message?.content as { type: string; text?: string }[];
    expect(content.map((part) => part.type)).toEqual(['text', 'text']);
    expect(content[1].text).toContain('Which database?');
    expect(content[1].text).toContain('1. Postgres: relational');
    expect(content[1].text).toContain('2. SQLite');
    expect(() => process.kill(init.process_id, 0)).toThrow();
  }, 3000);

  it('ends a silent turn with an error and stops the CLI', async () => {
    const transport = fixtureTransport(false, { idleTimeoutMs: 100 });
    const iterator = transport.execute({
      sessionId: 'session-idle',
      prompt: 'go silent',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
    })[Symbol.asyncIterator]();
    const init = (await iterator.next()).value as AmpStreamMessage & { process_id: number };
    await expect(collect({ [Symbol.asyncIterator]: () => iterator })).rejects.toThrow('Amp CLI sent no output');
    expect(() => process.kill(init.process_id, 0)).toThrow();
  }, 3000);

  it('reports the Amp error that came before the prompt echo when the CLI exits', async () => {
    const transport = fixtureTransport(false);
    await expect(collect(transport.execute({
      sessionId: 'session-too-large',
      prompt: 'too large',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
    }))).rejects.toThrow('Amp CLI process exited with code 1: Execute mode input is too large to send safely');
  }, 3000);

  it('drops an Amp error from before the prompt echo once the echo arrives', async () => {
    const transport = fixtureTransport(false);
    const error = await collect(transport.execute({
      sessionId: 'session-stale-error',
      prompt: 'stale error then exit',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
    })).then(() => null, (failure: Error) => failure);
    expect(error?.message).toBe('Amp CLI process exited with code 1');
  }, 3000);

  it('keeps only the end of a large stderr in the exit error', async () => {
    const transport = fixtureTransport(false);
    const error = await collect(transport.execute({
      sessionId: 'session-loud',
      prompt: 'loud fail',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
    })).then(() => null, (failure: Error) => failure);
    expect(error?.message).toEndWith('TAIL-MARKER');
    expect(error?.message.length).toBeLessThan(64 * 1024 + 100);
  });

  it('keeps waiting while a tool runs without output', async () => {
    const transport = fixtureTransport(false, { idleTimeoutMs: 100 });
    const messages = await collect(transport.execute({
      sessionId: 'session-slow-tool',
      prompt: 'slow tool',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
    }));
    expect(messages.at(-1)).toMatchObject({ message: { content: [{ text: 'slow done' }] } });
  }, 3000);
});

describe('Amp CLI reconcile from thread export', () => {
  const reconcileTuning = { reconcileSilenceMs: 50, reconcileCheckMs: 10 };
  const promptMessage = (text: string) => ({ role: 'user', messageId: 1, content: [{ type: 'text', text }] });
  const assistantMessage = (messageId: number, content: unknown[], stopReason: string) => ({
    role: 'assistant',
    messageId,
    state: { type: 'complete', stopReason },
    content,
  });

  it('emits the missed reply once and ends the turn when the export shows it finished', async () => {
    const calls: string[] = [];
    const transport = fixtureTransport(false, {
      ...reconcileTuning,
      exportThread: async (threadId) => {
        calls.push(threadId);
        return {
          messages: [
            promptMessage('go silent'),
            assistantMessage(2, [{ type: 'text', text: 'missed reply' }], 'end_turn'),
          ],
        };
      },
    });
    const iterator = transport.execute({
      sessionId: 'session-reconcile-done',
      prompt: 'go silent',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
    })[Symbol.asyncIterator]();
    const init = (await iterator.next()).value as AmpStreamMessage & { process_id: number };
    const rest = await collect({ [Symbol.asyncIterator]: () => iterator });
    expect(calls).toEqual(['T-cli-test']);
    expect(rest.map((message) => message.type)).toEqual(['user', 'assistant']);
    expect(rest[1]).toMatchObject({
      type: 'assistant',
      session_id: 'T-cli-test',
      message: { content: [{ type: 'text', text: 'missed reply' }], stop_reason: 'end_turn' },
    });
    expect(() => process.kill(init.process_id, 0)).toThrow();
  }, 3000);

  it('keeps waiting while the export shows the turn still running', async () => {
    let calls = 0;
    const transport = fixtureTransport(false, {
      ...reconcileTuning,
      exportThread: async () => {
        calls++;
        if (calls === 1) throw new Error('network down');
        return {
          messages: [
            promptMessage('go silent'),
            assistantMessage(2, [{ type: 'tool_use', id: 'toolu_x', name: 'Bash', input: {} }], 'tool_use'),
          ],
        };
      },
    });
    const controller = new AbortController();
    const iterator = transport.execute({
      sessionId: 'session-reconcile-running',
      prompt: 'go silent',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: controller.signal,
    })[Symbol.asyncIterator]();
    await iterator.next();
    expect((await iterator.next()).value).toMatchObject({ type: 'user' });
    let settled = false;
    const pending = iterator.next().finally(() => { settled = true; });
    while (calls < 3) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    controller.abort();
    await expect(pending).rejects.toThrow('cancelled');
  }, 3000);

  it('fails the turn when Amp went silent before the thread started', async () => {
    const transport = fixtureTransport(false, {
      ...reconcileTuning,
      exportThread: async () => { throw new Error('no export without a thread'); },
    });
    await expect(collect(transport.execute({
      sessionId: 'session-reconcile-no-thread',
      prompt: 'stall before init',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
    }))).rejects.toThrow('Amp lost its connection before the thread started; send your message again.');
  }, 3000);

  it('stops waiting on a hung export when the turn is cancelled', async () => {
    let exportStarted = false;
    const transport = fixtureTransport(false, {
      ...reconcileTuning,
      exportThread: () => {
        exportStarted = true;
        return new Promise(() => {});
      },
    });
    const controller = new AbortController();
    const turn = collect(transport.execute({
      sessionId: 'session-reconcile-hung-export',
      prompt: 'go silent',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: controller.signal,
    }));
    while (!exportStarted) await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await expect(turn).rejects.toThrow('cancelled');
  }, 3000);

  it('does not take an earlier reply to the same prompt as this turn\'s answer', async () => {
    const transport = fixtureTransport(false, {
      ...reconcileTuning,
      exportThread: async () => ({
        messages: [
          promptMessage('stall before init'),
          assistantMessage(2, [{ type: 'text', text: 'old reply' }], 'end_turn'),
        ],
      }),
    });
    await expect(collect(transport.execute({
      sessionId: 'session-reconcile-repeat',
      prompt: 'stall before init',
      options: { ...baseOptions, cwd: fixtureDir, continue: 'T-cli-test' },
      signal: new AbortController().signal,
    }))).rejects.toThrow('send your message again');
  }, 3000);

  it('gives Amp a full idle period to reconnect after the machine wakes', async () => {
    const realDateNow = Date.now;
    const realPerformanceNow = performance.now.bind(performance);
    let slept = 0;
    Date.now = () => realDateNow() + slept;
    performance.now = () => realPerformanceNow() + slept;
    try {
      let exports = 0;
      const transport = fixtureTransport(false, {
        idleTimeoutMs: 300,
        reconcileSilenceMs: 60 * 60 * 1000,
        reconcileCheckMs: 20,
        wakeLatenessMs: 1000,
        exportThread: async () => {
          exports++;
          return { messages: [promptMessage('go silent')] };
        },
      });
      const controller = new AbortController();
      const iterator = transport.execute({
        sessionId: 'session-wake',
        prompt: 'go silent',
        options: { ...baseOptions, cwd: fixtureDir },
        signal: controller.signal,
      })[Symbol.asyncIterator]();
      await iterator.next();
      expect((await iterator.next()).value).toMatchObject({ type: 'user' });
      const pending = iterator.next();
      pending.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      slept = 2 * 60 * 60 * 1000;
      while (exports === 0) await new Promise((resolve) => setTimeout(resolve, 10));
      await new Promise((resolve) => setTimeout(resolve, 50));
      controller.abort();
      await expect(pending).rejects.toThrow('cancelled');
    } finally {
      Date.now = realDateNow;
      performance.now = realPerformanceNow;
    }
  }, 3000);

  it('emits only the messages the stream missed', async () => {
    const transport = fixtureTransport(false, {
      ...reconcileTuning,
      exportThread: async () => ({
        messages: [
          promptMessage('tool then silent'),
          assistantMessage(2, [{ type: 'tool_use', id: 'toolu_lost', name: 'Bash', input: { cmd: 'ls' } }], 'tool_use'),
          {
            role: 'user',
            messageId: 3,
            content: [{ type: 'tool_result', toolUseID: 'toolu_lost', run: { status: 'done', result: 'files' } }],
          },
          assistantMessage(4, [{ type: 'text', text: 'all done' }], 'end_turn'),
        ],
      }),
    });
    const messages = await collect(transport.execute({
      sessionId: 'session-reconcile-partial',
      prompt: 'tool then silent',
      options: { ...baseOptions, cwd: fixtureDir },
      signal: new AbortController().signal,
    }));
    expect(messages.map((message) => message.type)).toEqual(['system', 'user', 'assistant', 'user', 'assistant']);
    expect(messages.filter((message) => JSON.stringify(message).includes('"tool_use"'))).toHaveLength(1);
    expect(messages[3]).toMatchObject({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_lost', content: 'files' }] },
    });
    expect(messages[4]).toMatchObject({ message: { content: [{ text: 'all done' }], stop_reason: 'end_turn' } });
  }, 3000);
});

describe('isCompiledBinary', () => {
  it.each([
    ['file:///$bunfs/root/amp-acp', true],
    ['file:///B:/~BUN/root/amp-acp.exe', true],
    ['file:///usr/lib/node_modules/amp-acp/dist/index.js', false],
  ])('%s -> %p', (url, expected) => {
    expect(isCompiledBinary(url)).toBe(expected);
  });

  it('is false when running from source', () => {
    expect(isCompiledBinary()).toBe(false);
  });
});
