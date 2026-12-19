/**
 * Multi-cancer 2026 research snapshots SQLite adapter.
 *
 * Scans `<researchSnapshotsDir>/<cancer-slug>/` for directories with `manifest.json` +
 * `<snapshot>.sqlite`. Handles both Schema V1 (cervical/colorectal/esophageal/gastric)
 * and Schema V2 (ovarian). Read-only; never mutates snapshot databases.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  AdapterError,
  type AdapterContext,
  type AdapterDetailResult,
  type AdapterEvidenceResult,
  type AdapterSearchResult,
  type CanonicalQuery,
  type EvidenceRef,
  type EvidenceRequest,
  type MaintenanceRequest,
  type MaintenanceResult,
  type RawSourceRecord,
  type RegistryNumber,
  type SourceDescriptor,
  type SourceStatus,
} from '../core/types.js';
import { getDescriptor } from '../core/registry.js';
import { checkPathReadable } from '../core/config.js';
import { isSafeRecordSegment } from '../core/normalizer.js';
import { formatCutoff, latestTimestamp } from '../core/cutoff.js';
import { escapeLike, extractTerms } from './chictr-pancreatic.js';

type SqliteModule = typeof import('node:sqlite');
type DatabaseSync = import('node:sqlite').DatabaseSync;

let sqliteModule: SqliteModule | undefined;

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
      `当前 Node.js（${process.version}）不提供 node:sqlite，无法读取多癌种研究快照${code ? `（${code}）` : ''}。`,
      { fixHint: '请使用 Node.js >= 22.13.0 后重试。' },
    );
  }
}

interface SnapshotInfo {
  slug: string;
  dir: string;
  dbPath: string;
  manifestPath: string;
  title: string;
  retrievedAt?: string;
  recordCount?: number;
}

function parseJsonStringArray(raw: unknown): string[] | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const items = parsed.map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean);
        return items.length ? items : undefined;
      }
    } catch {
      // Fall back to delimiter split.
    }
  }
  const parts = trimmed
    .split(/[;|,、]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length ? parts : undefined;
}

function registryNumbersFor(registry: string | null, registryId: string): RegistryNumber[] {
  const id = registryId.trim();
  const reg = (registry ?? '').toLowerCase();
  if (/^NCT\d+/i.test(id) || reg.includes('clinicaltrials')) {
    return [{ registry: 'NCT', value: id.toUpperCase(), primary: true }];
  }
  if (/^ChiCTR/i.test(id) || reg.includes('chictr')) {
    return [{ registry: 'CHICTR', value: id, primary: true }];
  }
  if (/^CTR\d+/i.test(id) || reg.includes('chinadrugtrials')) {
    return [{ registry: 'CTR', value: id.toUpperCase(), primary: true }];
  }
  return id ? [{ registry: (registry || 'SNAPSHOT').toUpperCase(), value: id, primary: true }] : [];
}

function toRawRecord(slug: string, row: Record<string, unknown>, isV2: boolean): RawSourceRecord {
  const regId = String(row['registry_id'] ?? '').trim();
  if (!regId) {
    throw new AdapterError('FAILED', 'MISSING_SOURCE_RECORD_ID', `研究快照 ${slug} 存在缺少 registry_id 的记录。`);
  }
  const registry = typeof row['registry'] === 'string' ? row['registry'] : null;
  const record: RawSourceRecord = {
    sourceRecordId: `${slug}__${regId}`,
    registryNumbers: registryNumbersFor(registry, regId),
  };

  const title = typeof row['title'] === 'string' && row['title'].trim() ? row['title'].trim() : undefined;
  if (title) record.title = title;

  const altTitle = isV2 ? row['title_en'] : row['official_title'];
  if (typeof altTitle === 'string' && altTitle.trim() && altTitle.trim() !== title) {
    record.publicTitle = altTitle.trim();
  }

  const cond = parseJsonStringArray(isV2 ? row['conditions_json'] : row['conditions']);
  if (cond) record.conditionOrDisease = cond;

  const interv = parseJsonStringArray(isV2 ? row['interventions_json'] : row['interventions']);
  if (interv) record.interventions = interv;

  const status = isV2 ? row['status'] : row['overall_status'];
  if (typeof status === 'string' && status.trim()) record.recruitmentStatus = status.trim();

  if (typeof row['study_type'] === 'string' && row['study_type'].trim()) {
    record.studyType = row['study_type'].trim();
  }

  const phase = parseJsonStringArray(isV2 ? row['phase_json'] : row['phases']);
  if (phase) record.phase = phase;

  const sponsor = isV2 ? row['sponsor'] : row['lead_sponsor'];
  if (typeof sponsor === 'string' && sponsor.trim()) record.sponsorOrInstitution = [sponsor.trim()];

  const countries = parseJsonStringArray(isV2 ? row['countries_json'] : row['countries']);
  if (countries) record.countries = countries;

  const regDate = isV2 ? row['registration_date'] : row['first_posted'];
  const updDate = isV2 ? row['last_updated'] : row['last_update'];
  const startDate = isV2 ? undefined : row['start_date'];
  if (regDate || updDate || startDate) {
    record.dates = {};
    if (typeof regDate === 'string' && regDate.trim()) record.dates.registered = regDate.trim();
    if (typeof startDate === 'string' && startDate.trim()) record.dates.started = startDate.trim();
    if (typeof updDate === 'string' && updDate.trim()) record.dates.updated = updDate.trim();
  }

  if (typeof row['source_url'] === 'string' && row['source_url'].trim()) {
    record.sourceUrl = row['source_url'].trim();
  }

  return record;
}

export class ResearchSnapshotsAdapter {
  readonly descriptor: SourceDescriptor;

  constructor() {
    this.descriptor = getDescriptor('research_cancer_snapshots');
  }

  private async scanSnapshots(
    ctx: AdapterContext,
  ): Promise<{ snapshots: SnapshotInfo[]; skipped: Array<{ name: string; reason: string }> }> {
    const root = ctx.paths.researchSnapshotsDir;
    if (!root) {
      throw new AdapterError('NEEDS_SETUP', 'RESEARCH_SNAPSHOTS_NOT_CONFIGURED', '未配置多癌种研究快照目录。', {
        fixHint: '运行 unified-trial-mcp configure --research-snapshots <research 目录绝对路径>。',
      });
    }
    const check = await checkPathReadable(root, ctx.paths.evidenceRoots, 'dir');
    if (!check.ok) {
      throw new AdapterError('NEEDS_SETUP', check.reasonCode, check.message, { fixHint: check.fixHint });
    }

    const entries = await fs.readdir(root, { withFileTypes: true });
    const snapshots: SnapshotInfo[] = [];
    const skipped: Array<{ name: string; reason: string }> = [];

    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dir = path.join(root, entry.name);
      const manifestPath = path.join(dir, 'manifest.json');
      let manifestRaw: Record<string, unknown>;
      try {
        manifestRaw = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as Record<string, unknown>;
      } catch {
        skipped.push({ name: entry.name, reason: '缺少或无法解析 manifest.json' });
        continue;
      }

      const files = await fs.readdir(dir);
      const dbFile =
        typeof manifestRaw['db_file'] === 'string' && files.includes(manifestRaw['db_file'])
          ? manifestRaw['db_file']
          : files.find((f) => f.endsWith('.sqlite'));
      if (!dbFile) {
        skipped.push({ name: entry.name, reason: '目录内未找到 .sqlite 数据库文件' });
        continue;
      }

      const title =
        typeof manifestRaw['title'] === 'string'
          ? manifestRaw['title']
          : typeof manifestRaw['disease'] === 'string'
            ? manifestRaw['disease']
            : entry.name;
      const retrievedAt =
        typeof manifestRaw['retrieved_at'] === 'string'
          ? manifestRaw['retrieved_at']
          : typeof manifestRaw['generated_at'] === 'string'
            ? manifestRaw['generated_at']
            : undefined;
      const recordCount =
        typeof manifestRaw['record_count'] === 'number'
          ? manifestRaw['record_count']
          : typeof manifestRaw['total_records'] === 'number'
            ? manifestRaw['total_records']
            : undefined;

      snapshots.push({
        slug: entry.name,
        dir,
        dbPath: path.join(dir, dbFile),
        manifestPath,
        title,
        retrievedAt,
        recordCount,
      });
    }

    return { snapshots, skipped };
  }

  private detectSchema(db: DatabaseSync): { isV2: boolean; searchColumns: string[] } {
    const cols = (db.prepare('PRAGMA table_info(trial_records)').all() as Array<{ name: string }>).map((c) => c.name);
    const isV2 = cols.includes('phase_json') || cols.includes('conditions_json');
    const candidates = isV2
      ? ['title', 'title_en', 'conditions_json', 'interventions_json', 'sponsor', 'category', 'summary', 'registry_id']
      : ['title', 'official_title', 'conditions', 'interventions', 'lead_sponsor', 'category', 'summary', 'registry_id'];
    return { isV2, searchColumns: candidates.filter((c) => cols.includes(c)) };
  }

  async search(query: CanonicalQuery, ctx: AdapterContext): Promise<AdapterSearchResult> {
    const { DatabaseSync } = await loadSqlite();
    const { snapshots, skipped } = await this.scanSnapshots(ctx);
    if (!snapshots.length) {
      throw new AdapterError('NEEDS_SETUP', 'NO_RESEARCH_SNAPSHOTS', `目录 ${ctx.paths.researchSnapshotsDir} 下没有可用的研究快照。`, {
        fixHint: '确认目录下存在含 manifest.json 与 *.sqlite 的癌种子目录。',
      });
    }

    const terms = extractTerms(query);
    const limit = Math.max(1, Math.min(query.limit ?? 50, this.descriptor.maxResults));
    const offset = Math.max(0, query.offset ?? 0);

    const matchedRecords: RawSourceRecord[] = [];
    const warnings: string[] = [];
    const incompleteness: string[] = [];
    if (skipped.length) {
      warnings.push(`已跳过 ${skipped.length} 个不可用快照目录：${skipped.map((s) => `${s.name}（${s.reason}）`).join('；')}`);
      incompleteness.push('SKIPPED_SNAPSHOT_DIRS');
    }

    let totalCorpusRecords = 0;
    const cutoffDates: string[] = [];

    for (const snap of snapshots) {
      if (snap.retrievedAt) cutoffDates.push(snap.retrievedAt);
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(snap.dbPath, { readOnly: true });
        const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM trial_records').get() as { cnt: number };
        totalCorpusRecords += countRow?.cnt ?? 0;
        const { isV2, searchColumns } = this.detectSchema(db);

        const where: string[] = [];
        const params: Array<string | number> = [];
        if (terms.length && searchColumns.length) {
          for (const term of terms) {
            where.push(`(${searchColumns.map((col) => `COALESCE(${col}, '') LIKE ? ESCAPE '\\'`).join(' OR ')})`);
            const like = `%${escapeLike(term)}%`;
            for (let i = 0; i < searchColumns.length; i += 1) params.push(like);
          }
        }
        if (query.country?.trim()) {
          const col = isV2 ? 'countries_json' : 'countries';
          where.push(`COALESCE(${col}, '') LIKE ? ESCAPE '\\'`);
          params.push(`%${escapeLike(query.country.trim())}%`);
        } else if (query.isChina === true) {
          const col = isV2 ? 'countries_json' : 'countries';
          where.push(`(COALESCE(${col}, '') LIKE '%China%' OR COALESCE(${col}, '') LIKE '%中国%')`);
        }

        const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const rows = db.prepare(`SELECT * FROM trial_records ${whereSql}`).all(...params) as Array<Record<string, unknown>>;
        for (const row of rows) {
          try {
            matchedRecords.push(toRawRecord(snap.slug, row, isV2));
          } catch (error) {
            warnings.push((error as Error).message);
          }
        }
      } catch (error) {
        warnings.push(`读取研究快照 ${snap.slug} 失败，已跳过：${(error as Error).message}`);
        incompleteness.push('SNAPSHOT_DB_UNREADABLE');
      } finally {
        db?.close();
      }
    }

    const sliced = matchedRecords.slice(offset, offset + limit);
    const cutoff = latestTimestamp(cutoffDates);
    const formattedCutoff = cutoff ? formatCutoff(cutoff) : undefined;
    if (formattedCutoff) {
      warnings.push(`多癌种研究快照最新采集截止日 ${formattedCutoff}；部分癌种的 ChiCTR/CDE 记录仅为非全量抽样。`);
    }

    return {
      records: sliced,
      rowsReturned: sliced.length,
      upstreamReportedTotal: matchedRecords.length,
      recordsIncomplete: matchedRecords.length > sliced.length || skipped.length > 0,
      truncated: matchedRecords.length > sliced.length,
      warnings,
      incompleteness,
      retrievedAt: new Date().toISOString(),
      ...(cutoff ? { dataCutoff: cutoff, cutoffSource: '各癌种 manifest.json retrieved_at/generated_at 最新值' } : {}),
      coverage: {
        snapshots: snapshots.map((s) => ({ slug: s.slug, title: s.title, retrievedAt: s.retrievedAt ?? null })),
        totalCorpusRecords,
        totalMatched: matchedRecords.length,
        skippedCount: skipped.length,
      },
    };
  }

  async getDetail(id: string, ctx: AdapterContext): Promise<AdapterDetailResult> {
    const raw = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
    const sep = raw.indexOf('__');
    if (sep <= 0) {
      throw new AdapterError('FAILED', 'INVALID_RECORD_ID', `无效的研究快照 recordId：${raw}（应为 <slug>__<registry_id>）`);
    }
    const slug = raw.slice(0, sep);
    const regId = raw.slice(sep + 2);
    if (!isSafeRecordSegment(slug) || !isSafeRecordSegment(regId)) {
      throw new AdapterError('FAILED', 'INVALID_RECORD_ID', `recordId 包含非法字符：${raw}`);
    }

    const { DatabaseSync } = await loadSqlite();
    const { snapshots } = await this.scanSnapshots(ctx);
    const snap = snapshots.find((s) => s.slug === slug);
    if (!snap) {
      throw new AdapterError('NO_RESULTS', 'RECORD_NOT_FOUND', `未找到研究快照 ${slug}。`);
    }

    const db = new DatabaseSync(snap.dbPath, { readOnly: true });
    try {
      const { isV2 } = this.detectSchema(db);
      const row = db.prepare('SELECT * FROM trial_records WHERE registry_id = ? LIMIT 1').get(regId) as
        | Record<string, unknown>
        | undefined;
      if (!row) {
        throw new AdapterError('NO_RESULTS', 'RECORD_NOT_FOUND', `快照 ${slug} 中未找到 ${regId}。`);
      }
      return {
        record: toRawRecord(slug, row, isV2),
        rawFields: { snapshot: snap.slug, manifestPath: snap.manifestPath, dbPath: snap.dbPath, row },
        warnings: [],
      };
    } finally {
      db.close();
    }
  }

  async getEvidence(id: string, request: EvidenceRequest, ctx: AdapterContext): Promise<AdapterEvidenceResult> {
    const detail = await this.getDetail(id, ctx);
    const rawFields = detail.rawFields ?? {};
    const refs: EvidenceRef[] = [
      {
        kind: 'source_json',
        path: String(rawFields['dbPath'] ?? `research_cancer_snapshots:${id}`),
        ...(detail.record.sourceUrl ? { sourceUrl: detail.record.sourceUrl } : {}),
        excerpt: JSON.stringify(rawFields['row'] ?? {}).slice(0, request.maxExcerptChars ?? 4000),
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
      reasonCode: 'RESEARCH_SNAPSHOTS_NOT_CONFIGURED',
      explanation: '未配置多癌种研究快照目录。',
      freshness: { kind: this.descriptor.freshness },
      coverage: {
        scope: this.descriptor.scope,
        zeroResultMeaning: this.descriptor.zeroResultMeaning,
        indexOrArchiveOnly: true,
      },
    };

    try {
      const { DatabaseSync } = await loadSqlite();
      const { snapshots, skipped } = await this.scanSnapshots(ctx);
      if (!snapshots.length) {
        return { ...base, reasonCode: 'NO_RESEARCH_SNAPSHOTS', explanation: '目录下没有可用的研究快照。' };
      }

      let totalRecords = 0;
      const dates: string[] = [];
      for (const snap of snapshots) {
        if (snap.retrievedAt) dates.push(snap.retrievedAt);
        let db: DatabaseSync | undefined;
        try {
          db = new DatabaseSync(snap.dbPath, { readOnly: true });
          const cnt = db.prepare('SELECT COUNT(*) AS cnt FROM trial_records').get() as { cnt: number };
          totalRecords += cnt?.cnt ?? 0;
        } catch (error) {
          skipped.push({ name: snap.slug, reason: `SQLite 不可读：${(error as Error).message}` });
        } finally {
          db?.close();
        }
      }

      const cutoff = latestTimestamp(dates);
      return {
        ...base,
        available: true,
        state: 'SUCCESS',
        reasonCode: 'OK',
        explanation: `已挂载 ${snapshots.length} 个癌种研究快照（共 ${totalRecords} 条记录：${snapshots.map((s) => s.slug).join('、')}）。`,
        freshness: {
          kind: this.descriptor.freshness,
          ...(cutoff ? { dataCutoff: cutoff, cutoffSource: 'manifest.json retrieved_at/generated_at 最新值' } : {}),
        },
        diagnostics: {
          snapshots: snapshots.map((s) => ({ slug: s.slug, title: s.title, retrievedAt: s.retrievedAt ?? null })),
          totalRecords,
          skipped,
        },
      };
    } catch (error) {
      if (error instanceof AdapterError) {
        return {
          ...base,
          state: error.state,
          reasonCode: error.reasonCode,
          explanation: error.message,
          ...(error.fixHint ? { fixHint: error.fixHint } : {}),
        };
      }
      return {
        ...base,
        state: 'FAILED',
        reasonCode: 'SNAPSHOT_STATUS_ERROR',
        explanation: (error as Error).message,
      };
    }
  }

  async maintain(_request: MaintenanceRequest, _ctx: AdapterContext): Promise<MaintenanceResult> {
    throw new AdapterError('NOT_ENABLED', 'READ_ONLY_ARCHIVE', '多癌种研究快照为只读离线归档，不支持在线写入。');
  }
}
