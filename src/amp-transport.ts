import { execute, type AmpOptions } from '@ampcode/sdk';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AMP_EXIT_STDIO_GRACE_MS,
  AMP_IDLE_TIMEOUT_MS,
  AMP_KILL_GRACE_MS,
  AMP_RECONCILE_CHECK_MS,
  AMP_RECONCILE_EXPORT_TIMEOUT_MS,
  AMP_RECONCILE_SILENCE_MS,
  AMP_STDERR_MAX_BYTES,
  AMP_WAKE_LATENESS_MS,
  BLOCKING_AMP_TOOLS,
} from './config.js';
import {
  exportedToStreamMessage,
  exportThreadHistory,
  normalizeExport,
  type ExportedThreadMessage,
  type ThreadHistoryExporter,
} from './thread-history.js';

const attachmentDirs = new Set<string>();
let attachmentCleanupInstalled = false;

function cleanupAttachmentDirs(): void {
  for (const dir of attachmentDirs) {
    attachmentDirs.delete(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* best effort during shutdown */ }
  }
}

function installAttachmentCleanup(): void {
  if (attachmentCleanupInstalled) return;
  attachmentCleanupInstalled = true;
  process.once('exit', cleanupAttachmentDirs);
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
    process.once(signal, () => {
      cleanupAttachmentDirs();
      process.exit(code);
    });
  }
}

/** Appends stderr output, dropping the oldest bytes beyond the cap. */
export function appendStderr(buffers: Buffer[], chunk: Buffer): void {
  buffers.push(chunk);
  let total = buffers.reduce((sum, buffer) => sum + buffer.length, 0);
  while (total > AMP_STDERR_MAX_BYTES) {
    const first = buffers[0];
    if (!first) break;
    const excess = total - AMP_STDERR_MAX_BYTES;
    if (first.length <= excess) {
      buffers.shift();
      total -= first.length;
    } else {
      buffers[0] = first.subarray(excess);
      total -= excess;
    }
  }
}

export type AmpMcpServerConfig =
  | {
      command: string;
      args?: string[];
      env?: Record<string, string>;
      disabled?: boolean;
    }
  | {
      url: string;
      headers?: Record<string, string>;
      disabled?: boolean;
      transport?: string;
    };

export type AmpMcpConfig = Record<string, AmpMcpServerConfig>;

/**
 * Amp agent mode key, registered by an installed Amp plugin (e.g.
 * "grok45") or another agent such as "external-agent:claude-code".
 * Model selections use `--model` instead of `--mode`.
 */
export type AmpMode = string & {};

/**
 * Amp reasoning effort, passed as `--effort <level>`. Amp accepts it only
 * together with `--model`, and only when it creates the thread.
 */
export type AmpEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface AmpExecutionOptions {
  cwd: string;
  env?: Record<string, string>;
  /** Model id for `--model <provider/model>`; omitted to let Amp pick. */
  model?: string;
  /** Agent-mode key for `--mode <key>`; only agent selections use --mode. */
  agentMode?: AmpMode;
  effort?: AmpEffort;
  /** Include Amp thinking blocks in the stream (`--stream-json-thinking`). */
  thinking?: boolean;
  executor?: 'local' | 'orb';
  project?: string;
  dangerouslyAllowAll?: boolean;
  mcpConfig?: AmpMcpConfig;
  continue?: boolean | string;
  /** Amp settings file for `--settings-file`; it replaces the user's settings file. */
  settingsFile?: string;
}

export interface AmpStreamMessage {
  type: string;
  session_id?: string;
  subtype?: string;
  is_error?: boolean;
  error?: string;
  /** Token usage, reported on `assistant` and `result` messages; shape is Amp's Claude Code-compatible usage object. */
  usage?: unknown;
  /** MCP server connection reports from the `system` init message. */
  mcp_servers?: unknown;
  /** Tool calls blocked by project permissions in the `result` message. */
  permission_denials?: unknown;
  /** Set for subagent messages; their text is not the parent prompt echo. */
  parent_tool_use_id?: string | null;
  message?: {
    content: unknown;
    stop_reason?: unknown;
    usage?: unknown;
  };
}

export interface AmpExecutionRequest {
  sessionId: string;
  prompt: string;
  /** Ordered multimodal input; omitted for text-only turns. */
  content?: AmpPromptContent[];
  options: AmpExecutionOptions;
  signal: AbortSignal;
  /** Inject this input into the live Amp process as a steer instruction. */
  steer?: boolean;
}

export type AmpPromptContent =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

export interface AmpTransport {
  readonly name: 'cli' | 'sdk';
  /** Preserves the Amp process across ACP cancellation for cancel-then-prompt steering. */
  readonly supportsSteering?: boolean;
  execute(request: AmpExecutionRequest): AsyncIterable<AmpStreamMessage>;
  closeSession?(sessionId: string): void;
  /** Resolves once every Amp CLI has stopped, SIGKILL fallback included. */
  closeAll?(): Promise<void>;
}

export interface AmpThreadLifecycleOptions {
  command?: string;
  commandArgs?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

const AMP_THREAD_ID_PATTERN = /^T-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAmpThreadId(value: unknown): value is string {
  return typeof value === 'string' && AMP_THREAD_ID_PATTERN.test(value);
}

export function buildAmpArchiveArgs(threadId: string, archived: boolean): string[] {
  if (!isAmpThreadId(threadId)) {
    throw new Error(`Invalid Amp thread ID: ${threadId}`);
  }
  return archived
    ? ['threads', 'archive', threadId]
    : ['threads', 'archive', '--unarchive', threadId];
}

export async function setAmpThreadArchived(
  threadId: string,
  archived: boolean,
  options: AmpThreadLifecycleOptions = {},
): Promise<void> {
  const command = options.command ?? process.env.AMP_CLI_PATH ?? 'amp';
  const child = spawn(command, [
    ...(options.commandArgs ?? []),
    ...buildAmpArchiveArgs(threadId, archived),
  ], {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const stderr: Buffer[] = [];
  child.stderr.on('data', (chunk: Buffer) => appendStderr(stderr, chunk));

  const { code, processSignal } = await new Promise<{
    code: number | null;
    processSignal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, processSignal) => resolve({ code, processSignal }));
  });

  if (code === null) {
    throw new Error(`Amp CLI process was killed by signal ${processSignal ?? 'unknown'}`);
  }
  if (code !== 0) {
    const details = Buffer.concat(stderr).toString().trim();
    throw new Error(`Amp CLI process exited with code ${code}${details ? `: ${details}` : ''}`);
  }
}

/** Bun compiled binaries load their modules from an embedded `$bunfs` (`~BUN` on Windows) filesystem. */
export function isCompiledBinary(moduleUrl: string = import.meta.url): boolean {
  return moduleUrl.startsWith('file:///$bunfs/') || moduleUrl.includes('/~BUN/');
}

/**
 * A compiled binary bundles no Amp CLI, so its package lookups start from the
 * working directory. There, the SDK would run the opened project's @ampcode/cli.
 */
function sdkWouldRunProjectAmpCli(): boolean {
  if (!isCompiledBinary()) return false;
  try {
    createRequire(import.meta.url).resolve('@ampcode/cli/package.json');
    return true;
  } catch {
    return false;
  }
}

const sdkTransport: AmpTransport = {
  name: 'sdk',
  execute(request) {
    // The pinned SDK has no --model option and validates streaming input as
    // text-only. Use the CLI for explicit models, image turns, and when the SDK
    // would pick a project's Amp CLI, including Orbs.
    if (request.options.model || request.content || sdkWouldRunProjectAmpCli()) {
      const cli = createCliTransport();
      return (async function* () {
        try {
          yield* cli.execute(request);
        } finally {
          void cli.closeAll?.();
        }
      })();
    }
    return execute({
      prompt: request.prompt,
      options: buildAmpSdkOptions(request.options),
      signal: request.signal,
    });
  },
};

export function buildAmpSdkOptions(options: AmpExecutionOptions): AmpOptions {
  return {
    cwd: options.cwd,
    env: options.env,
    // Explicit models and image turns take the CLI path above, so this SDK
    // path carries no model, effort, or --execute flags.
    mode: options.agentMode,
    ...(options.thinking !== undefined ? { thinking: options.thinking } : {}),
    executor: options.executor,
    project: options.project,
    noArchiveAfterExecute: true,
    dangerouslyAllowAll: options.dangerouslyAllowAll,
    mcpConfig: options.mcpConfig,
    continue: options.continue,
    settingsFile: options.settingsFile,
  };
}

export function buildAmpCliArgs(options: AmpExecutionOptions): string[] {
  const args: string[] = [];

  if (typeof options.continue === 'string') {
    args.push('threads', 'continue', options.continue);
  } else if (options.continue) {
    args.push('threads', 'continue', '--last');
  }

  args.push('--execute', options.thinking ? '--stream-json-thinking' : '--stream-json');
  if (options.executor === 'orb') {
    args.push('--orb-execute');
    if (options.project) args.push('--project', options.project);
  } else {
    // Streaming input keeps one local Amp process alive across turns and lets
    // a later prompt set Amp's top-level `steer` marker.
    args.push('--stream-json-input');
  }
  args.push('--no-archive-after-execute');
  // With the IDE connection on, Amp can wait for an editor before writing any output.
  args.push('--no-ide');
  if (options.agentMode) args.push('--mode', options.agentMode);
  // Amp pins model and effort when it creates a thread and rejects both on `threads continue`.
  if (options.model && !options.continue) {
    args.push('--model', options.model);
    if (options.effort) args.push('--effort', options.effort);
  }
  if (options.dangerouslyAllowAll) args.push('--dangerously-allow-all');
  if (options.mcpConfig) args.push('--mcp-config', JSON.stringify(options.mcpConfig));
  if (options.settingsFile) args.push('--settings-file', options.settingsFile);

  return args;
}

function formatPromptInput(
  prompt: string,
  steer: boolean,
  content?: AmpPromptContent[],
): string {
  const blocks = content ?? [{ type: 'text', text: prompt }];
  return `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: blocks,
    },
    steer,
  })}\n`;
}

interface QueuedMessage {
  message: AmpStreamMessage;
  promptSequence?: number;
}

interface QueueWaiter {
  resolve(message: QueuedMessage): void;
  reject(error: Error): void;
}

class MessageQueue {
  private messages: QueuedMessage[] = [];
  private waiters: QueueWaiter[] = [];
  private error: Error | null = null;

  push(message: QueuedMessage): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve(message);
    } else {
      this.messages.push(message);
    }
  }

  fail(error: Error): void {
    if (this.error) return;
    this.error = error;
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  shift(signal: AbortSignal): Promise<QueuedMessage> {
    if (signal.aborted) return Promise.reject(abortedError());
    const message = this.messages.shift();
    if (message) return Promise.resolve(message);
    if (this.error) return Promise.reject(this.error);

    return new Promise((resolve, reject) => {
      const waiter: QueueWaiter = {
        resolve: (next) => {
          signal.removeEventListener('abort', onAbort);
          resolve(next);
        },
        reject: (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(abortedError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }
}

interface CliSession {
  child: ChildProcessWithoutNullStreams;
  queue: MessageQueue;
  stderr: Buffer[];
  nextPromptSequence: number;
  pendingPromptEchoes: { prompt: string; sequence: number }[];
  /** Error Amp reported before echoing a prompt, typically just before it exits. */
  preEchoError?: string;
  /** Amp thread this process writes to, once known. */
  threadId?: string;
  /** Count of stdout lines read, to notice output that arrives during a reconcile. */
  outputLines: number;
}

function abortedError(): Error {
  const error = new Error('Amp CLI prompt was cancelled');
  error.name = 'AbortError';
  return error;
}

function processExitError(
  code: number | null,
  processSignal: NodeJS.Signals | null,
  stderr: Buffer[],
  ampError?: string,
): Error {
  if (code === null) return new Error(`Amp CLI process was killed by signal ${processSignal ?? 'unknown'}`);
  const details = [ampError, Buffer.concat(stderr).toString().trim()].filter(Boolean).join('\n');
  return new Error(`Amp CLI process exited with code ${code}${details ? `: ${details}` : ''}`);
}

function getPromptText(prompt: string, content?: AmpPromptContent[]): string {
  if (!content) return prompt;
  return content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

function isPromptEcho(message: AmpStreamMessage, prompt: string): boolean {
  if (message.type !== 'user' || message.parent_tool_use_id != null || !Array.isArray(message.message?.content)) return false;
  if (message.message.content.some((part) => (
    typeof part === 'object' && part !== null &&
    'type' in part && part.type === 'tool_result'
  ))) return false;
  const text = message.message.content
    .filter((part): part is { type: 'text'; text: string } => (
      typeof part === 'object' && part !== null &&
      'type' in part && part.type === 'text' &&
      'text' in part && typeof part.text === 'string'
    ))
    .map((part) => part.text)
    .join('');
  return text === prompt;
}

function contentParts(message: AmpStreamMessage): Record<string, unknown>[] {
  const content = message.message?.content;
  if (!Array.isArray(content)) return [];
  return content.filter((part): part is Record<string, unknown> => typeof part === 'object' && part !== null);
}

/** Tracks tool calls Amp started and has not answered; they may run silently for a long time. */
function trackOpenTools(openToolIds: Set<string>, message: AmpStreamMessage): void {
  for (const part of contentParts(message)) {
    if (message.type === 'assistant' && part.type === 'tool_use' && typeof part.id === 'string') {
      openToolIds.add(part.id);
    } else if (message.type === 'user' && part.type === 'tool_result' && typeof part.tool_use_id === 'string') {
      openToolIds.delete(part.tool_use_id);
    }
  }
}

function formatDuration(ms: number): string {
  return ms >= 60_000 ? `${ms / 60_000} minutes` : `${ms} ms`;
}

function isPromptComplete(message: AmpStreamMessage): boolean {
  const stopReason = message.message?.stop_reason;
  return message.type === 'result' || (
    message.type === 'assistant' &&
    message.parent_tool_use_id == null &&
    typeof stopReason === 'string' &&
    stopReason !== 'tool_use' &&
    stopReason !== 'pause_turn'
  );
}

const blockingTools: ReadonlySet<string> = new Set(BLOCKING_AMP_TOOLS);

function isBlockingToolUse(part: unknown): part is { type: 'tool_use'; name: string; input?: unknown } {
  return typeof part === 'object' && part !== null &&
    'type' in part && part.type === 'tool_use' &&
    'name' in part && typeof part.name === 'string' && blockingTools.has(part.name);
}

function choiceLabel(option: unknown): string {
  if (typeof option === 'string') return option;
  if (typeof option !== 'object' || option === null) return JSON.stringify(option);
  const { label, title, value, description } = option as Record<string, unknown>;
  const name = [label, title, value].find((field) => typeof field === 'string');
  if (typeof name !== 'string') return JSON.stringify(option);
  return typeof description === 'string' && description ? `${name}: ${description}` : name;
}

/** Text that asks the ACP user the question Amp could not ask in execute mode. */
function renderUserChoice(input: unknown): string {
  const fields = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
  const question = [fields.question, fields.prompt, fields.title].find((field) => typeof field === 'string');
  const options = [fields.options, fields.choices].find(Array.isArray);
  if (typeof question !== 'string' || !options) {
    return `Amp asked for a choice:\n\n${JSON.stringify(input, null, 2)}\n\nReply with your answer to continue.`;
  }
  const lines = options.map((option, index) => `${index + 1}. ${choiceLabel(option)}`);
  return `${question}\n\n${lines.join('\n')}\n\nReply with your choice to continue.`;
}

/**
 * Amp's interactive tools wait forever in execute mode. Turn such a call into
 * a finished assistant message that asks the question as text.
 */
function asUserChoiceTurn(message: AmpStreamMessage): AmpStreamMessage | null {
  const content = message.message?.content;
  if (
    message.type !== 'assistant' || message.parent_tool_use_id != null ||
    message.message?.stop_reason !== 'tool_use' || !Array.isArray(content) ||
    !content.some(isBlockingToolUse)
  ) return null;
  return {
    ...message,
    message: {
      ...message.message,
      content: content.map((part) => isBlockingToolUse(part)
        ? { type: 'text', text: renderUserChoice(part.input) }
        : part),
      stop_reason: 'end_turn',
    },
  };
}

function exportedStopReason(state: unknown): string | undefined {
  if (typeof state !== 'object' || state === null) return undefined;
  const { type, stopReason } = state as Record<string, unknown>;
  return type === 'complete' && typeof stopReason === 'string' ? stopReason : undefined;
}

/**
 * The messages of this turn the stream did not deliver, once Amp's server
 * shows the turn finished. Stream lines carry no ids, so they are matched by
 * position: `forwarded` messages after the prompt were already delivered.
 */
function missedTurnMessages(
  messages: ExportedThreadMessage[],
  promptText: string,
  forwarded: number,
): AmpStreamMessage[] | null {
  let promptIndex = -1;
  messages.forEach((message, index) => {
    if (message.role === 'user' && isPromptEcho({ type: 'user', message: { content: message.content } }, promptText)) {
      promptIndex = index;
    }
  });
  if (promptIndex === -1) return null;
  const turn = messages.slice(promptIndex + 1).flatMap((message): AmpStreamMessage[] => {
    const streamMessage = exportedToStreamMessage(message);
    if (!streamMessage) return [];
    const stopReason = exportedStopReason(message.state);
    return [{
      type: streamMessage.type,
      parent_tool_use_id: null,
      message: { ...streamMessage.message, ...(stopReason ? { stop_reason: stopReason } : {}) },
    }];
  });
  const last = turn.at(-1);
  if (!last || last.type !== 'assistant' || !isPromptComplete(last)) return null;
  return turn.slice(forwarded);
}

/**
 * Amp runs in its own process group on POSIX so a kill also reaches its MCP
 * servers and shell commands. Windows gets no `detached`: it would open a
 * console window; `taskkill /T` walks the tree there instead.
 */
function spawnAmp(command: string, args: string[], options: AmpExecutionOptions): ChildProcessWithoutNullStreams {
  return spawn(command, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
}

/** Whether any process of the group was there to receive the signal. */
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * SIGTERM Amp's process group, then SIGKILL whatever of it is still running
 * after the grace period. Resolves once the group is gone or was SIGKILLed.
 */
export function killChild(child: ChildProcess, graceMs: number): Promise<void> {
  const { pid } = child;
  if (pid === undefined) return Promise.resolve();
  if (process.platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    const taskkill = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    taskkill.once('error', () => child.kill('SIGKILL'));
    return exited;
  }
  // The leader may be gone while its MCP servers or shell children live on.
  if (!signalGroup(pid, 'SIGTERM')) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signalGroup(pid, 'SIGKILL');
      resolve();
    }, graceMs);
    const leaderGone = () => {
      if (signalGroup(pid, 0)) return;
      clearTimeout(timer);
      resolve();
    };
    if (child.exitCode !== null || child.signalCode !== null) leaderGone();
    else child.once('exit', leaderGone);
  });
}

/**
 * A grandchild that inherited stdout keeps the pipe open after Amp exits, so
 * `close` never fires. Close stdio ourselves once output had time to drain.
 */
function closeStdioAfterExit(child: ChildProcessWithoutNullStreams): void {
  child.once('exit', () => {
    setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, AMP_EXIT_STDIO_GRACE_MS).unref();
  });
}

async function* runOneShot(
  command: string,
  commandArgs: string[],
  request: AmpExecutionRequest,
  killGraceMs: number,
): AsyncIterable<AmpStreamMessage> {
  const { prompt, content, options, signal } = request;
  signal.throwIfAborted();

  const args = [...commandArgs, ...buildAmpCliArgs(options)];
  let attachmentDir: string | undefined;
  try {
    if (content && options.executor === 'orb') {
      // Remote execute uploads attachments; local paths alone would not
      // be readable in the orb. Keep files private and remove on all exits.
      attachmentDir = await mkdtemp(path.join(os.tmpdir(), 'amp-acp-images-'));
      attachmentDirs.add(attachmentDir);
      installAttachmentCleanup();
      for (const block of content) {
        if (block.type !== 'image') continue;
        const extension = block.source.media_type.split('/')[1];
        const file = path.join(attachmentDir, `${args.length}.${extension}`);
        await writeFile(file, Buffer.from(block.source.data, 'base64'), { mode: 0o600 });
        args.push('--attach', file);
      }
    }
    signal.throwIfAborted();
    const child = spawnAmp(command, args, options);
    const stderr: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => appendStderr(stderr, chunk));
    closeStdioAfterExit(child);

    const completion = new Promise<{ code: number | null; processSignal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, processSignal) => resolve({ code, processSignal }));
    });
    const abort = () => void killChild(child, killGraceMs);
    signal.addEventListener('abort', abort, { once: true });

    child.stdin.on('error', () => {});
    child.stdin.end(content && options.executor !== 'orb'
      ? JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n'
      : prompt);

    try {
      const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
      for await (const line of lines) {
        if (!line.trim()) continue;
        try {
          yield JSON.parse(line) as AmpStreamMessage;
        } catch {
          throw new Error(`Failed to parse JSON response, raw line: ${line}`);
        }
      }

      const { code, processSignal } = await completion;
      if (signal.aborted) throw new Error('Amp CLI process was aborted');
      if (code === null) throw new Error(`Amp CLI process was killed by signal ${processSignal ?? 'unknown'}`);
      if (code !== 0) {
        const details = Buffer.concat(stderr).toString().trim();
        throw new Error(`Amp CLI process exited with code ${code}${details ? `: ${details}` : ''}`);
      }
    } finally {
      signal.removeEventListener('abort', abort);
      // Also stops what Amp left running after a normal exit.
      void killChild(child, killGraceMs);
    }
  } finally {
    if (attachmentDir) {
      attachmentDirs.delete(attachmentDir);
      await rm(attachmentDir, { recursive: true, force: true });
    }
  }
}

export interface CliTransportTuning {
  idleTimeoutMs?: number;
  killGraceMs?: number;
  reconcileSilenceMs?: number;
  reconcileCheckMs?: number;
  reconcileExportTimeoutMs?: number;
  wakeLatenessMs?: number;
  exportThread?: ThreadHistoryExporter;
}

type TurnStep = { queued: QueuedMessage } | { reconciled: AmpStreamMessage[] };

export function createCliTransport(
  command = process.env.AMP_CLI_PATH ?? 'amp',
  commandArgs: string[] = [],
  preserveCancelledProcess = process.env.AMP_ACP_CANCEL_MODE === 'steer',
  {
    idleTimeoutMs = AMP_IDLE_TIMEOUT_MS,
    killGraceMs = AMP_KILL_GRACE_MS,
    reconcileSilenceMs = AMP_RECONCILE_SILENCE_MS,
    reconcileCheckMs = AMP_RECONCILE_CHECK_MS,
    reconcileExportTimeoutMs = AMP_RECONCILE_EXPORT_TIMEOUT_MS,
    wakeLatenessMs = AMP_WAKE_LATENESS_MS,
    exportThread = exportThreadHistory,
  }: CliTransportTuning = {},
): AmpTransport {
  const sessions = new Map<string, CliSession>();

  const terminateSession = (sessionId: string): Promise<void> => {
    const session = sessions.get(sessionId);
    if (!session) return Promise.resolve();
    sessions.delete(sessionId);
    const { child } = session;
    const closed = child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once('close', () => resolve()));
    return Promise.all([closed, killChild(child, killGraceMs)]).then(() => {});
  };

  const closeSession = (sessionId: string): void => {
    void terminateSession(sessionId);
  };

  const startSession = (sessionId: string, options: AmpExecutionOptions): CliSession => {
    const child = spawnAmp(command, [...commandArgs, ...buildAmpCliArgs(options)], options);
    const session: CliSession = {
      child,
      queue: new MessageQueue(),
      stderr: [],
      nextPromptSequence: 0,
      pendingPromptEchoes: [],
      ...(typeof options.continue === 'string' ? { threadId: options.continue } : {}),
      outputLines: 0,
    };
    sessions.set(sessionId, session);
    const failSession = (error: Error): void => {
      session.queue.fail(error);
      if (sessions.get(sessionId) === session) closeSession(sessionId);
    };
    child.stderr.on('data', (chunk: Buffer) => appendStderr(session.stderr, chunk));
    child.stdin.on('error', failSession);
    closeStdioAfterExit(child);

    void (async () => {
      try {
        const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
        for await (const line of lines) {
          if (!line.trim()) continue;
          session.outputLines++;
          try {
            const message = JSON.parse(line) as AmpStreamMessage;
            if (typeof message.session_id === 'string' && message.session_id) session.threadId = message.session_id;
            if (
              message.type === 'result' && message.is_error && typeof message.error === 'string' &&
              session.pendingPromptEchoes.length > 0
            ) {
              session.preEchoError = message.error;
            }
            const pendingIndex = session.pendingPromptEchoes.findIndex(
              (pending) => isPromptEcho(message, pending.prompt),
            );
            // An error before the echo belongs to an earlier prompt, not this one.
            if (pendingIndex !== -1) session.preEchoError = undefined;
            const promptSequence = pendingIndex === -1
              ? undefined
              : session.pendingPromptEchoes.splice(0, pendingIndex + 1).at(-1)?.sequence;
            session.queue.push({ message, promptSequence });
          } catch {
            throw new Error(`Failed to parse JSON response, raw line: ${line}`);
          }
        }
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        failSession(failure);
      }
    })();

    child.once('error', failSession);
    child.once('close', (code, processSignal) => {
      if (sessions.get(sessionId) === session) sessions.delete(sessionId);
      session.queue.fail(processExitError(code, processSignal, session.stderr, session.preEchoError));
    });
    return session;
  };

  const writePrompt = async (
    session: CliSession,
    request: AmpExecutionRequest,
    promptText: string,
    steer: boolean,
  ): Promise<number> => {
    const sequence = ++session.nextPromptSequence;
    session.preEchoError = undefined;
    session.pendingPromptEchoes.push({ prompt: promptText, sequence });
    try {
      await new Promise<void>((resolve, reject) => {
        session.child.stdin.write(
          formatPromptInput(request.prompt, steer, request.content),
          (error) => error ? reject(error) : resolve(),
        );
      });
      return sequence;
    } catch (error) {
      const index = session.pendingPromptEchoes.findIndex((pending) => pending.sequence === sequence);
      if (index !== -1) session.pendingPromptEchoes.splice(index, 1);
      throw error;
    }
  };

  const giveUpOnIdle = async (sessionId: string): Promise<Error> => {
    await terminateSession(sessionId);
    return new Error(
      `Amp CLI sent no output for ${formatDuration(idleTimeoutMs)} while no tool was running; ended the turn and stopped Amp`,
    );
  };

  /**
   * The stream can stay silent after Amp's server finished the turn, e.g. when
   * the CLI lost its connection during laptop sleep. Read the thread instead.
   */
  const reconcile = async (
    session: CliSession,
    request: AmpExecutionRequest,
    promptText: string,
    forwarded: number,
    promptEchoed: boolean,
  ): Promise<AmpStreamMessage[] | null> => {
    const { threadId } = session;
    if (!threadId) {
      await terminateSession(request.sessionId);
      throw new Error('Amp lost its connection before the thread started; send your message again.');
    }
    // Without the echo, a matching prompt in the export may be an earlier turn's.
    if (!promptEchoed) {
      await terminateSession(request.sessionId);
      throw new Error('Amp lost its connection before it received your message; send your message again.');
    }
    const outputLines = session.outputLines;
    let messages: ExportedThreadMessage[];
    const limit = AbortSignal.any([request.signal, AbortSignal.timeout(reconcileExportTimeoutMs)]);
    const exported = exportThread(threadId, request.options.cwd);
    exported.catch(() => {});
    try {
      messages = normalizeExport(await Promise.race([
        exported,
        new Promise<never>((_, reject) => limit.addEventListener('abort', () => reject(limit.reason), { once: true })),
      ])).messages;
    } catch (error) {
      if (request.signal.aborted) throw abortedError();
      console.error('[amp] could not read the thread of a silent turn; still waiting', error);
      return null;
    }
    // Output that arrived meanwhile would shift the position match.
    if (session.outputLines !== outputLines || request.signal.aborted) return null;
    const missed = missedTurnMessages(messages, promptText, forwarded);
    if (!missed) return null;
    await terminateSession(request.sessionId);
    return missed.map((message) => ({ ...message, session_id: threadId }));
  };

  const nextStep = async (
    session: CliSession,
    request: AmpExecutionRequest,
    openToolIds: ReadonlySet<string>,
    promptText: string,
    forwarded: number,
    promptEchoed: boolean,
  ): Promise<TurnStep> => {
    let idleStart = performance.now();
    // Wall clock, so time the machine slept counts as silence.
    let reconcileAt = Date.now() + reconcileSilenceMs;
    for (;;) {
      const idleLeft = openToolIds.size > 0
        ? Number.POSITIVE_INFINITY
        : idleTimeoutMs - (performance.now() - idleStart);
      if (idleLeft <= 0) throw await giveUpOnIdle(request.sessionId);
      const tick = new AbortController();
      const tickMs = Math.min(reconcileCheckMs, idleLeft);
      const tickDueAt = Date.now() + tickMs;
      const timer = setTimeout(() => tick.abort(), tickMs);
      try {
        return { queued: await session.queue.shift(AbortSignal.any([request.signal, tick.signal])) };
      } catch (error) {
        if (!tick.signal.aborted || request.signal.aborted) throw error;
      } finally {
        clearTimeout(timer);
      }
      // After sleep, give Amp a full idle period to reconnect before giving up.
      if (Date.now() - tickDueAt > wakeLatenessMs) idleStart = performance.now();
      if (Date.now() < reconcileAt) continue;
      const reconciled = await reconcile(session, request, promptText, forwarded, promptEchoed);
      if (reconciled) return { reconciled };
      reconcileAt = Date.now() + reconcileSilenceMs;
    }
  };

  const transport: AmpTransport = {
    name: 'cli',
    supportsSteering: preserveCancelledProcess,
    async *execute(request) {
      if (request.options.executor === 'orb') {
        yield* runOneShot(command, commandArgs, request, killGraceMs);
        return;
      }

      request.signal.throwIfAborted();
      const promptText = getPromptText(request.prompt, request.content);

      let session = sessions.get(request.sessionId);
      let inputSteer = request.steer === true;
      if (session?.pendingPromptEchoes.some((pending) => pending.prompt === promptText)) {
        await terminateSession(request.sessionId);
        request.signal.throwIfAborted();
        session = undefined;
        inputSteer = false;
      }
      session ??= startSession(request.sessionId, request.options);

      const promptSequence = await writePrompt(session, request, promptText, inputSteer);

      try {
        let promptEchoed = false;
        let lastEchoedSequence = 0;
        // Top-level messages after the latest echo, matched by position on reconcile.
        let forwarded = 0;
        const openToolIds = new Set<string>();
        for (;;) {
          const step = await nextStep(session, request, openToolIds, promptText, forwarded, promptEchoed);
          if ('reconciled' in step) {
            yield* step.reconciled;
            return;
          }
          const { queued } = step;
          const { message } = queued;
          trackOpenTools(openToolIds, message);
          if (queued.promptSequence !== undefined && queued.promptSequence >= promptSequence) {
            promptEchoed = true;
            lastEchoedSequence = queued.promptSequence;
            forwarded = 0;
          } else if (!promptEchoed) {
            if (message.type === 'system') yield message;
            continue;
          }
          const isCurrentPrompt = lastEchoedSequence === session.nextPromptSequence;
          const choiceTurn = isCurrentPrompt ? asUserChoiceTurn(message) : null;
          if (choiceTurn) {
            // The CLI stays blocked on the tool, so stop it; the next prompt
            // continues the thread with the user's answer.
            yield choiceTurn;
            await terminateSession(request.sessionId);
            return;
          }
          if (
            queued.promptSequence === undefined && message.parent_tool_use_id == null &&
            (message.type === 'assistant' || message.type === 'user')
          ) forwarded++;
          yield message;
          if (isCurrentPrompt && isPromptComplete(message)) return;
        }
      } catch (error) {
        if (request.signal.aborted) {
          if (!preserveCancelledProcess) await terminateSession(request.sessionId);
          throw abortedError();
        }
        throw error;
      }
    },
    closeSession,
    async closeAll() {
      await Promise.all([...sessions.keys()].map(terminateSession));
    },
  };

  return transport;
}

export function createAmpTransport(name = process.env.AMP_ACP_TRANSPORT ?? 'cli'): AmpTransport {
  switch (name) {
    case 'sdk':
      return sdkTransport;
    case 'cli':
      return createCliTransport();
    default:
      throw new Error(`Unsupported AMP_ACP_TRANSPORT: ${name}`);
  }
}
