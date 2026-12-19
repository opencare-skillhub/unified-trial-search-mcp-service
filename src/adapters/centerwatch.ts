/**
 * CenterWatch CTLS standalone on-demand adapter.
 *
 * Wraps the bundled zero-dependency Python CLI (`tools/centerwatch-cli`) via
 * fixed JSON-protocol invocations (no shell interpolation, no text scraping).
 *
 * Design boundaries (docs/channel-upgrade-plan.md §03):
 *  - Default `enabledByDefault: false`: only runs when explicitly requested via
 *    `sourceIds: ['centerwatch']` (or configured); other sources start cleanly
 *    even when Python is unavailable.
 *  - Preserves CTLS ID as primary source key and NCT ID as cross-registry key
 *    so `merger.ts` avoids double counting.
 *  - Coordinates (`lat`/`lon`) are passed only to this source when explicitly
 *    requested and are never logged.
 */

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  AdapterError,
  type AdapterContext,
  type AdapterDetailResult,
  type AdapterEvidenceResult,
  type AdapterSearchResult,
  type CanonicalQuery,
  type EvidenceRef,
  type EvidenceRequest,
  type RawSourceRecord,
  type RegistryNumber,
  type SourceDescriptor,
  type SourceStatus,
  type TrialSite,
} from '../core/types.js';
import { getDescriptor } from '../core/registry.js';
import { hasGreaterChinaLocation } from '../core/normalizer.js';

const execFileAsync = promisify(execFile);

export type CenterWatchExecImpl = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; signal?: AbortSignal; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function defaultBundledCliDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/src/adapters -> repo root -> tools/centerwatch-cli
  return path.resolve(here, '..', '..', '..', 'tools', 'centerwatch-cli');
}

function parseCenterWatchRecord(item: Record<string, unknown>): RawSourceRecord {
  const ctlsId = asString(item['ctls_id']);
  const nctId = asString(item['nct_id']);
  const sourceRecordId = ctlsId ?? nctId;
  if (!sourceRecordId) {
    throw new AdapterError('FAILED', 'MISSING_SOURCE_RECORD_ID', 'CenterWatch 返回的记录缺少 ctls_id 与 nct_id。');
  }

  const registryNumbers: RegistryNumber[] = [];
  if (ctlsId) registryNumbers.push({ registry: 'CTLS', value: ctlsId, primary: true });
  if (nctId) registryNumbers.push({ registry: 'NCT', value: nctId.toUpperCase(), primary: !ctlsId });

  const record: RawSourceRecord = {
    sourceRecordId,
    registryNumbers,
    sourceUrl:
      asString(item['study_external_url']) ??
      `https://www.centerwatch.com/clinical-trials/listings/${encodeURIComponent(sourceRecordId)}`,
  };

  const title = asString(item['brief_title']);
  if (title) record.title = title;
  const status = asString(item['overall_status']);
  if (status) record.recruitmentStatus = status;
  const phase = asString(item['phase']);
  if (phase && phase !== 'N/A') record.phase = [phase];
  const sponsor = asString(item['lead_sponsor']);
  if (sponsor) record.sponsorOrInstitution = [sponsor];
  const protocolId = asString(item['protocol_id']);
  if (protocolId) record.protocolNumbers = [protocolId];
  const summary = asString(item['summary']);
  if (summary) record.briefSummary = summary;
  const inc = asString(item['inclusion_criteria']);
  if (inc) record.inclusionCriteria = inc;
  const exc = asString(item['exclusion_criteria']);
  if (exc) record.exclusionCriteria = exc;
  if (typeof item['accepts_healthy_volunteers'] === 'boolean') {
    record.acceptsHealthyVolunteers = item['accepts_healthy_volunteers'];
  }

  const condList = Array.isArray(item['conditions']) ? item['conditions'] : [];
  const ctlsCondList = Array.isArray(item['ctls_conditions']) ? item['ctls_conditions'] : [];
  const conditions = Array.from(
    new Set(
      [...condList, ...ctlsCondList]
        .map((c) => (c && typeof c === 'object' ? asString((c as Record<string, unknown>)['condition_name']) : asString(c)))
        .filter((v): v is string => Boolean(v)),
    ),
  );
  if (conditions.length) record.conditionOrDisease = conditions;

  const intervList = Array.isArray(item['interventions']) ? item['interventions'] : [];
  const interventions = Array.from(
    new Set(
      intervList
        .map((i) => (i && typeof i === 'object' ? asString((i as Record<string, unknown>)['intervention_name']) : asString(i)))
        .filter((v): v is string => Boolean(v)),
    ),
  );
  if (interventions.length) record.interventions = interventions;

  const facList = Array.isArray(item['facilities']) ? item['facilities'] : [];
  const countries = new Set<string>();
  const sites: TrialSite[] = [];
  for (const fac of facList) {
    if (!fac || typeof fac !== 'object') continue;
    const obj = fac as Record<string, unknown>;
    const name = asString(obj['name']);
    const city = asString(obj['city']);
    const state = asString(obj['state']);
    const country = asString(obj['country']);
    const fStatus = asString(obj['status']);
    if (country) countries.add(country);
    const coords = obj['coordinates'] as Record<string, unknown> | undefined;
    const lat = typeof coords?.['lat'] === 'number' ? (coords['lat'] as number) : undefined;
    const lon = typeof coords?.['lon'] === 'number' ? (coords['lon'] as number) : undefined;
    if (name || city || country) {
      sites.push({
        ...(name ? { name } : {}),
        ...(city ? { city } : {}),
        ...(state ? { state } : {}),
        ...(country ? { country } : {}),
        ...(fStatus ? { status: fStatus } : {}),
        ...(lat !== undefined && lon !== undefined ? { lat, lon } : {}),
      });
    }
  }
  if (countries.size) {
    record.countries = Array.from(countries);
    record.isChina = hasGreaterChinaLocation(record.countries);
  }
  if (sites.length) record.sites = sites;

  const started = asString(item['start_date']);
  const updated = asString(item['last_update_posted']);
  const completed = asString(item['completion_date']);
  if (started || updated || completed) {
    record.dates = {};
    if (started) record.dates.started = started;
    if (updated) record.dates.updated = updated;
    if (completed) record.dates.completed = completed;
  }

  return record;
}

export class CenterWatchAdapter {
  readonly descriptor: SourceDescriptor;
  private readonly execImpl: CenterWatchExecImpl;
  private readonly pythonBin: string;

  constructor(options?: { execImpl?: CenterWatchExecImpl; pythonBin?: string }) {
    this.descriptor = getDescriptor('centerwatch');
    this.execImpl =
      options?.execImpl ??
      ((cmd, args, opts) => execFileAsync(cmd, args, { ...opts, encoding: 'utf8' }));
    this.pythonBin = options?.pythonBin ?? 'python3';
  }

  private async resolveCliDir(ctx: AdapterContext): Promise<string | undefined> {
    const configured = ctx.paths.centerwatchCliDir;
    const candidates = configured ? [configured] : [defaultBundledCliDir()];
    for (const dir of candidates) {
      try {
        await fs.access(path.join(dir, 'centerwatch_cli', 'cli.py'));
        return dir;
      } catch {
        // try next
      }
    }
    return undefined;
  }

  private async runCliJson(cliArgs: string[], ctx: AdapterContext): Promise<Record<string, unknown>> {
    const cliDir = await this.resolveCliDir(ctx);
    if (!cliDir) {
      throw new AdapterError('NEEDS_SETUP', 'CENTERWATCH_CLI_MISSING', '未找到 tools/centerwatch-cli Python 模块目录。', {
        fixHint: '通过 configure --centerwatch-cli-dir <centerwatch-cli 目录> 指向有效目录。',
      });
    }

    const env: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'] ?? '',
      PYTHONPATH: cliDir,
      PYTHONIOENCODING: 'utf-8',
      ...(process.env['CENTERWATCH_DELAY_SEC'] ? { CENTERWATCH_DELAY_SEC: process.env['CENTERWATCH_DELAY_SEC'] } : {}),
    };

    try {
      const { stdout } = await this.execImpl(
        this.pythonBin,
        ['-m', 'centerwatch_cli', ...cliArgs, '--format', 'json'],
        {
          env,
          timeout: ctx.timeoutMs,
          signal: ctx.signal,
          maxBuffer: 10 * 1024 * 1024,
        },
      );
      const parsed = JSON.parse(stdout) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('CenterWatch CLI 输出不是 JSON 对象');
      }
      return parsed as Record<string, unknown>;
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      const err = error as { code?: string; killed?: boolean; stderr?: string; message?: string };
      if (ctx.signal.aborted || err.killed || err.code === 'ABORT_ERR') {
        throw new AdapterError('TIMEOUT', 'SOURCE_TIMEOUT', 'CenterWatch 查询超时或已中止。');
      }
      if (err.code === 'ENOENT') {
        throw new AdapterError('NEEDS_SETUP', 'PYTHON_UNAVAILABLE', `未找到 Python 可执行文件（${this.pythonBin}）。`, {
          fixHint: '安装 Python 3.10+ 或停用 centerwatch 来源；其余来源不依赖 Python。',
        });
      }
      const stderr = (err.stderr ?? err.message ?? String(error)).trim();
      if (/HTTP 429/i.test(stderr)) {
        throw new AdapterError('RATE_LIMITED', 'CENTERWATCH_RATE_LIMITED', `CenterWatch 返回 429 限流：${stderr}`);
      }
      if (/HTTP 40[13]/i.test(stderr)) {
        throw new AdapterError('DENIED', 'CENTERWATCH_ACCESS_DENIED', `CenterWatch 拒绝访问：${stderr}`);
      }
      if (/HTTP 404/i.test(stderr)) {
        throw new AdapterError('NO_RESULTS', 'RECORD_NOT_FOUND', `CenterWatch 未找到目标记录：${stderr}`);
      }
      throw new AdapterError('FAILED', 'CENTERWATCH_CLI_FAILED', `CenterWatch CLI 执行失败：${stderr}`);
    }
  }

  async search(query: CanonicalQuery, ctx: AdapterContext): Promise<AdapterSearchResult> {
    const cliArgs: string[] = ['search'];
    const text =
      query.keyword?.trim() ||
      query.terms?.trim() ||
      query.condition?.trim() ||
      (query.keywords?.length ? query.keywords.join(' ') : '');
    if (text) cliArgs.push('--query', text);

    if (query.phase?.length) {
      const nums = query.phase
        .map((p) => p.replace(/[^0-9]/g, ''))
        .filter((n) => ['1', '2', '3', '4'].includes(n));
      if (nums.length) cliArgs.push('--phase', ...nums);
    }
    if (query.status?.some((s) => /recruiting/i.test(s) && !/not/i.test(s))) {
      cliArgs.push('--recruiting');
    }
    if (query.country?.trim()) cliArgs.push('--country', query.country.trim());
    else if (query.isChina === true) cliArgs.push('--country', 'China');

    if (query.remote === true) cliArgs.push('--remote');

    // Coordinates are passed ONLY to CenterWatch for explicit geo-distance queries, never logged.
    if (typeof query.lat === 'number' && typeof query.lon === 'number' && query.distance?.trim()) {
      cliArgs.push('--lat', String(query.lat), '--lon', String(query.lon), '--distance', query.distance.trim());
    }

    const limit = Math.max(1, Math.min(query.limit ?? 20, this.descriptor.maxResults));
    const size = Math.min(limit, 50);
    const maxPages = Math.min(Math.ceil(limit / size), 5);
    const startPage = query.offset ? Math.floor(query.offset / size) + 1 : 1;
    cliArgs.push('--page', String(startPage), '--size', String(size), '--max-pages', String(maxPages));

    if (!text && !query.country && query.isChina !== true && query.lat === undefined) {
      throw new AdapterError('FAILED', 'CENTERWATCH_QUERY_REQUIRED', 'CenterWatch 至少需要关键词、国家或地理距离条件。');
    }

    const payload = await this.runCliJson(cliArgs, ctx);
    const rawResults = Array.isArray(payload['results']) ? payload['results'] : [];
    const totalResults = typeof payload['total_results'] === 'number' ? (payload['total_results'] as number) : undefined;

    const records: RawSourceRecord[] = [];
    const warnings: string[] = [];
    for (const item of rawResults.slice(0, limit)) {
      if (!item || typeof item !== 'object') continue;
      try {
        records.push(parseCenterWatchRecord(item as Record<string, unknown>));
      } catch (error) {
        warnings.push((error as Error).message);
      }
    }

    const notice = asString(payload['overlap_notice']);
    if (notice) warnings.push(notice);

    const truncated = Boolean(payload['truncated']) || (totalResults !== undefined && totalResults > records.length);
    return {
      records,
      rowsReturned: records.length,
      ...(totalResults !== undefined ? { upstreamReportedTotal: totalResults } : {}),
      recordsIncomplete: truncated,
      truncated,
      warnings,
      retrievedAt: new Date().toISOString(),
      coverage: {
        pagesFetched: payload['pages_fetched'] ?? 1,
        capApplied: Boolean(payload['cap_applied']),
        totalResults: totalResults ?? null,
        returned: records.length,
      },
    };
  }

  async getDetail(id: string, ctx: AdapterContext): Promise<AdapterDetailResult> {
    const raw = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
    const trialId = raw.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(trialId)) {
      throw new AdapterError('FAILED', 'INVALID_RECORD_ID', `无效的 CenterWatch 记录号：${raw}`);
    }
    const payload = await this.runCliJson(['detail', trialId], ctx);
    const record = parseCenterWatchRecord(payload);
    return { record, rawFields: payload, warnings: [] };
  }

  async getEvidence(id: string, request: EvidenceRequest, ctx: AdapterContext): Promise<AdapterEvidenceResult> {
    const detail = await this.getDetail(id, ctx);
    const refs: EvidenceRef[] = [
      {
        kind: 'source_json',
        path: `centerwatch:${detail.record.sourceRecordId}`,
        ...(detail.record.sourceUrl ? { sourceUrl: detail.record.sourceUrl } : {}),
        excerpt: JSON.stringify(detail.rawFields ?? {}).slice(0, request.maxExcerptChars ?? 4000),
        capturedAt: new Date().toISOString(),
      },
    ];
    return { refs, warnings: [] };
  }

  async getStatus(ctx: AdapterContext): Promise<SourceStatus> {
    const base: SourceStatus = {
      sourceId: this.descriptor.id,
      label: this.descriptor.label,
      enabled: this.descriptor.enabledByDefault,
      available: false,
      state: 'NEEDS_SETUP',
      reasonCode: 'CENTERWATCH_CLI_MISSING',
      explanation: '未找到 CenterWatch Python CLI 目录。',
      freshness: { kind: this.descriptor.freshness },
      coverage: {
        scope: this.descriptor.scope,
        zeroResultMeaning: this.descriptor.zeroResultMeaning,
        indexOrArchiveOnly: false,
      },
    };

    const cliDir = await this.resolveCliDir(ctx);
    if (!cliDir) {
      return {
        ...base,
        fixHint: '通过 configure --centerwatch-cli-dir <tools/centerwatch-cli 路径> 配置，或忽略该按需来源。',
      };
    }

    try {
      const { stdout } = await this.execImpl(this.pythonBin, ['--version'], {
        env: { PATH: process.env['PATH'] ?? '' },
        timeout: Math.min(ctx.timeoutMs, 3000),
        signal: ctx.signal,
        maxBuffer: 1024 * 64,
      });
      return {
        ...base,
        available: true,
        state: 'SUCCESS',
        reasonCode: 'OK',
        explanation: 'CenterWatch 独立按需源就绪（默认不参与全量检索，需在 sourceIds 中显式指定）。',
        diagnostics: { cliDir, python: stdout.trim() },
      };
    } catch {
      return {
        ...base,
        reasonCode: 'PYTHON_UNAVAILABLE',
        explanation: `未检测到可用 ${this.pythonBin}，CenterWatch 按需来源不可用（不影响其余来源）。`,
        fixHint: '安装 Python 3.10+ 后即可启用 CenterWatch。',
        diagnostics: { cliDir },
      };
    }
  }
}
