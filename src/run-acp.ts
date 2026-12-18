import { ndJsonStream } from '@agentclientprotocol/sdk/unstable';
import { createAgentApp } from './agent-app.js';
import { AMP_SHUTDOWN_TIMEOUT_MS } from './config.js';
import { nodeToWebWritable, nodeToWebReadable } from './utils.js';

/**
 * Stop the Amp CLIs when the client goes away or a signal arrives. On a signal,
 * wait for them, SIGKILL fallback included, before exiting; exiting at once
 * would cancel that fallback and orphan an Amp that ignores SIGTERM.
 */
export function closeOnShutdown(close: () => Promise<void> | undefined, connectionClosed: Promise<unknown>): void {
  void connectionClosed.finally(close);
  process.once('exit', () => void close());
  const shutdown = (code: number) => {
    setTimeout(() => process.exit(code), AMP_SHUTDOWN_TIMEOUT_MS).unref();
    void Promise.resolve(close()).finally(() => process.exit(code));
  };
  process.once('SIGINT', () => shutdown(130));
  process.once('SIGTERM', () => shutdown(143));
}

export function runAcp(): void {
  const input = nodeToWebWritable(process.stdout);
  const output = nodeToWebReadable(process.stdin);
  const stream = ndJsonStream(
    input as unknown as WritableStream<Uint8Array>,
    output as unknown as ReadableStream<Uint8Array>,
  );
  const { app, getAgent } = createAgentApp();
  const connection = app.connect(stream);
  closeOnShutdown(() => getAgent()?.close(), connection.closed);
}
