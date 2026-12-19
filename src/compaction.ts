import { spawn } from 'node:child_process';
import { appendStderr, isAmpThreadId, killChild, type AmpStreamMessage } from './amp-transport.js';
import { AMP_COMPACTION_CACHE_RATIO, AMP_COMPACTION_CHECK_ATTEMPTS, AMP_KILL_GRACE_MS } from './config.js';

/** Reads how often Amp has compacted a thread. Settles only once its CLI has stopped. */
export type CompactionCounter = (threadId: string, cwd: string, signal: AbortSignal) => Promise<number>;

function parseCompactionCount(output: string): number {
  const context: unknown = JSON.parse(output);
  const count = typeof context === 'object' && context !== null && 'compactionCount' in context
    ? context.compactionCount
    : undefined;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
    throw new Error('amp threads context reported no compactionCount');
  }
  return count;
}

/** Read `compactionCount` from `amp threads context <id>`. */
export const readCompactionCount: CompactionCounter = async (threadId, cwd, signal) => {
  if (!isAmpThreadId(threadId)) throw new Error(`Invalid Amp thread ID: ${threadId}`);
  signal.throwIfAborted();
  const child = spawn(process.env.AMP_CLI_PATH ?? 'amp', ['threads', 'context', threadId], {
    cwd,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    // killChild signals the process group.
    detached: process.platform !== 'win32',
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => appendStderr(stderr, chunk));
  let onAbort = (): void => {};
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      onAbort = () => void killChild(child, AMP_KILL_GRACE_MS).then(() => reject(signal.reason));
      signal.addEventListener('abort', onAbort, { once: true });
      child.once('error', reject);
      child.once('close', (exitCode) => {
        if (!signal.aborted) resolve(exitCode);
      });
    });
    if (code !== 0) {
      const details = Buffer.concat(stderr).toString().trim();
      throw new Error(`amp threads context exited with code ${code}${details ? `: ${details}` : ''}`);
    }
    return parseCompactionCount(Buffer.concat(stdout).toString());
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
};

interface PromptTokens {
  total: number;
  cacheRead: number;
}

function promptTokens(usage: unknown): PromptTokens | null {
  if (typeof usage !== 'object' || usage === null) return null;
  const fields = usage as Record<string, unknown>;
  const count = (key: string): number => {
    const value = fields[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };
  const cacheRead = count('cache_read_input_tokens');
  const total = count('input_tokens') + count('cache_creation_input_tokens') + cacheRead;
  return total > 0 ? { total, cacheRead } : null;
}

/**
 * Finds compactions of one session's thread. A fall in cached tokens only
 * raises a suspicion, since an expired cache looks the same; the thread's
 * compaction count decides.
 */
export class CompactionTracker {
  #previous: PromptTokens | null = null;
  #cacheUsed = false;
  #checksLeft = 0;
  #reported: number | undefined;

  /** `reported` is the count the client needs no update for; undefined when the thread predates this process. */
  constructor(reported?: number) {
    this.#reported = reported;
  }

  get needsCheck(): boolean {
    return this.#checksLeft > 0;
  }

  observe(message: AmpStreamMessage): void {
    // Subagents have their own context window.
    if (message.type !== 'assistant' || message.parent_tool_use_id != null) return;
    const current = promptTokens(message.message?.usage);
    if (!current) return;
    const previous = this.#previous;
    // One response can arrive as several messages with the same usage.
    if (previous?.total === current.total && previous.cacheRead === current.cacheRead) return;
    if (previous && this.#cacheUsed && current.cacheRead < previous.total * AMP_COMPACTION_CACHE_RATIO) {
      this.#checksLeft = AMP_COMPACTION_CHECK_ATTEMPTS;
    }
    this.#previous = current;
    this.#cacheUsed ||= current.cacheRead > 0;
  }

  beginCheck(): void {
    this.#checksLeft--;
  }

  /** Set the starting count of a thread that predates this process. */
  seed(count: number): void {
    this.#reported ??= count;
  }

  /** Ordinals of the compactions to report. An unknown starting count reports none: they may all be old. */
  confirm(count: number): number[] {
    this.#checksLeft = 0;
    this.seed(count);
    const reported = this.#reported ?? count;
    return Array.from({ length: Math.max(0, count - reported) }, (_, index) => reported + index + 1);
  }

  markReported(ordinal: number): void {
    this.#reported = ordinal;
  }
}
