/**
 * ChiCTR pancreatic-cancer offline corpus adapter (SPEC 6.2).
 *
 * Scope is exactly this one offline pancreatic-cancer corpus. It is NOT all of
 * ChiCTR and must never be described as such. Identity is `project_id` because
 * registration_number is nullable for pre-2018 records.
 */

import { AdapterError } from '../core/types.js';
import type {
  AdapterContext,
  AdapterDetailResult,
  AdapterEvidenceResult,
  AdapterSearchResult,
  CanonicalQuery,
  EvidenceRequest,
  EvidenceRef,
  RawSourceRecord,
  SourceDescriptor,
  SourceStatus,
} from '../core/types.js';
import { getDescriptor } from '../core/registry.js';
import { checkPathReadable } from '../core/config.js';
import { formatCutoff, latestTimestamp } from '../core/cutoff.js';
import { SOURCE_IDS } from '../core/registry.js';

interface TrialRow {
  project_id: string;
  registration_number: string | null;
  title: string | null;
  institution: string | null;
  study_type: string | null;
  registration_date: string | null;
  detail_url: string | null;
  disease: string | null;
  recruitment_status: string | null;
  sponsor: string | null;
  study_design: string | null;
  sample_size: string | null;
  purpose: string | null;
  fetched_at: string | null;
  updated_at: string | null;
  content_sha256: string | null;
  html_sha256: string | null;
  fields_json?: string | null;
  inclusion_criteria?: string | null;
  exclusion_criteria?: string | null;
  raw_html?: string | null;
  raw_text?: string | null;
}

const SELECT_COLUMNS = `
  project_id, registration_number, title, institution, study_type, registration_date,
  detail_url, disease, recruitment_status, sponsor, study_design, sample_size, purpose,
  fetched_at, updated_at, content_sha256, html_sha256
`;

/** Free-text columns scanned by a keyword search; one bound placeholder each. */
const SEARCH_COLUMNS = ['title', 'disease', 'purpose', 'sponsor', 'institution'] as const;

/** Minimum Node.js shipping `node:sqlite` (official docs: "Added in: v22.5.0"). */
export const NODE_SQLITE_MIN_VERSION = '22.5.0';

type SqliteModule = typeof import('node:sqlite');
type DatabaseSync = import('node:sqlite').DatabaseSync;

let sqliteModule: SqliteModule | undefined;

/**
 * Load `node:sqlite` lazily.
 *
 * A top-level `import` of `node:sqlite` makes the whole process die at startup on
 * Node 20 with an unrecoverable `ERR_UNKNOWN_BUILTIN_MODULE`, which would break
 * every other source even though only this one corpus needs SQLite. Loading it
 * here converts that into an ordinary per-source `NEEDS_SETUP` conclusion.
 */
async function loadSqlite(): Promise<SqliteModule> {
  if (sqliteModule) return sqliteModule;
  try {
    sqliteModule = (await import('node:sqlite')) as SqliteModule;
    return sqliteModule;
  } catch (error) {
    const code = (error as { code?: string }).code;
    throw new AdapterError(
      'NEEDS_SETUP',
      'NODE_SQLITE_UNAVAILABLE',
      `当前 Node.js（${process.version}）不提供 node:sqlite，无法读取离线语料${
        code ? `（${code}）` : ''
      }。`,
      {
        fixHint: `请使用 Node.js >= ${NODE_SQLITE_MIN_VERSION}（推荐 >= 22.13.0，免 --experimental-sqlite 标志）后重试；其余来源不受影响。`,
      },
    );
  }
}

export class ChictrPancreaticAdapter {
  readonly descriptor: SourceDescriptor;

  constructor() {
    this.descriptor = getDescriptor('chictr_pancreatic_archive');
  }

  private async openAndCheck(ctx: AdapterContext): Promise<DatabaseSync> {
    const { DatabaseSync } = await loadSqlite();
    const file = ctx.paths.chictrCorpus;
    if (!file) {
      throw new AdapterError('NEEDS_SETUP', 'CORPUS_NOT_CONFIGURED', '未配置 ChiCTR 胰腺癌离线语料路径。', {
        // The corpus is published as a release asset (ADR-008), so "point
        // configure at a path" is not a complete instruction on its own: a user
        // in a fresh environment has no such file yet, and telling them only to
        // configure one leaves them hunting for data this service can fetch.
        fixHint:
          '该语料可从公开发布的语料包获取：先运行 unified-trial-mcp fetch-corpus（预览 URL、大小与 sha256），' +
          '再运行 unified-trial-mcp fetch-corpus --apply 下载并安装，最后用 ' +
          'unified-trial-mcp configure --chictr-corpus <安装后的 chictr_pancreatic.db 路径> 挂载。',
      });
    }
    const check = await checkPathReadable(file, ctx.paths.evidenceRoots, 'file');
    if (!check.ok) {
      throw new AdapterError('NEEDS_SETUP', check.reasonCode, check.message, { fixHint: check.fixHint });
    }
    try {
      return new DatabaseSync(file, { readOnly: true });
    } catch (error) {
      throw new AdapterError('NEEDS_SETUP', 'CORPUS_UNREADABLE', `无法打开离线语料：${(error as Error).message}`, {
        fixHint: '确认该文件是有效的 SQLite 数据库且未被占用。',
      });
    }
  }

  async search(query: CanonicalQuery, ctx: AdapterContext): Promise<AdapterSearchResult> {
    const db = await this.openAndCheck(ctx);
    try {
      const terms = extractTerms(query);
      const limit = Math.max(1, Math.min(query.limit ?? 50, this.descriptor.maxResults));
      const offset = Math.max(0, query.offset ?? 0);

      const where: string[] = [];
      const params: Array<string | number> = [];
      if (terms.length) {
        // Parameters are bound, never interpolated. Each term contributes one
        // clause holding exactly SEARCH_COLUMNS placeholders, so the parameter
        // list must grow by SEARCH_COLUMNS entries per term to stay aligned.
        const columns = SEARCH_COLUMNS.length;
        const clauses: string[] = [];
        for (const term of terms) {
          // `ESCAPE` is mandatory here, not decorative: SQLite only honours a
          // backslash escape when the LIKE expression names one. Without it the
          // `\%` that escapeLike() produces is read as a literal backslash
          // followed by a WILDCARD, so a search for "50%" matches everything.
          clauses.push(`(${SEARCH_COLUMNS.map((column) => `${column} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
          const like = `%${escapeLike(term)}%`;
          for (let i = 0; i < columns; i += 1) params.push(like);
        }
        where.push(`(${clauses.join(' OR ')})`);
      }
      if (query.status?.length) {
        where.push(`(${query.status.map(() => `recruitment_status LIKE ? ESCAPE '\\'`).join(' OR ')})`);
        for (const status of query.status) params.push(`%${escapeLike(status)}%`);
      }
      const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

      const total = db
        .prepare(`SELECT COUNT(*) AS c FROM trials ${whereSql}`)
        .get(...params) as { c: number } | undefined;

      const availableCols = new Set(
        (db.prepare('PRAGMA table_info(trials)').all() as Array<{ name: string }>).map((c) => c.name),
      );
      const extraCols = ['fields_json', 'inclusion_criteria', 'exclusion_criteria']
        .filter((c) => availableCols.has(c))
        .map((c) => `, ${c}`)
        .join('');

      const rows = db
        .prepare(`SELECT ${SELECT_COLUMNS}${extraCols} FROM trials ${whereSql} ORDER BY project_id DESC LIMIT ? OFFSET ?`)
        .all(...params, limit, offset) as unknown as TrialRow[];

      const meta = readCorpusMeta(db);
      const records = rows.map((row) => toRecord(row));
      const upstreamTotal = total?.c ?? rows.length;

      const result: AdapterSearchResult = {
        records,
        upstreamReportedTotal: upstreamTotal,
        rowsReturned: rows.length,
        recordsIncomplete: false,
        truncated: offset + rows.length < upstreamTotal,
        warnings: [],
      };
      if (meta.fetchedAt) result.scrapedAt = meta.fetchedAt;
      // A zero-result answer from this corpus is only meaningful together with
      // the date the corpus stops: after it, trials are invisible, not absent.
      const searchCutoff = latestTimestamp([meta.fetchedAt, meta.lastCrawlAt]);
      if (searchCutoff) result.dataCutoff = searchCutoff;
      result.cutoffSource = '语料内 trials.updated_at 与 crawl_log 的最大时间戳（取较新者）';
      result.updateHint = CHICTR_CORPUS_UPDATE_HINT;
      result.warnings!.push('本来源仅为胰腺癌专题离线语料，不覆盖 ChiCTR 全量，也不覆盖其他疾病领域。');
      if (searchCutoff) {
        result.warnings!.push(
          `本语料数据截止 ${formatCutoff(searchCutoff)}；该日期之后登记的试验在本语料中不可见，` +
            '零结果不能证明不存在。语料由小胰宝社区共同维护，可用 doctor 查看并更新。',
        );
      } else {
        result.warnings!.push('无法确定本语料的数据截止日，请视为未知时间点的快照。');
      }
      if (meta.detailFailures > 0) {
        result.warnings!.push(`该语料采集日志记录了 ${meta.detailFailures} 条详情抓取失败，相关记录字段可能不完整。`);
      }
      if (meta.unparsedYears.length) {
        result.warnings!.push(`语料中这些年份缺少完成事件，可能不完整：${meta.unparsedYears.join(', ')}。`);
      }
      return result;
    } finally {
      db.close();
    }
  }

  async getDetail(id: string, ctx: AdapterContext): Promise<AdapterDetailResult> {
    const db = await this.openAndCheck(ctx);
    try {
      const projectId = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
      const row = db
        .prepare('SELECT *, raw_html, raw_text FROM trials WHERE project_id = ?')
        .get(projectId) as unknown as TrialRow | undefined;
      if (!row) {
        throw new AdapterError('NO_RESULTS', 'RECORD_NOT_FOUND', `离线语料中不存在 project_id=${projectId} 的记录。`, {
          fixHint: '确认 recordId 来自本服务的该来源结果。',
        });
      }
      const rawFields: Record<string, unknown> = { ...row };
      delete rawFields.raw_html;
      delete rawFields.raw_text;
      try {
        const fieldsJson = (row as unknown as { fields_json?: string }).fields_json;
        if (fieldsJson) rawFields['fields'] = JSON.parse(fieldsJson);
      } catch {
        // Malformed fields_json must not fail the whole detail read.
      }
      return { record: toRecord(row), rawFields };
    } finally {
      db.close();
    }
  }

  async getEvidence(id: string, request: EvidenceRequest, ctx: AdapterContext): Promise<AdapterEvidenceResult> {
    const db = await this.openAndCheck(ctx);
    try {
      const projectId = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
      const row = db
        .prepare('SELECT project_id, detail_url, raw_text, html_sha256, content_sha256, fetched_at FROM trials WHERE project_id = ?')
        .get(projectId) as
        | { project_id: string; detail_url: string | null; raw_text: string | null; html_sha256: string | null; content_sha256: string | null; fetched_at: string | null }
        | undefined;
      if (!row) {
        throw new AdapterError('NO_RESULTS', 'RECORD_NOT_FOUND', `离线语料中不存在 project_id=${projectId} 的记录。`);
      }

      const maxChars = Math.max(0, Math.min(request.maxExcerptChars ?? 4000, 12_000));
      const kinds = request.evidenceKinds;
      const refs: EvidenceRef[] = [];
      const wants = (kind: EvidenceRef['kind']) => !kinds?.length || kinds.includes(kind);

      if (wants('raw_text') && row.raw_text) {
        refs.push({
          kind: 'raw_text',
          path: `sqlite:${this.descriptor.id}#trials/${projectId}/raw_text`,
          ...(row.detail_url ? { sourceUrl: row.detail_url } : {}),
          ...(row.content_sha256 ? { contentHash: row.content_sha256 } : {}),
          ...(row.fetched_at ? { capturedAt: row.fetched_at } : {}),
          excerpt: row.raw_text.slice(0, maxChars),
        });
      }
      if (wants('raw_html')) {
        refs.push({
          kind: 'raw_html',
          path: `sqlite:${this.descriptor.id}#trials/${projectId}/raw_html`,
          ...(row.detail_url ? { sourceUrl: row.detail_url } : {}),
          ...(row.html_sha256 ? { contentHash: row.html_sha256 } : {}),
          unavailableReason: '原始 HTML 保存在 SQLite 内，请通过 get_trial_detail 的 includeRawFields 读取。',
        });
      }
      return {
        refs,
        warnings: ['证据保存在只读离线语料内；未写入任何通用检索索引。'],
      };
    } finally {
      db.close();
    }
  }

  async getStatus(ctx: AdapterContext): Promise<SourceStatus> {
    const base: SourceStatus = {
      sourceId: this.descriptor.id,
      label: this.descriptor.label,
      enabled: this.descriptor.enabledByDefault,
      available: false,
      state: 'NEEDS_SETUP',
      reasonCode: 'CORPUS_NOT_CONFIGURED',
      explanation:
        '未配置离线语料路径。该语料可从公开发布的语料包获取：' +
        'unified-trial-mcp fetch-corpus --apply 下载安装后，再用 configure --chictr-corpus 挂载。',
      freshness: { kind: this.descriptor.freshness },
      coverage: {
        scope: this.descriptor.scope,
        zeroResultMeaning: this.descriptor.zeroResultMeaning,
        indexOrArchiveOnly: true,
      },
    };
    try {
      const db = await this.openAndCheck(ctx);
      try {
        const meta = readCorpusMeta(db);
        const total = db.prepare('SELECT COUNT(*) AS c FROM trials').get() as { c: number } | undefined;
        const available: SourceStatus = {
          ...base,
          available: true,
          state: 'SUCCESS',
          reasonCode: 'OK',
          explanation: `离线语料可用，共 ${total?.c ?? 0} 条胰腺癌专题记录。`,
        };
        // Report the package as the snapshot it is: the newest evidence in it is
        // the cutoff, and anything registered after that is invisible rather
        // than absent. This is derived from the corpus, never hardcoded.
        const cutoff = latestTimestamp([meta.fetchedAt, meta.lastCrawlAt]);
        available.freshness = {
          ...available.freshness,
          scrapedAt: meta.fetchedAt,
          dataCutoff: cutoff,
          cutoffSource: '语料内 trials.updated_at 与 crawl_log 的最大时间戳（取较新者）',
          updateHint: CHICTR_CORPUS_UPDATE_HINT,
        };
        if (cutoff) {
          const ageDays = (Date.now() - Date.parse(cutoff)) / 86_400_000;
          if (!Number.isNaN(ageDays)) {
            available.freshness.staleAfterDays = this.descriptor.staleAfterDays;
            available.freshness.stale = ageDays > (this.descriptor.staleAfterDays ?? 90);
            available.explanation +=
              ` 数据截止 ${formatCutoff(cutoff)}（${Math.round(ageDays)} 天前）；` +
              `此后登记的试验在本语料中不可见。`;
            if (available.freshness.stale) available.explanation += ' 语料已超过建议更新周期。';
          }
        } else {
          available.explanation += ' 无法确定数据截止日，请将其视为未知时间点的快照。';
        }

        const spread =
          meta.fetchedAtEarliest && meta.fetchedAt
            ? Date.parse(meta.fetchedAt) - Date.parse(meta.fetchedAtEarliest)
            : 0;
        available.diagnostics = {
          records: total?.c ?? 0,
          detailFailures: meta.detailFailures,
          corpusPath: ctx.paths.chictrCorpus ?? '(unset)',
          dataCutoff: cutoff ?? null,
          capturedFrom: meta.fetchedAtEarliest ?? null,
          captureSpreadDays: spread > 0 ? Math.round(spread / 86_400_000) : 0,
          updateHint: CHICTR_CORPUS_UPDATE_HINT,
        };
        return available;
      } finally {
        db.close();
      }
    } catch (error) {
      if (error instanceof AdapterError) {
        const unavailable: SourceStatus = {
          ...base,
          state: error.state,
          reasonCode: error.reasonCode,
          explanation: error.message,
        };
        if (error.fixHint) unavailable.fixHint = error.fixHint;
        return unavailable;
      }
      return { ...base, state: 'FAILED', reasonCode: 'STATUS_CHECK_FAILED', explanation: (error as Error).message };
    }
  }

  async maintain(): Promise<never> {
    throw new AdapterError('NOT_ENABLED', 'READ_ONLY_ARCHIVE', '离线语料为只读资产，不支持维护操作。', {
      fixHint: '请使用该语料的采集工具更新文件后重新 configure。',
    });
  }
}

/**
 * Escapes LIKE wildcards for a pattern used with `ESCAPE '\'`.
 *
 * Exactly ONE backslash per character. `\%` is an escape marker plus a literal
 * `%`; `\\%` would instead be an escaped backslash followed by a LIVE wildcard,
 * silently reintroducing the wildcard this function exists to suppress. The
 * backslash itself is escaped first for the same reason.
 */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

export function extractTerms(query: CanonicalQuery): string[] {
  const terms: string[] = [];
  const push = (value?: string) => {
    const trimmed = value?.trim();
    if (trimmed && !terms.includes(trimmed)) terms.push(trimmed);
  };
  push(query.keyword);
  push(query.condition);
  push(query.terms);
  for (const keyword of query.keywords ?? []) push(keyword);
  return terms;
}

function normalizeIsoDate(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/.exec(trimmed);
  if (m) {
    return `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`;
  }
  return trimmed || undefined;
}

function toRecord(row: TrialRow): RawSourceRecord {
  const registryNumbers = [];
  if (row.registration_number && row.registration_number.trim()) {
    registryNumbers.push({ registry: 'CHICTR', value: row.registration_number.trim(), primary: true });
  }
  const record: RawSourceRecord = {
    sourceRecordId: String(row.project_id),
    registryNumbers,
    countries: ['China'],
    isChina: true,
    rawFields: {},
  };
  if (row.title) record.title = row.title;
  if (row.disease) record.conditionOrDisease = [row.disease];
  if (row.study_type) record.studyType = row.study_type;
  if (row.recruitment_status) record.recruitmentStatus = row.recruitment_status.replace(/\s+/g, ' ').trim();
  const sponsors = [row.sponsor, row.institution].filter((v): v is string => Boolean(v && v.trim()));
  if (sponsors.length) record.sponsorOrInstitution = sponsors;
  if (row.detail_url) record.sourceUrl = row.detail_url;
  if (row.content_sha256) record.contentHash = row.content_sha256;
  if (row.inclusion_criteria?.trim()) record.inclusionCriteria = row.inclusion_criteria.trim();
  if (row.exclusion_criteria?.trim()) record.exclusionCriteria = row.exclusion_criteria.trim();

  let parsedFields: Record<string, unknown> | undefined;
  if (row.fields_json) {
    try {
      const obj = JSON.parse(row.fields_json);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsedFields = obj as Record<string, unknown>;
    } catch {
      // Ignore malformed JSON.
    }
  }
  const stage = typeof parsedFields?.['研究所处阶段'] === 'string' ? parsedFields['研究所处阶段'].trim() : undefined;
  if (stage) record.phase = [stage];

  const dates: NonNullable<RawSourceRecord['dates']> = {};
  const regDate = normalizeIsoDate(row.registration_date);
  if (regDate) dates.registered = regDate;
  const officialUpdated =
    typeof parsedFields?.['最近更新日期'] === 'string' ? normalizeIsoDate(parsedFields['最近更新日期']) : undefined;
  if (officialUpdated) dates.updated = officialUpdated;
  else if (row.updated_at) dates.updated = row.updated_at;
  if (Object.keys(dates).length) record.dates = dates;
  return record;
}

function readCorpusMeta(db: DatabaseSync): {
  fetchedAt?: string;
  fetchedAtEarliest?: string;
  lastCrawlAt?: string;
  detailFailures: number;
  unparsedYears: number[];
  events: Array<{ event: string; count: number }>;
} {
  const events = (db.prepare('SELECT event, COUNT(*) AS c FROM crawl_log GROUP BY event').all() as unknown as Array<{
    event: string;
    c: number;
  }>) ?? [];
  const maxAt = db.prepare('SELECT MAX(updated_at) AS m FROM trials').get() as { m: string | null } | undefined;

  const detailFailures = events
    .filter((entry) => /fail/i.test(entry.event))
    .reduce((sum, entry) => sum + Number(entry.c ?? 0), 0);

  const doneYears = new Set(
    (db.prepare("SELECT DISTINCT year FROM crawl_log WHERE event = 'crawl_done'").all() as unknown as Array<{ year: number | null }>)
      .map((row) => row.year)
      .filter((year): year is number => typeof year === 'number'),
  );
  const allYears = new Set(
    (db.prepare('SELECT DISTINCT source_year FROM trials').all() as unknown as Array<{ source_year: number | null }>)
      .map((row) => row.source_year)
      .filter((year): year is number => typeof year === 'number'),
  );
  const unparsedYears = [...allYears].filter((year) => !doneYears.has(year)).sort((a, b) => a - b);

  // The crawl log records when each crawl actually ran, which is the strongest
  // statement the corpus can make about how current it is.
  const minAt = db.prepare('SELECT MIN(updated_at) AS m FROM trials').get() as { m: string | null } | undefined;
  const lastCrawl = db.prepare('SELECT MAX(at) AS m FROM crawl_log').get() as { m: string | null } | undefined;

  const meta: {
    fetchedAt?: string;
    fetchedAtEarliest?: string;
    lastCrawlAt?: string;
    detailFailures: number;
    unparsedYears: number[];
    events: Array<{ event: string; count: number }>;
  } = {
    detailFailures,
    unparsedYears,
    events: events.map((entry) => ({ event: entry.event, count: Number(entry.c ?? 0) })),
  };
  if (maxAt?.m) meta.fetchedAt = maxAt.m;
  if (minAt?.m) meta.fetchedAtEarliest = minAt.m;
  if (lastCrawl?.m) meta.lastCrawlAt = lastCrawl.m;
  return meta;
}

/**
 * How a contributor refreshes this corpus. Kept next to the adapter because the
 * cutoff it reports is only actionable if the reader knows where to get a newer
 * package - and because a stale corpus is a community problem, not a code bug.
 */
export const CHICTR_CORPUS_UPDATE_HINT =
  '该语料是小胰宝社区共同维护的快照，非官方实时数据。如需更新，请从 ChiCTR 站点重新抓取 ' +
  'chictr_pancreatic.db 后通过 configure --chictr-corpus <路径> 指向新文件，或向仓库提交更新的语料包。';

export const CHICTR_PANCREATIC_SOURCE_IDS = SOURCE_IDS;
