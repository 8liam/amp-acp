import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ClientCapabilities, SessionNotification } from '@agentclientprotocol/sdk/unstable';
import type { AmpStreamMessage, AmpTransport } from './amp-transport.js';
import { readCompactionCount, type CompactionCounter } from './compaction.js';
import { AmpAcpAgent } from './server.js';
import type { AmpThreadMapping } from './thread-mapping-store.js';

const threadId = 'T-01a28d80-7e57-77bb-a388-58253e5c393a';
const otherSession = 'S-earlier-session';

const response = (cacheRead: number, cacheWrite: number, parent: string | null = null): AmpStreamMessage => ({
  type: 'assistant',
  session_id: threadId,
  parent_tool_use_id: parent,
  message: {
    content: [{ type: 'text', text: 'OK' }],
    stop_reason: parent ? 'tool_use' : 'end_turn',
    usage: { input_tokens: 4, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead, output_tokens: 4 },
  },
});

// Usage from a real thread that Amp compacted during its third turn.
const compactedTurns = [[response(0, 17618)], [response(17618, 7356)], [response(0, 32966)]];
const nextTurn = [response(32966, 500)];

interface Setup {
  turns: AmpStreamMessage[][];
  countCompactions: CompactionCounter;
  session?: ClientCapabilities['session'];
  compactionCheckTimeoutMs?: number;
}

async function setup({ turns, countCompactions, session = { compaction: {} }, compactionCheckTimeoutMs }: Setup) {
  const pending = [...turns];
  const transport: AmpTransport = {
    name: 'sdk',
    async *execute() {
      yield* pending.shift() ?? [];
    },
  };
  const updates: SessionNotification['update'][] = [];
  const mappings = new Map<string, AmpThreadMapping>([
    [otherSession, { sessionId: otherSession, threadId }],
  ]);
  const agent = new AmpAcpAgent({
    sessionUpdate: async ({ update }) => void updates.push(update),
    notify: async () => {},
  }, transport, {
    threadStore: {
      load: async (id) => mappings.get(id) ?? null,
      save: async (mapping) => void mappings.set(mapping.sessionId, mapping),
    },
    discoverModels: () => [],
    discoverPluginModes: () => [],
    countCompactions,
    ...(compactionCheckTimeoutMs ? { compactionCheckTimeoutMs } : {}),
  });
  await agent.initialize({ protocolVersion: 1, clientCapabilities: { session } });
  const { sessionId } = await agent.newSession({ cwd: '/tmp', mcpServers: [] });
  const prompt = (id = sessionId) => agent.prompt({ sessionId: id, prompt: [{ type: 'text', text: 'hi' }] });
  const compactions = () => updates.filter((update) => update.sessionUpdate === 'compaction_update');
  return { agent, sessionId, prompt, compactions };
}

/** Answers each read from a list and records how many were made. */
function counter(...answers: (number | Error)[]) {
  const calls: string[] = [];
  const count: CompactionCounter = async (id) => {
    calls.push(id);
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (typeof answer !== 'number') throw answer;
    return answer;
  };
  return { calls, count };
}

/** Never answers, and settles when aborted like the real reader. */
const hangs: CompactionCounter = (_id, _cwd, signal) => new Promise((_, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});

describe('compaction updates', () => {
  it('reports one compaction once and leaves other turns unchecked', async () => {
    const { calls, count } = counter(1);
    const { prompt, compactions } = await setup({ turns: [...compactedTurns, nextTurn], countCompactions: count });
    await prompt();
    await prompt();
    expect(calls).toEqual([]);
    await prompt();
    const expected = [{ sessionUpdate: 'compaction_update' as const, compactionId: `${threadId}:compaction-1`, status: 'completed' as const }];
    expect(compactions()).toEqual(expected);
    await prompt();
    expect(calls).toEqual([threadId]);
    expect(compactions()).toEqual(expected);
  });

  it('reports a compaction between two responses of one turn', async () => {
    const { prompt, compactions } = await setup({
      turns: [[response(40000, 60000), response(100000, 5000), response(50000, 8000), response(58000, 900)]],
      countCompactions: counter(1).count,
    });
    await prompt();
    expect(compactions()).toHaveLength(1);
  });

  it('reports nothing when the cache expired without a compaction', async () => {
    const { calls, count } = counter(0);
    const { prompt, compactions } = await setup({ turns: compactedTurns, countCompactions: count });
    for (const _ of compactedTurns) await prompt();
    expect(calls).toHaveLength(1);
    expect(compactions()).toEqual([]);
  });

  it('checks and reports nothing without the client capability', async () => {
    const { calls, count } = counter(1);
    const { prompt, compactions } = await setup({ turns: compactedTurns, countCompactions: count, session: {} });
    for (const _ of compactedTurns) await prompt();
    expect(calls).toEqual([]);
    expect(compactions()).toEqual([]);
  });

  it('ignores subagent usage and repeated reports of one response', async () => {
    const { calls, count } = counter(1);
    const { prompt } = await setup({
      turns: [[
        response(40000, 60000),
        response(0, 9000, 'toolu_1'),
        response(100000, 90000),
        response(100000, 90000),
        response(190000, 500),
      ]],
      countCompactions: count,
    });
    await prompt();
    expect(calls).toEqual([]);
  });

  it('keeps the turn result when a check fails, and retries once on the next turn', async () => {
    const { calls, count } = counter(new Error('offline'), 1);
    const { prompt, compactions } = await setup({ turns: [...compactedTurns, nextTurn], countCompactions: count });
    await prompt();
    await prompt();
    expect((await prompt()).stopReason).toBe('end_turn');
    expect(compactions()).toEqual([]);
    await prompt();
    expect(calls).toHaveLength(2);
    expect(compactions()).toHaveLength(1);
  });

  it('keeps the turn result when a check never answers', async () => {
    const { prompt, compactions } = await setup({
      turns: compactedTurns, countCompactions: hangs, compactionCheckTimeoutMs: 20,
    });
    await prompt();
    await prompt();
    expect((await prompt()).stopReason).toBe('end_turn');
    expect(compactions()).toEqual([]);
  });

  it('ends a turn cancelled during the check', async () => {
    const checking = Promise.withResolvers<void>();
    const { agent, sessionId, prompt } = await setup({
      turns: compactedTurns,
      countCompactions: (...args) => {
        checking.resolve();
        return hangs(...args);
      },
      compactionCheckTimeoutMs: 60_000,
    });
    await prompt();
    await prompt();
    const turn = prompt();
    await checking.promise;
    await agent.cancel({ sessionId });
    expect((await turn).stopReason).toBe('cancelled');
  });

  it('does not report compactions from before the session was resumed', async () => {
    const { calls, count } = counter(2, 2, 3);
    const { agent, prompt, compactions } = await setup({
      turns: [...compactedTurns, [response(0, 34000)]], countCompactions: count,
    });
    await agent.resumeSession({ sessionId: otherSession, cwd: '/tmp', mcpServers: [] });
    expect(calls).toHaveLength(1);
    for (const _ of compactedTurns) await prompt(otherSession);
    expect(compactions()).toEqual([]);
    await prompt(otherSession);
    expect(compactions()).toMatchObject([{ compactionId: `${threadId}:compaction-3` }]);
  });

  it('reports nothing when the count at resume is unknown', async () => {
    const { agent, prompt, compactions } = await setup({
      turns: compactedTurns, countCompactions: counter(new Error('offline'), 2).count,
    });
    await agent.resumeSession({ sessionId: otherSession, cwd: '/tmp', mcpServers: [] });
    for (const _ of compactedTurns) await prompt(otherSession);
    expect(compactions()).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('readCompactionCount', () => {
  const originalCliPath = process.env.AMP_CLI_PATH;
  const dirs: string[] = [];

  function fakeAmp(source: string): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'amp-acp-compaction-'));
    dirs.push(dir);
    const command = path.join(dir, 'amp');
    writeFileSync(command, `#!${process.execPath}\n${source}`);
    chmodSync(command, 0o755);
    process.env.AMP_CLI_PATH = command;
    return dir;
  }

  afterEach(() => {
    if (originalCliPath === undefined) delete process.env.AMP_CLI_PATH;
    else process.env.AMP_CLI_PATH = originalCliPath;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  const never = new AbortController().signal;

  it('reads the count from amp threads context', async () => {
    fakeAmp(`
if (process.argv.slice(2).join(' ') !== 'threads context ${threadId}') process.exit(2);
console.log(JSON.stringify({ compactionCount: 3 }));`);
    expect(await readCompactionCount(threadId, os.tmpdir(), never)).toBe(3);
  });

  it('rejects when the CLI fails or reports no count', async () => {
    fakeAmp('console.error("no such thread"); process.exit(1);');
    await expect(readCompactionCount(threadId, os.tmpdir(), never)).rejects.toThrow('exited with code 1: no such thread');
    fakeAmp('console.log("{}");');
    await expect(readCompactionCount(threadId, os.tmpdir(), never)).rejects.toThrow('reported no compactionCount');
  });

  it('stops the CLI when the agent shuts down during a check', async () => {
    const dir = fakeAmp(`
require('node:fs').writeFileSync(require('node:path').join(__dirname, 'pid.tmp'), String(process.pid));
require('node:fs').renameSync(require('node:path').join(__dirname, 'pid.tmp'), require('node:path').join(__dirname, 'pid'));
setInterval(() => {}, 1000);`);
    const { agent, prompt } = await setup({
      turns: compactedTurns, countCompactions: readCompactionCount, compactionCheckTimeoutMs: 60_000,
    });
    await prompt();
    await prompt();
    const turn = prompt();
    const pidFile = path.join(dir, 'pid');
    while (!existsSync(pidFile)) await new Promise((resolve) => setTimeout(resolve, 5));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await agent.close();
    expect(() => process.kill(pid, 0)).toThrow();
    expect((await turn).stopReason).toBe('end_turn');
  });
});
