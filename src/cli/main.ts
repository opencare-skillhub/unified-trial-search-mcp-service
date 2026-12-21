#!/usr/bin/env node
/**
 * Single-entry CLI (SPEC 4.1 / ADR-006).
 *
 *   unified-trial-mcp serve        start the MCP stdio server (the only entry a
 *                                  MCP client registers)
 *   unified-trial-mcp doctor       report readiness per source; exit 0/1/2
 *   unified-trial-mcp bootstrap    prepare missing pieces; dry run by default,
 *                                  `--apply` performs the work
 *   unified-trial-mcp configure    persist absolute paths for offline assets
 *
 * Safety invariants that this file must never violate:
 *  - bootstrap never obtains a Cookie, never writes one, never launches an
 *    interactive browser, and never bypasses Cookie/robots/WAF/CAPTCHA.
 *  - doctor only reports whether a Cookie is configured (present/absent), never
 *    its value.
 *  - no secret is ever printed, logged or persisted.
 */

import path from 'node:path';
import crypto from 'node:crypto';
import { promises as fs, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { CONFIG_FILE_NAME, defaultConfigDir, loadConfig, mergeAndWriteConfig, type LoadedConfig, type PathConfig } from '../core/config.js';
import {
  CorpusError,
  DEFAULT_CORPUS_ID,
  fetchCorpus,
  readManifest,
  resolveEntry,
} from './corpus.js';
import { formatCutoff } from '../core/cutoff.js';
import { createAdapters } from '../adapters/index.js';
import { Orchestrator } from '../core/orchestrator.js';
import { createLogger } from '../core/logger.js';
import { SOURCE_IDS } from '../core/registry.js';
import type { ResolvedPaths, SourceConclusion, SourceId } from '../core/types.js';
import { serveStdio } from '../tools/server.js';
import { serveHttpApi } from '../api/server.js';
import { initTrialDatabase, SqliteTrialRepository } from '../storage/sqlite.js';
import { searchTrials, type ToolDeps } from '../tools/handlers.js';
import { runBootstrap, type BootstrapOutcome } from './bootstrap.js';
import {
  acquireCookieFromEntryPage,
  extractCookieFromCurl,
  maskCookie,
  writeCookieEnvFile,
} from './cookie.js';

/** Parses `name=value; ...` into a plain object; used only for field counts. */
function parseCookieStringLocal(cookie: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of cookie.split(';')) {
    const trimmed = part.trim();
    const index = trimmed.indexOf('=');
    if (index > 0) out[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
  }
  return out;
}

interface ParsedArgs {
  command: string;
  flags: Map<string, string | boolean>;
  rest: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command = 'help', ...tail] = argv;
  const flags = new Map<string, string | boolean>();
  const rest: string[] = [];
  for (let i = 0; i < tail.length; i += 1) {
    const token = tail[i]!;
    if (!token.startsWith('--')) {
      rest.push(token);
      continue;
    }
    const body = token.slice(2);
    const eq = body.indexOf('=');
    if (eq >= 0) {
      flags.set(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }
    const next = tail[i + 1];
    if (next && !next.startsWith('--')) {
      flags.set(body, next);
      i += 1;
    } else {
      flags.set(body, true);
    }
  }
  return { command, flags, rest };
}

function flagString(flags: Map<string, string | boolean>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function flagBool(flags: Map<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true || flags.get(name) === 'true';
}

/** Splits `--sources a,b` into registry ids, rejecting unknown ones. */
function parseSources(raw: string | undefined): SourceId[] | undefined {
  if (!raw) return undefined;
  const ids = raw
    .split(/[,\s]+/)
    .map((value) => value.trim())
    .filter(Boolean);
  const unknown = ids.filter((id) => !(SOURCE_IDS as readonly string[]).includes(id));
  if (unknown.length) {
    throw new Error(`未注册的来源：${unknown.join(', ')}；可用来源：${SOURCE_IDS.join(', ')}`);
  }
  return ids as SourceId[];
}

function buildConfigOverrides(flags: Map<string, string | boolean>): PathConfig {
  const overrides: PathConfig = {};
  const map: Array<[string, keyof PathConfig]> = [
    ['ictrp-bundle', 'ictrpBundle'],
    ['ctv-database', 'ctvDatabase'],
    ['ctv-mcp-server', 'ctvMcpServer'],
    ['ctv-csv-export', 'ctvCsvExport'],
    ['chictr-corpus', 'chictrCorpus'],
    ['chictr-mcp-server', 'chictrMcpServer'],
    ['xyb-archive', 'xybArchive'],
    ['chinadrugtrials-archive', 'chinadrugtrialsArchive'],
    ['research-snapshots', 'researchSnapshotsDir'],
    ['centerwatch-cli-dir', 'centerwatchCliDir'],
    ['config-dir', 'configDir'],
    ['work-dir', 'workDir'],
    ['trial-database', 'trialDatabase'],
  ];
  for (const [flag, key] of map) {
    const value = flagString(flags, flag);
    if (value) (overrides as Record<string, unknown>)[key] = value;
  }
  const roots = flagString(flags, 'evidence-roots');
  if (roots) overrides.evidenceRoots = roots.split(',').map((value) => value.trim()).filter(Boolean);
  return overrides;
}

function buildRuntime(loaded: LoadedConfig) {
  const bundle = createAdapters({ paths: loaded.paths, secrets: loaded.secrets });
  // Wire the literal secrets into the logger. Without this the scrubber only
  // knows key names, so a cookie interpolated into an upstream error string
  // would be written to stderr as-is.
  const logger = createLogger({ level: 'info', secretValues: loaded.secretValues });
  const orchestrator = new Orchestrator({
    adapters: bundle.adapters,
    paths: loaded.paths,
    secrets: loaded.secrets,
    logger,
  });
  const repository = new SqliteTrialRepository(loaded.paths.trialDatabase!);
  const deps: ToolDeps = { bundle, orchestrator, paths: loaded.paths, secrets: loaded.secrets, repository };
  return { bundle, orchestrator, deps, logger };
}

const STATE_MARK: Record<string, string> = {
  SUCCESS: 'OK  ',
  NO_RESULTS: 'OK  ',
  NEEDS_SETUP: 'SET ',
  NOT_ENABLED: 'OFF ',
  NOT_QUERIED: '--  ',
  TIMEOUT: 'TIME',
  CHALLENGE_REQUIRED: 'CHAL',
  RATE_LIMITED: 'RATE',
  DENIED: 'DENY',
  FAILED: 'FAIL',
};

function renderStatuses(statuses: SourceConclusion[], json: boolean, extra?: Record<string, unknown>): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ statuses, ...(extra ?? {}) }, null, 2)}\n`);
    return;
  }
  const lines: string[] = [];
  for (const status of statuses) {
    lines.push(`${STATE_MARK[status.state] ?? '?   '} ${status.sourceId.padEnd(30)} ${status.explanation}`);
    if (status.fixHint) lines.push(`      ↳ ${status.fixHint}`);
    for (const warning of status.completeness.warnings) lines.push(`      ! ${warning}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

export function doctorExitCode(statuses: SourceConclusion[]): number {
  // 0 = every source ready; 2 = at least one source unusable; 1 = degraded but
  // every registered source is at least queryable.
  const hard = statuses.filter((status) => ['FAILED', 'NEEDS_SETUP', 'NOT_ENABLED', 'DENIED', 'CHALLENGE_REQUIRED'].includes(status.state));
  if (hard.length === 0) return 0;
  const ready = statuses.filter((status) => status.state === 'SUCCESS').length;
  return ready > 0 && hard.length < statuses.length ? 1 : 2;
}

/**
 * Guidance printed when ChinaDrugTrials cannot talk to the site. New
 * environments must not be left guessing: this always names a concrete next
 * command — the automatic one first, the manual fallback second.
 */
function cookieGuidance(status: SourceConclusion, configDir: string): string[] {
  const needsCookie =
    status.sourceId === 'chinadrugtrials' &&
    (status.state === 'NEEDS_SETUP' || status.state === 'DENIED' || status.state === 'CHALLENGE_REQUIRED' || status.state === 'FAILED');
  if (!needsCookie) return [];
  const missing = /COOKIE_MISSING|COOKIE_UNREADABLE/.test(status.reasonCode);
  const lines: string[] = [];
  lines.push(
    missing
      ? 'ChinaDrugTrials 尚未配置会话 Cookie。两种取得方式（任选其一）：'
      : 'ChinaDrugTrials 的会话 Cookie 可能已失效。两种刷新方式（任选其一）：',
  );
  lines.push('  方式一（自动，一次公开入口页访问，不绕过任何验证）：');
  lines.push(`    unified-trial-mcp configure --cookie-from-entry-page --config-dir ${configDir}`);
  lines.push('  方式二（人工，站点需要登录态或方式一失败时使用）：');
  lines.push('    在已能正常访问站点的浏览器中，对该站内请求「复制为 cURL」，然后：');
  lines.push(`    unified-trial-mcp configure --cookie-from-curl '<粘贴完整 cURL 命令>' --config-dir ${configDir}`);
  lines.push('  两种方式都会写入 <配置目录>/cookie.env（权限 0600）；启用方式：set -a; . <配置目录>/cookie.env; set +a');
  return lines;
}

async function commandDoctor(flags: Map<string, string | boolean>): Promise<number> {
  const json = flagBool(flags, 'json');
  const sources = parseSources(flagString(flags, 'sources'));
  const overrides = buildConfigOverrides(flags);
  const loaded = await loadConfig(overrides);
  const { orchestrator } = buildRuntime(loaded);
  const statuses = await orchestrator.status(sources, true);
  const code = doctorExitCode(statuses);

  if (!json) {
    process.stdout.write(`配置目录：${loaded.paths.configDir}\n`);
    if (loaded.configPath) process.stdout.write(`配置文件：${loaded.configPath}\n`);
    else process.stdout.write(`配置文件：未找到（使用默认路径）\n`);
  }
  renderStatuses(statuses, json, {
    exitCode: code,
    configDir: loaded.paths.configDir,
    ...(loaded.configPath ? { configPath: loaded.configPath } : {}),
    warnings: loaded.warnings,
  });
  if (!json) {
    const guidance = statuses.flatMap((status) => cookieGuidance(status, loaded.paths.configDir));
    if (guidance.length) process.stdout.write(`\n${guidance.join('\n')}\n`);
    process.stdout.write(
      `\n退出码 ${code}（0=全部就绪，1=部分未就绪，2=无可用来源）\n` +
        '提示：doctor 只报告 Cookie 是否已配置，从不读取或输出其值。\n',
    );
  }
  return code;
}

async function commandBootstrap(flags: Map<string, string | boolean>): Promise<number> {
  const json = flagBool(flags, 'json');
  const apply = flagBool(flags, 'apply');
  const sources = parseSources(flagString(flags, 'sources'));
  const overrides = buildConfigOverrides(flags);
  const loaded = await loadConfig(overrides);
  const { orchestrator } = buildRuntime(loaded);

  const before = await orchestrator.status(sources, false);
  const outcome: BootstrapOutcome = await runBootstrap({
    paths: loaded.paths,
    sourceIds: sources,
    apply,
    withCtvIndex: flagBool(flags, 'with-ctv-index'),
    maxPages: Number(flagString(flags, 'max-pages') ?? 1) || 1,
    keyword: flagString(flags, 'keyword'),
    dryRun: !apply,
  });
  const after = await orchestrator.status(sources, false);
  const code = doctorExitCode(after);

  if (json) {
    process.stdout.write(
      `${JSON.stringify({ applied: apply, before, steps: outcome.steps, after, exitCode: code }, null, 2)}\n`,
    );
    return code;
  }

  process.stdout.write(apply ? '初始化模式：--apply（将执行以下步骤）\n' : '演练模式（dry run）：不会做任何改动，加 --apply 才会执行。\n\n');
  for (const step of outcome.steps) {
    process.stdout.write(`[${step.status}] ${step.sourceId}: ${step.action}\n`);
    if (step.detail) process.stdout.write(`      ${step.detail}\n`);
    if (step.command) process.stdout.write(`      $ ${step.command}\n`);
  }
  process.stdout.write('\n初始化后状态：\n');
  renderStatuses(after, false);
  process.stdout.write(
    `\n退出码 ${code}\n` +
      '本服务不会自动获取 Cookie、不会写入 Cookie、不会启动交互式浏览器，也不会绕过 robots/WAF/验证码。\n',
  );
  return code;
}

/**
 * `fetch-corpus` (SPEC 4.1 / ADR-008): retrieve a publicly released offline
 * corpus.
 *
 * This is the one place the service is allowed to download data on the user's
 * behalf, and only because the asset is public, anonymous and checksum-verified.
 * It never fetches anything behind a credential or a challenge - that is still
 * ADR-006's line, and it has not moved.
 */
async function commandFetchCorpus(flags: Map<string, string | boolean>): Promise<number> {
  const json = flagBool(flags, 'json');
  const apply = flagBool(flags, 'apply');
  const corpusId = flagString(flags, 'corpus');
  const urlOverride = flagString(flags, 'url');
  const destDir = flagString(flags, 'dest');

  try {
    if (flagBool(flags, 'print-url')) {
      const manifest = await readManifest();
      const entry = resolveEntry(manifest, corpusId ?? DEFAULT_CORPUS_ID);
      process.stdout.write(`${urlOverride ?? entry.url}\n`);
      return 0;
    }

    const result = await fetchCorpus({ corpusId, urlOverride, destDir, apply });

    if (json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }

    for (const step of result.steps) process.stdout.write(`${step}\n`);
    if (!result.applied) {
      process.stdout.write(
        `\n这是 dry run，未下载任何内容。确认无误后执行：\n  unified-trial-mcp fetch-corpus --corpus ${result.corpusId} --apply\n`,
      );
      return 0;
    }
    // Each corpus is mounted by a different configure flag; printing the ChiCTR
    // flag for the XYB archive would send users down a path that fails.
    const MOUNT_BY_CORPUS: Record<string, string> = {
      chictr_pancreatic: `unified-trial-mcp configure --chictr-corpus ${result.dbPath}`,
      xyb_cde_pancreatic: `unified-trial-mcp configure --xyb-archive ${result.corpusDir}`,
      ctv_index: `unified-trial-mcp configure --ctv-database ${result.corpusDir}/ctv.db`,
    };
    const mount =
      MOUNT_BY_CORPUS[result.corpusId] ??
      `unified-trial-mcp configure --chictr-corpus ${result.dbPath}`;
    // The CTV source needs a second half that no download can supply: the
    // upstream ctv-mcp-server checkout it queries. Saying only "mount the
    // database" would leave the source at CTV_MCP_NOT_CONFIGURED.
    const ctvExtra =
      result.corpusId === 'ctv_index'
        ? '\n注意：该来源还需要上游 ctv-mcp-server 目录（本服务不代下载、不代构建）：\n' +
          '  unified-trial-mcp configure --ctv-mcp-server <ctv-mcp-server 目录>\n' +
          '  并在该目录执行 npm install && npm run build\n'
        : '';
    process.stdout.write(
      `\n语料已就绪：${result.corpusDir}\n` +
        `下一步把它挂载为只读来源：\n  ${mount}\n${ctvExtra}`,
    );
    return 0;
  } catch (error) {
    if (error instanceof CorpusError) {
      process.stderr.write(`错误：${error.message}\n`);
      if (error.fixHint) process.stderr.write(`提示：${error.fixHint}\n`);
      if (json) {
        process.stderr.write(
          `${JSON.stringify({ reasonCode: error.reasonCode, message: error.message }, null, 2)}\n`,
        );
      }
      return 1;
    }
    throw error;
  }
}

async function commandConfigure(flags: Map<string, string | boolean>): Promise<number> {
  const overrides = buildConfigOverrides(flags);
  const json = flagBool(flags, 'json');
  const configDir = path.resolve(
    flagString(flags, 'config-dir') ?? process.env.UNIFIED_TRIAL_CONFIG_DIR ?? defaultConfigDir(),
  );
  const configPath = path.join(configDir, CONFIG_FILE_NAME);

  // Cookie acquisition is a separate, explicit, one-shot action. It is the ONLY
  // place in this service allowed to obtain a Cookie, and it does so by one
  // ordinary GET of the site's public landing page — never by defeating a
  // challenge. `doctor`/`bootstrap` never call it.
  const fromEntryPage = flagBool(flags, 'cookie-from-entry-page');
  const fromCurl = flagString(flags, 'cookie-from-curl');
  const cookieKeyword = flagString(flags, 'cookie-check-keyword');
  let cookieReport: Record<string, unknown> | undefined;

  if (fromEntryPage || fromCurl) {
    let acquired: { cookie?: string; message?: string; reasonCode?: string; fixHint?: string; ok: boolean };
    if (fromCurl !== undefined || flags.has('cookie-from-curl')) {
      // Accept either an inline cURL string or a file containing one.
      let text = fromCurl ?? '';
      if (!text && flags.has('cookie-from-curl')) {
        const file = flagString(flags, 'cookie-from-curl-file');
        if (file) text = await fs.readFile(file, 'utf8');
      }
      const cookie = extractCookieFromCurl(text);
      acquired = cookie
        ? { ok: true, cookie, message: `已从 cURL 命令中提取 ${Object.keys(parseCookieStringLocal(cookie)).length} 个 Cookie 字段。` }
        : {
            ok: false,
            reasonCode: 'CURL_COOKIE_NOT_FOUND',
            message: '未能从提供的内容中解析出 Cookie。',
            fixHint: '请粘贴完整的「复制为 cURL」命令（含 -b 或 --cookie 参数），或包含 Cookie 请求头的 -H 参数。',
          };
    } else {
      acquired = await acquireCookieFromEntryPage({
        ...(cookieKeyword ? { keyword: cookieKeyword } : {}),
      });
    }

    if (!acquired.ok || !acquired.cookie) {
      cookieReport = {
        ok: false,
        reasonCode: acquired.reasonCode,
        message: acquired.message,
        fixHint: acquired.fixHint,
      };
      if (json) {
        process.stdout.write(`${JSON.stringify({ configPath, cookie: cookieReport }, null, 2)}\n`);
      } else {
        process.stderr.write(`Cookie 获取失败：${acquired.message}\n`);
        if (acquired.fixHint) process.stderr.write(`  ↳ ${acquired.fixHint}\n`);
      }
      // A failed acquisition is not a config write: report it and stop.
      return 1;
    }

    const envPath = await writeCookieEnvFile(configDir, acquired.cookie);
    cookieReport = {
      ok: true,
      envPath,
      fields: Object.keys(parseCookieStringLocal(acquired.cookie)).length,
      masked: maskCookie(acquired.cookie),
      message: acquired.message,
    };
    if (!json) {
      process.stdout.write(`${acquired.message}\n`);
      process.stdout.write(`已写入环境文件：${envPath}（权限 0600，含凭证，请勿提交版本库）\n`);
      process.stdout.write(`  ${maskCookie(acquired.cookie)}\n`);
      process.stdout.write(`启用方式：set -a; . ${envPath}; set +a\n\n`);
    }
  }

  // The merge used to live here; it now lives in core/config.ts so that
  // bootstrap mounts paths through exactly the same code path.
  const written = await mergeAndWriteConfig(configDir, overrides as PathConfig);
  const writtenPaths = Object.fromEntries(
    Object.entries(overrides).filter(([key, value]) => key !== 'configDir' && value !== undefined),
  );

  if (flagBool(flags, 'json')) {
    process.stdout.write(`${JSON.stringify({ configPath: written, paths: writtenPaths }, null, 2)}\n`);
  } else {
    process.stdout.write(`已写入配置：${written}\n`);
    for (const [key, value] of Object.entries(writtenPaths)) process.stdout.write(`  ${key} = ${String(value)}\n`);
    process.stdout.write('\n配置文件本身不含任何密钥；Cookie 存放在同目录的 cookie.env（0600），可用 --cookie-from-entry-page 获取。\n');
  }
  return 0;
}

async function commandSync(flags: Map<string, string | boolean>, action: string): Promise<number> {
  const loaded = await loadConfig(buildConfigOverrides(flags));
  const runtime = buildRuntime(loaded);
  if (action === 'status') { process.stdout.write(`${JSON.stringify(runtime.deps.repository?.syncRuns(50) ?? [], null, 2)}\n`); return 0; }
  const keyword = flagString(flags, 'keyword') ?? flagString(flags, 'condition');
  if (!keyword) { process.stderr.write('sync run 需要 --keyword 或 --condition\n'); return 2; }
  const outcome = await searchTrials({ keyword, ...(flagString(flags, 'sources') ? { sourceIds: flagString(flags, 'sources')!.split(',') } : {}), limit: Number(flagString(flags, 'limit') ?? 20) }, runtime.deps);
  process.stdout.write(`${JSON.stringify(outcome.payload, null, 2)}\n`);
  return outcome.error ? 1 : 0;
}

async function commandDbInit(flags: Map<string, string | boolean>): Promise<number> {
  const loaded = await loadConfig(buildConfigOverrides(flags));
  await initTrialDatabase(loaded.paths.trialDatabase!);
  process.stdout.write(`SQLite 数据库已初始化：${loaded.paths.trialDatabase}\n`);
  return 0;
}

async function commandApiKeyManage(action: string, flags: Map<string, string | boolean>): Promise<number> {
  const loaded = await loadConfig(buildConfigOverrides(flags));
  const file = path.join(loaded.paths.workDir, 'api-keys.json');
  let keys: Array<Record<string, unknown>> = [];
  try { keys = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>; } catch {}
  if (action === 'list') { process.stdout.write(`${JSON.stringify(keys.map(({ hash, ...key }) => key), null, 2)}\n`); return 0; }
  const id = flagString(flags, 'id'); if (!id) { process.stderr.write('缺少 --id\n'); return 2; }
  const key = keys.find(item => item.id === id); if (!key) { process.stderr.write('未找到 API Key\n'); return 2; }
  key.revoked = true; await fs.writeFile(file, JSON.stringify(keys, null, 2), { mode: 0o600 }); process.stdout.write(`已撤销 API Key：${id}\n`); return 0;
}

async function commandApiKeyCreate(flags: Map<string, string | boolean>): Promise<number> {
  const loaded = await loadConfig(buildConfigOverrides(flags));
  const file = path.join(loaded.paths.workDir, 'api-keys.json');
  await fs.mkdir(loaded.paths.workDir, { recursive: true, mode: 0o700 });
  let keys: Array<Record<string, unknown>> = [];
  try { keys = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>; } catch {}
  const token = `ut_${crypto.randomBytes(24).toString('base64url')}`;
  keys.push({ id: crypto.randomUUID(), name: flagString(flags, 'name') ?? 'default', hash: crypto.createHash('sha256').update(token).digest('hex'), createdAt: new Date().toISOString(), revoked: false });
  await fs.writeFile(file, JSON.stringify(keys, null, 2), { mode: 0o600 });
  process.stdout.write(`API Key（只显示一次）：${token}\n`);
  return 0;
}

async function commandApiServe(flags: Map<string, string | boolean>): Promise<number> {
  const loaded = await loadConfig(buildConfigOverrides(flags));
  await initTrialDatabase(loaded.paths.trialDatabase!);
  const port = Number(flagString(flags, 'port') ?? process.env.UNIFIED_TRIAL_API_PORT ?? 8787);
  await serveHttpApi({ database: loaded.paths.trialDatabase!, port, apiKeyFile: path.join(loaded.paths.workDir, 'api-keys.json'), adminPassword: process.env.UNIFIED_TRIAL_ADMIN_PASSWORD });
  return 0;
}

async function commandServe(flags: Map<string, string | boolean>): Promise<number> {
  const overrides = buildConfigOverrides(flags);
  const loaded = await loadConfig(overrides);
  const { deps, logger } = buildRuntime(loaded);
  await serveStdio(deps, logger);
  return 0;
}

function usage(): void {
  process.stdout.write(
    [
      'unified-trial-mcp —— 统一临床试验检索 MCP 服务',
      '',
      '用法：',
      '  unified-trial-mcp serve                       启动 MCP stdio 服务（MCP Client 只需注册本命令）',
      '  unified-trial-mcp db init [--trial-database <文件>] 初始化 SQLite 试验数据库',
      '  unified-trial-mcp sync run --keyword <关键词>      查询并写入 SQLite 版本库',
      '  unified-trial-mcp sync status                         查看同步运行记录',
      '  unified-trial-mcp api serve [--port <端口>]     启动 REST API（默认 8787）',
      '  unified-trial-mcp api-key create [--name <名称>] 创建 API Key（只显示一次）',
      '  unified-trial-mcp api-key list                       列出 API Key（不显示秘密）',
      '  unified-trial-mcp api-key revoke --id <ID>          撤销 API Key',
      '  unified-trial-mcp doctor [--sources a,b] [--json]',
      '                                                诊断各来源就绪状态；退出码 0/1/2',
      '  unified-trial-mcp bootstrap [--apply] [--sources a,b] [--with-ctv-index] [--json]',
      '                                                初始化缺失依赖；默认 dry run',
      '  unified-trial-mcp configure --xyb-archive <目录> --chictr-corpus <文件> ...',
      '                                                写入绝对路径配置',
      '  unified-trial-mcp fetch-corpus [--corpus <id>] [--url <url>] [--dest <目录>] [--apply] [--print-url] [--json]',
      '                                                获取公开发布的离线语料；默认 dry run，--apply 才下载并校验',
      '  unified-trial-mcp configure --cookie-from-entry-page',
      '                                                自动获取 ChinaDrugTrials 会话 Cookie（一次公开入口页访问）',
      "  unified-trial-mcp configure --cookie-from-curl '<cURL>'",
      '                                                从浏览器「复制为 cURL」中提取 Cookie（人工兜底）',
      '',
      'configure 支持的路径参数：',
      '  --ictrp-bundle <目录>            --ctv-database <文件>',
      '  --ctv-mcp-server <目录>          --ctv-csv-export <文件>',
      '  --chictr-corpus <文件>           --chictr-mcp-server <目录>',
      '  --xyb-archive <目录>             --chinadrugtrials-archive <目录>',
      '  --research-snapshots <目录>      --centerwatch-cli-dir <目录>',
      '  --evidence-roots <a,b>           --config-dir <目录>  --work-dir <目录>',
      '  --cookie-check-keyword <关键词>  校验 Cookie 时使用的只读检索词（默认 胰腺癌）',
      '',
      `配置文件：$UNIFIED_TRIAL_CONFIG_DIR 或 ${defaultConfigDir()}/${CONFIG_FILE_NAME}`,
      '离线语料：fetch-corpus 只获取清单 corpora/manifest.json 中已声明分发依据的语料',
      '          （upstream_public 上游公开数据集 / community_owned 社区自采归档），',
      '          强制 sha256 校验，失败时保留原有数据不动；',
      '          需要凭证或需绕过防护的数据绝不自动获取。',
      'Cookie：存放在 <配置目录>/cookie.env（权限 0600），由 configure 显式写入并校验；',
      '        doctor/bootstrap 只引导、绝不自动获取，也不绕过验证码或 WAF。',
      '',
    ].join('\n'),
  );
}

export async function main(argv: string[]): Promise<number> {
  const { command, flags } = parseArgs(argv);
  switch (command) {
    case 'serve':
      return commandServe(flags);
    case 'sync':
      if (argv[1] === 'run') return commandSync(flags, 'run');
      if (argv[1] === 'status') return commandSync(flags, 'status');
      process.stderr.write('用法：unified-trial-mcp sync run --keyword <关键词>\n'); return 2;
    case 'db':
      if (flags.get('init') === true || flags.get('init') === 'true') return commandDbInit(flags);
      if (flags.get('subcommand') === 'init') return commandDbInit(flags);
      if (argv[1] === 'init') return commandDbInit(flags);
      process.stderr.write('用法：unified-trial-mcp db init\n'); return 2;
    case 'api':
      if (argv[1] === 'serve') return commandApiServe(flags);
      process.stderr.write('用法：unified-trial-mcp api serve [--port <端口>]\n'); return 2;
    case 'api-key':
      if (argv[1] === 'create') return commandApiKeyCreate(flags);
      if (argv[1] === 'list' || argv[1] === 'revoke') return commandApiKeyManage(argv[1], flags);
      process.stderr.write('用法：unified-trial-mcp api-key create [--name <名称>]\n'); return 2;
    case 'doctor':
      return commandDoctor(flags);
    case 'bootstrap':
      return commandBootstrap(flags);
    case 'configure':
      return commandConfigure(flags);
    case 'fetch-corpus':
      return commandFetchCorpus(flags);
    case 'help':
    case '--help':
    case '-h':
      usage();
      return 0;
    default:
      process.stderr.write(`未知命令：${command}\n\n`);
      usage();
      return 2;
  }
}

/**
 * Decide whether this module was launched as a program, rather than imported by
 * a test.
 *
 * The comparison must go through `realpath` on both sides. `npm install -g`
 * exposes the command as a SYMLINK in the global bin directory, so
 * `process.argv[1]` is the link path while `import.meta.url` is already the
 * resolved real path. Comparing them literally makes the two differ, and the
 * CLI then does nothing at all and exits 0 - a silent no-op that only appears
 * after installation, never when running the file directly from the source tree.
 */
function invokedAsProgram(): boolean {
  const self = fileURLToPath(import.meta.url);
  const entry = process.argv[1];
  if (!entry) return false;
  const resolvedEntry = path.resolve(entry);
  if (resolvedEntry === self) return true;
  try {
    return realpathSync(resolvedEntry) === realpathSync(self);
  } catch {
    // A missing or unreadable argv[1] cannot be this file.
    return false;
  }
}

if (invokedAsProgram()) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(`${(error as Error).message}\n`);
      process.exitCode = 2;
    });
}
