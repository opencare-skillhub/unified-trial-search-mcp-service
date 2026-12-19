/**
 * Spawns and talks to an upstream MCP server over stdio (SPEC 3.4).
 *
 * Uses the official MCP SDK client so we inherit its framing, capabilities
 * handshake and error surface instead of hand-rolling JSON-RPC.
 *
 * Supports both one-shot calls (`callUpstreamMcp`) and isolated persistent
 * stdio workers (`callPersistentUpstreamMcp`) with idle auto-exit, timeout
 * recycle, and single-retry recovery.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AdapterError, type Logger } from '../core/types.js';
import { unwrapToolContent, type McpToolResult } from './mcp-client.js';

export interface McpCallOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  toolName: string;
  toolArgs: Record<string, unknown>;
  timeoutMs: number;
  signal: AbortSignal;
  logger: Logger;
  sourceId: string;
  idleTimeoutMs?: number;
}

export interface McpCallOutcome extends McpToolResult {
  elapsedMs: number;
  reused?: boolean;
}

function buildChildEnv(extra?: Record<string, string>): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') childEnv[key] = value;
  }
  Object.assign(childEnv, extra ?? {});
  return childEnv;
}

function classifyTransportError(error: unknown, toolName: string, stderrTail = ''): AdapterError {
  const combined = `${(error as Error)?.message ?? String(error)}\n${stderrTail}`;
  if (/NODE_MODULE_VERSION|ERR_DLOPEN_FAILED|was compiled against a different Node\.js version/i.test(combined)) {
    return new AdapterError(
      'NEEDS_SETUP',
      'UPSTREAM_NATIVE_ABI_MISMATCH',
      `上游原生模块 ABI 与当前 Node.js（${process.version}）不兼容：${stderrTail.trim() || (error as Error)?.message || String(error)}`,
      { fixHint: '请切换到匹配上游编译版本的 Node.js（如 Node 22），或在上游目录重新运行 npm rebuild。' },
    );
  }
  if (error instanceof AdapterError) return error;
  const message = (error as Error)?.message ?? String(error);
  return new AdapterError(
    'FAILED',
    'UPSTREAM_MCP_FAILED',
    `无法调用上游 MCP 工具 ${toolName}：${message}`,
    { fixHint: '确认该上游服务已安装并可通过 doctor 检查。' },
  );
}

function attachStderrRing(transport: StdioClientTransport): () => string {
  const chunks: string[] = [];
  let total = 0;
  const stream = transport.stderr;
  if (stream && typeof stream.on === 'function') {
    stream.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      chunks.push(text);
      total += text.length;
      while (total > 4096 && chunks.length > 1) {
        total -= chunks.shift()!.length;
      }
    });
  }
  return () => chunks.join('');
}

async function invokeWithTimeout(
  client: Client,
  toolName: string,
  toolArgs: Record<string, unknown>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new AdapterError('TIMEOUT', 'UPSTREAM_TOOL_TIMEOUT', `上游工具 ${toolName} 在 ${timeoutMs}ms 内未返回。`, {
          fixHint: '稍后重试，或运行 doctor 检查该上游服务的运行时。',
        }),
      );
    }, timeoutMs);
    onAbort = () => {
      reject(new AdapterError('TIMEOUT', 'SOURCE_TIMEOUT', `上游工具 ${toolName} 请求已中止。`));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    return await Promise.race([client.callTool({ name: toolName, arguments: toolArgs }), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Runs exactly one tool call against a freshly spawned upstream server and then
 * closes it.
 */
export async function callUpstreamMcp(options: McpCallOptions): Promise<McpCallOutcome> {
  const started = Date.now();
  const transport = new StdioClientTransport({
    command: options.command,
    args: options.args ?? [],
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: buildChildEnv(options.env),
    stderr: 'pipe',
  });

  const client = new Client({ name: 'unified-trial-mcp', version: '0.5.0' }, { capabilities: {} });
  const readStderr = attachStderrRing(transport);

  const close = async (): Promise<void> => {
    try {
      await client.close();
    } catch {
      // A dead child is not an error worth surfacing.
    }
  };

  const onAbort = (): void => {
    void close();
  };
  options.signal.addEventListener('abort', onAbort, { once: true });

  try {
    await client.connect(transport);
    const raw = await invokeWithTimeout(client, options.toolName, options.toolArgs, options.timeoutMs, options.signal);
    const unwrapped = unwrapToolContent(raw, options.toolName);
    return { ...unwrapped, elapsedMs: Date.now() - started, reused: false };
  } catch (error) {
    const classified = classifyTransportError(error, options.toolName, readStderr());
    options.logger.debug('upstream_mcp_failed', {
      sourceId: options.sourceId,
      tool: options.toolName,
      message: classified.message,
    });
    throw classified;
  } finally {
    options.signal.removeEventListener('abort', onAbort);
    await close();
  }
}

interface PersistentEntry {
  key: string;
  client?: Client;
  readStderr?: () => string;
  chain: Promise<unknown>;
  idleTimer?: NodeJS.Timeout;
  idleTimeoutMs: number;
}

const DEFAULT_PERSISTENT_IDLE_MS = 60_000;
const persistentPool = new Map<string, PersistentEntry>();

async function closeEntry(entry: PersistentEntry): Promise<void> {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  const client = entry.client;
  entry.client = undefined;
  if (client) {
    try {
      await client.close();
    } catch {
      // Ignore already-closed child errors.
    }
  }
}

function scheduleIdleClose(entry: PersistentEntry): void {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  const timer = setTimeout(() => {
    if (persistentPool.get(entry.key) === entry) persistentPool.delete(entry.key);
    void closeEntry(entry);
  }, entry.idleTimeoutMs);
  timer.unref();
  entry.idleTimer = timer;
}

/**
 * Reuses an isolated upstream stdio MCP process across calls, cutting warm
 * query latency (e.g. Veeva CTV SQLite index) from ~2.7s down to ~3ms.
 *
 * Isolation guarantees:
 *  - Keyed by `(command, args, cwd, env)` so distinct indexes never share state.
 *  - Serialized per worker; idle timer is `unref()`'d so processes exit cleanly.
 *  - On timeout or broken transport, recycles the process and retries once on
 *    transport error before surfacing failure.
 */
export async function callPersistentUpstreamMcp(options: McpCallOptions): Promise<McpCallOutcome> {
  const key = JSON.stringify([options.command, options.args ?? [], options.cwd ?? '', options.env ?? {}]);
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_PERSISTENT_IDLE_MS;
  let entry = persistentPool.get(key);
  if (!entry) {
    entry = { key, chain: Promise.resolve(), idleTimeoutMs };
    persistentPool.set(key, entry);
  }
  entry.idleTimeoutMs = idleTimeoutMs;

  const runOnEntry = async (): Promise<McpCallOutcome> => {
    const started = Date.now();
    if (entry!.idleTimer) {
      clearTimeout(entry!.idleTimer);
      entry!.idleTimer = undefined;
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let reused = Boolean(entry!.client);
      if (!entry!.client) {
        const transport = new StdioClientTransport({
          command: options.command,
          args: options.args ?? [],
          ...(options.cwd ? { cwd: options.cwd } : {}),
          env: buildChildEnv(options.env),
          stderr: 'pipe',
        });
        const client = new Client({ name: 'unified-trial-mcp', version: '0.5.0' }, { capabilities: {} });
        const readStderr = attachStderrRing(transport);
        try {
          await client.connect(transport);
          entry!.client = client;
          entry!.readStderr = readStderr;
          reused = false;
        } catch (error) {
          try {
            await client.close();
          } catch {
            // ignore
          }
          throw classifyTransportError(error, options.toolName, readStderr());
        }
      }

      try {
        const raw = await invokeWithTimeout(
          entry!.client,
          options.toolName,
          options.toolArgs,
          options.timeoutMs,
          options.signal,
        );
        const unwrapped = unwrapToolContent(raw, options.toolName);
        scheduleIdleClose(entry!);
        return { ...unwrapped, elapsedMs: Date.now() - started, reused };
      } catch (error) {
        const stderrTail = entry!.readStderr?.() ?? '';
        await closeEntry(entry!);
        const classified = classifyTransportError(error, options.toolName, stderrTail);
        // Retry once only when a reused transport broke mid-call (never on timeout/abort or ABI error).
        const retryable =
          attempt === 0 &&
          reused &&
          !options.signal.aborted &&
          classified.state !== 'TIMEOUT' &&
          classified.reasonCode !== 'UPSTREAM_NATIVE_ABI_MISMATCH';
        if (retryable) continue;
        options.logger.debug('persistent_mcp_failed', {
          sourceId: options.sourceId,
          tool: options.toolName,
          message: classified.message,
        });
        throw classified;
      }
    }
    throw new AdapterError('FAILED', 'UPSTREAM_MCP_FAILED', `上游工具 ${options.toolName} 调用失败。`);
  };

  const task = entry.chain.then(runOnEntry, runOnEntry);
  entry.chain = task.catch(() => undefined);
  return task;
}

/** Closes every pooled persistent upstream child (for graceful shutdown / tests). */
export async function closeAllPersistentMcpClients(): Promise<void> {
  const entries = Array.from(persistentPool.values());
  persistentPool.clear();
  await Promise.all(entries.map((entry) => closeEntry(entry)));
}
