/**
 * ClinicalTrials.gov Official REST API v2 adapter.
 *
 * Queries https://clinicaltrials.gov/api/v2/studies directly without scraping
 * or credentials. Returns live authoritative NCT records.
 */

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
} from '../core/types.js';
import { getDescriptor } from '../core/registry.js';

const CTGOV_API_BASE = 'https://clinicaltrials.gov/api/v2/studies';

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean);
  return items.length ? items : undefined;
}

function mapStatusToken(raw: string): string {
  const upper = raw.trim().toUpperCase().replace(/[\s-]+/g, '_');
  const aliases: Record<string, string> = {
    RECRUITING: 'RECRUITING',
    ACTIVE_RECRUITING: 'RECRUITING',
    NOT_YET_RECRUITING: 'NOT_YET_RECRUITING',
    ACTIVE_NOT_RECRUITING: 'ACTIVE_NOT_RECRUITING',
    COMPLETED: 'COMPLETED',
    TERMINATED: 'TERMINATED',
    SUSPENDED: 'SUSPENDED',
    WITHDRAWN: 'WITHDRAWN',
    ENROLLING_BY_INVITATION: 'ENROLLING_BY_INVITATION',
    UNKNOWN: 'UNKNOWN',
  };
  return aliases[upper] ?? upper;
}

function parseStudy(study: Record<string, unknown>): RawSourceRecord {
  const ps = (study['protocolSection'] ?? {}) as Record<string, unknown>;
  const idMod = (ps['identificationModule'] ?? {}) as Record<string, unknown>;
  const statusMod = (ps['statusModule'] ?? {}) as Record<string, unknown>;
  const condMod = (ps['conditionsModule'] ?? {}) as Record<string, unknown>;
  const designMod = (ps['designModule'] ?? {}) as Record<string, unknown>;
  const armsMod = (ps['armsInterventionsModule'] ?? {}) as Record<string, unknown>;
  const sponsorMod = (ps['sponsorCollaboratorsModule'] ?? {}) as Record<string, unknown>;
  const locMod = (ps['contactsLocationsModule'] ?? {}) as Record<string, unknown>;

  const nctId = asString(idMod['nctId']);
  if (!nctId) {
    throw new AdapterError('FAILED', 'MISSING_SOURCE_RECORD_ID', 'ClinicalTrials.gov 返回的记录缺少 nctId。');
  }

  const registryNumbers: RegistryNumber[] = [{ registry: 'NCT', value: nctId, primary: true }];
  const record: RawSourceRecord = {
    sourceRecordId: nctId,
    registryNumbers,
    sourceUrl: `https://clinicaltrials.gov/study/${encodeURIComponent(nctId)}`,
  };

  const briefTitle = asString(idMod['briefTitle']);
  const officialTitle = asString(idMod['officialTitle']);
  if (briefTitle) record.title = briefTitle;
  else if (officialTitle) record.title = officialTitle;
  if (officialTitle && officialTitle !== record.title) record.publicTitle = officialTitle;

  const acronym = asString(idMod['acronym']);
  if (acronym) record.acronym = acronym;

  const conditions = asStringArray(condMod['conditions']);
  if (conditions) record.conditionOrDisease = conditions;

  const rawInterventions = Array.isArray(armsMod['interventions']) ? armsMod['interventions'] : [];
  const interventions = rawInterventions
    .map((item) => (item && typeof item === 'object' ? asString((item as Record<string, unknown>)['name']) : undefined))
    .filter((v): v is string => Boolean(v));
  if (interventions.length) record.interventions = interventions;

  const studyType = asString(designMod['studyType']);
  if (studyType) record.studyType = studyType;
  const phases = asStringArray(designMod['phases']);
  if (phases) record.phase = phases;

  const overallStatus = asString(statusMod['overallStatus']);
  if (overallStatus) record.recruitmentStatus = overallStatus;

  const leadSponsor = sponsorMod['leadSponsor'] as Record<string, unknown> | undefined;
  const sponsorName = asString(leadSponsor?.['name']);
  if (sponsorName) record.sponsorOrInstitution = [sponsorName];

  const rawLocations = Array.isArray(locMod['locations']) ? locMod['locations'] : [];
  const countries = Array.from(
    new Set(
      rawLocations
        .map((loc) => (loc && typeof loc === 'object' ? asString((loc as Record<string, unknown>)['country']) : undefined))
        .filter((v): v is string => Boolean(v)),
    ),
  );
  if (countries.length) record.countries = countries;

  const started = asString((statusMod['startDateStruct'] as Record<string, unknown> | undefined)?.['date']);
  const updated = asString((statusMod['lastUpdatePostDateStruct'] as Record<string, unknown> | undefined)?.['date']);
  const completed = asString((statusMod['completionDateStruct'] as Record<string, unknown> | undefined)?.['date']);
  const registered = asString((statusMod['studyFirstPostDateStruct'] as Record<string, unknown> | undefined)?.['date']);
  if (registered || started || updated || completed) {
    record.dates = {};
    if (registered) record.dates.registered = registered;
    if (started) record.dates.started = started;
    if (updated) record.dates.updated = updated;
    if (completed) record.dates.completed = completed;
  }

  return record;
}

export class CtgovAdapter {
  readonly descriptor: SourceDescriptor;
  private readonly fetchImpl: typeof fetch;

  constructor(options?: { fetchImpl?: typeof fetch }) {
    this.descriptor = getDescriptor('ctgov');
    this.fetchImpl = options?.fetchImpl ?? fetch;
  }

  private async fetchJson(url: string, ctx: AdapterContext, allow404 = false): Promise<Record<string, unknown> | undefined> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        signal: ctx.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'unified-trial-mcp/0.4.0',
        },
      });
    } catch (error) {
      if (ctx.signal.aborted) {
        throw new AdapterError('TIMEOUT', 'SOURCE_TIMEOUT', 'ClinicalTrials.gov API v2 请求超时或已中止。');
      }
      throw new AdapterError(
        'FAILED',
        'CTGOV_NETWORK_ERROR',
        `ClinicalTrials.gov API v2 网络错误：${(error as Error).message}`,
      );
    }

    if (allow404 && response.status === 404) return undefined;
    if (response.status === 429) {
      throw new AdapterError('RATE_LIMITED', 'CTGOV_RATE_LIMITED', 'ClinicalTrials.gov API v2 返回 HTTP 429 限流。', {
        fixHint: '稍后重试。',
      });
    }
    if (response.status === 401 || response.status === 403) {
      throw new AdapterError('DENIED', 'CTGOV_ACCESS_DENIED', `ClinicalTrials.gov API v2 拒绝访问（HTTP ${response.status}）。`);
    }
    if (!response.ok) {
      throw new AdapterError('FAILED', 'CTGOV_HTTP_ERROR', `ClinicalTrials.gov API v2 返回 HTTP ${response.status}。`);
    }

    try {
      const data = (await response.json()) as unknown;
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('响应不是 JSON 对象');
      }
      return data as Record<string, unknown>;
    } catch (error) {
      throw new AdapterError(
        'FAILED',
        'CTGOV_INVALID_JSON',
        `ClinicalTrials.gov API v2 响应解析失败：${(error as Error).message}`,
      );
    }
  }

  async search(query: CanonicalQuery, ctx: AdapterContext): Promise<AdapterSearchResult> {
    const params = new URLSearchParams();
    params.set('format', 'json');
    params.set('countTotal', 'true');

    const limit = Math.max(1, Math.min(query.limit ?? 20, this.descriptor.maxResults));
    params.set('pageSize', String(limit));

    const termParts: string[] = [];
    if (query.keyword?.trim()) termParts.push(query.keyword.trim());
    if (query.keywords?.length) termParts.push(...query.keywords.map((k) => k.trim()).filter(Boolean));
    if (query.terms?.trim()) termParts.push(query.terms.trim());
    if (query.phase?.length) {
      const phases = query.phase.map((p) => p.trim()).filter(Boolean);
      if (phases.length === 1) termParts.push(phases[0]!);
      else if (phases.length > 1) termParts.push(`(${phases.join(' OR ')})`);
    }
    if (termParts.length) params.set('query.term', termParts.join(' '));

    if (query.condition?.trim()) params.set('query.cond', query.condition.trim());

    if (query.country?.trim()) params.set('query.locn', query.country.trim());
    else if (query.isChina === true) params.set('query.locn', 'China');

    if (query.status?.length) {
      params.set('filter.overallStatus', query.status.map(mapStatusToken).join(','));
    }

    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (query.startDateFrom || query.startDateTo) {
      const rawFrom = query.startDateFrom?.trim();
      const rawTo = query.startDateTo?.trim();
      const from = rawFrom && dateRe.test(rawFrom) ? rawFrom : undefined;
      const to = rawTo && dateRe.test(rawTo) ? rawTo : undefined;
      if ((rawFrom && !from) || (rawTo && !to)) {
        throw new AdapterError('FAILED', 'INVALID_DATE_RANGE', '日期范围格式无效，请使用 YYYY-MM-DD。');
      }
      params.set('filter.advanced', `AREA[StartDate]RANGE[${from ?? 'MIN'},${to ?? 'MAX'}]`);
    }

    if (!params.has('query.term') && !params.has('query.cond') && !params.has('query.locn') && !params.has('filter.overallStatus')) {
      throw new AdapterError('FAILED', 'CTGOV_QUERY_REQUIRED', 'ClinicalTrials.gov 需要至少一个检索条件。');
    }

    const payload = (await this.fetchJson(`${CTGOV_API_BASE}?${params.toString()}`, ctx))!;
    const studies = Array.isArray(payload['studies']) ? payload['studies'] : [];
    const totalCount = typeof payload['totalCount'] === 'number' ? (payload['totalCount'] as number) : undefined;

    const records: RawSourceRecord[] = [];
    const warnings: string[] = [];
    if ((query.offset ?? 0) > 0) {
      warnings.push('ClinicalTrials.gov API v2 使用游标分页（pageToken），数值 offset 未跳过首页，仅返回首页结果。');
    }

    for (const item of studies) {
      if (!item || typeof item !== 'object') continue;
      try {
        records.push(parseStudy(item as Record<string, unknown>));
      } catch (error) {
        warnings.push((error as Error).message);
      }
    }

    const hasNextPage = Boolean(payload['nextPageToken']);
    const truncated = (totalCount !== undefined && totalCount > records.length) || hasNextPage;
    return {
      records,
      rowsReturned: totalCount ?? records.length,
      ...(totalCount !== undefined ? { upstreamReportedTotal: totalCount } : {}),
      recordsIncomplete: truncated,
      truncated,
      warnings,
      retrievedAt: new Date().toISOString(),
      coverage: {
        apiVersion: 'v2',
        totalCount: totalCount ?? null,
        returned: records.length,
        hasNextPage,
      },
    };
  }

  async getDetail(id: string, ctx: AdapterContext): Promise<AdapterDetailResult> {
    const raw = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id;
    const nctId = raw.trim().toUpperCase();
    if (!/^NCT\d{8}$/.test(nctId)) {
      throw new AdapterError('FAILED', 'INVALID_NCT_ID', `无效的 NCT 编号：${raw}`);
    }

    const payload = await this.fetchJson(`${CTGOV_API_BASE}/${encodeURIComponent(nctId)}?format=json`, ctx, true);
    if (!payload) {
      throw new AdapterError('NO_RESULTS', 'RECORD_NOT_FOUND', `ClinicalTrials.gov 未找到 ${nctId}。`);
    }

    const record = parseStudy(payload);
    return { record, rawFields: payload, warnings: [] };
  }

  async getEvidence(id: string, request: EvidenceRequest, ctx: AdapterContext): Promise<AdapterEvidenceResult> {
    const detail = await this.getDetail(id, ctx);
    const refs: EvidenceRef[] = [
      {
        kind: 'source_json',
        path: `ctgov:${detail.record.sourceRecordId}`,
        sourceUrl: detail.record.sourceUrl,
        excerpt: JSON.stringify(detail.rawFields ?? {}).slice(0, request.maxExcerptChars ?? 4000),
        capturedAt: new Date().toISOString(),
      },
    ];
    return { refs, warnings: [] };
  }

  async getStatus(_ctx: AdapterContext): Promise<SourceStatus> {
    return {
      sourceId: this.descriptor.id,
      label: this.descriptor.label,
      enabled: this.descriptor.enabledByDefault,
      available: true,
      state: 'SUCCESS',
      reasonCode: 'OK',
      explanation: 'ClinicalTrials.gov 官方 API v2 在线入口就绪（全球实时全量库，无需凭证）。',
      freshness: { kind: this.descriptor.freshness },
      coverage: {
        scope: this.descriptor.scope,
        zeroResultMeaning: this.descriptor.zeroResultMeaning,
        indexOrArchiveOnly: false,
      },
    };
  }
}
