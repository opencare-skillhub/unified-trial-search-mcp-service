/** Isolated runtime for the Veeva CTV MCP process.
 *
 * Query and detail calls share a keyed persistent worker. Maintenance calls stay
 * one-shot so an index import cannot interfere with foreground search latency.
 */
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { AdapterError, type AdapterContext, type Logger } from '../core/types.js';
import { callPersistentUpstreamMcp, type McpCallOptions, type McpCallOutcome, callUpstreamMcp } from '../core/mcp-transport.js';

export class CtvRuntime {
  async checkNativeSqliteAbi(root: string): Promise<AdapterError | undefined> {
    const pkgEntry = path.join(root, 'node_modules', 'better-sqlite3', 'lib', 'index.js');
    try { await fs.access(pkgEntry); } catch { return undefined; }
    try {
      const req = createRequire(import.meta.url);
      const Database = req(pkgEntry) as new (file: string) => { close(): void };
      const mem = new Database(':memory:'); mem.close(); return undefined;
    } catch (error) {
      const msg = (error as Error)?.message ?? String(error);
      if (/NODE_MODULE_VERSION|ERR_DLOPEN_FAILED|different Node\.js version/i.test(msg)) {
        return new AdapterError('NEEDS_SETUP', 'UPSTREAM_NATIVE_ABI_MISMATCH',
          `CTV 上游原生模块 better-sqlite3 ABI 与当前 Node.js（${process.version}）不兼容：${msg}`,
          { fixHint: `请切换到编译 CTV 时使用的 Node.js 版本，或在 ${root} 运行 npm rebuild better-sqlite3。` });
      }
      return undefined;
    }
  }

  async invoke(options: McpCallOptions, root?: string): Promise<McpCallOutcome> {
    try {
      if (process.env['UNIFIED_TRIAL_CTV_PERSISTENT'] === '0') return await callUpstreamMcp(options);
      return await callPersistentUpstreamMcp(options);
    } catch (error) {
      if (root && error instanceof AdapterError && error.reasonCode === 'UPSTREAM_UNKNOWN_ERROR') {
        const abiErr = await this.checkNativeSqliteAbi(root);
        if (abiErr) throw abiErr;
      }
      throw error;
    }
  }
}
