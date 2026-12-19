/**
 * ClinicalTrials.gov Official REST API v2 adapter.
 *
 * Queries https://clinicaltrials.gov/api/v2/studies directly without scraping
 * or credentials. Supports:
 *  - Trimmed field sets (`list` / `screening` / `full`) for fast pagination
 *  - Continuous `pageToken` cursor pagination (`pageCursor` -> `nextCursor`)
 *  - `LastUpdatePostDate` incremental window (`updatedFrom` / `updatedTo`)
 *  - Greater China `isChina` (`China` / `Hong Kong` / `Taiwan` / `Macau` / `Macao`)
 *  - 3-way basket trial recall (`cond` ∪ `term` ∪ `EligibilityCriteria/ArmGroupDescription/BriefSummary`)
 *  - Official NCT alias redirect tracking in `getDetail`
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
  type TrialSite,
} from '../core/types.js';
import { getDescriptor } from '../core/registry.js';
import {
  GREATER_CHINA_QUERY_COUNTRIES,
  hasGreaterChinaLocation,
  hasPositiveEligibilityMatch,
  splitEligibilityCriteria,
} from '../core/normalizer.js';

const CTGOV_API_BASE = 'https://clinicaltrials.gov/api/v2/studies';
const MAX_PAGE_SIZE = 200;
const MAX_AUTO_PAGES = 10;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const CTGOV_LIST_FIELDS = [
  'NCTId',
  'BriefTitle',
  'OfficialTitle',
  'Acronym',
  'Condition',
  'InterventionName',
  'InterventionType',
  'OverallStatus',
  'Phase',
  'LastUpdatePostDate',
  'StudyFirstPostDate',
  'StartDate',
  'CompletionDate',
  'OrgStudyId',
  'SecondaryId',
  'LeadSponsorName',
  'LocationCountry',
  'StudyType',
] as const;

export const CTGOV_SCREENING_FIELDS = [
  ...CTGOV_LIST_FIELDS,
  'ArmGroupDescription',
  'BriefSummary',
  'EligibilityCriteria',
  'HealthyVolunteers',
  'LocationFacility',
  'LocationCity',
  'LocationState',
  'LocationStatus',
  'LocationGeoPoint',
] as const;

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

function escapeEssieQuoted(value: string): string {
  return value.replace(/"/g, '').trim();
}

const BASKET_SYNONYM_GROUPS: Array<{ test: RegExp; terms: string[]; patterns: RegExp[] }> = [
  {
    test: /^(?:pancrea(?:tic|s)(?:\s+(?:cancer|duct(?:al)?(?:\s+adenocarcinoma)?|adenocarcinoma|carcinoma|neoplasm|tumor|tumour))?|PDAC|pNET|PanNET)$/i,
    terms: [
      'PDAC',
      'pancreatic ductal',
      'pancreatic duct adenocarcinoma',
      'pancreatic cancer',
      'pancreatic adenocarcinoma',
      'pancreatic carcinoma',
      'pancreatic neuroendocrine',
      'pancreatic acinar',
      'pancreas cancer',
      'pNET',
      'PanNET',
    ],
    patterns: [
      /(?<![a-z])PDACs?(?![a-z])/i,
      /(?<![a-z])(?:pNETs?|PanNETs?)(?![a-z])/i,
      /pancrea(?:tic|s)[ -]+(?:\w+[ -]+){0,2}(?:adeno)?carcinoma/i,
      /pancrea(?:tic|s)[ -]+(?:\w+[ -]+){0,2}(?:cancer|neoplasm|tumo[u]?r|malignanc(?:y|ies))/i,
      /(?:duct(?:al)?[ -]+adenocarcinoma|adenocarcinoma|carcinoma|cancer|neoplasm)\s+of\s+(?:the\s+)?pancreas/i,
    ],
  },
];

function expandBasketAnchor(anchor: string): {
  condExpr: string;
  termExpr: string;
  areaTerms: string[];
  matchPatterns: RegExp[];
} {
  const trimmed = anchor.trim();
  const group = BASKET_SYNONYM_GROUPS.find((g) => g.test.test(trimmed));
  if (group) {
    const quotedTerms = group.terms.map((t) => (/\s/.test(t) ? `"${escapeEssieQuoted(t)}"` : escapeEssieQuoted(t)));
    const expr = quotedTerms.join(' OR ');
    return {
      condExpr: expr,
      termExpr: expr,
      areaTerms: quotedTerms,
      matchPatterns: group.patterns,
    };
  }
  const parts = trimmed
    .split(/\s+OR\s+/i)
    .map((p) => p.replace(/^\(|\)$/g, '').trim())
    .filter(Boolean);
  const terms = (parts.length ? parts : [trimmed]).map((p) => {
    const clean = escapeEssieQuoted(p);
    return /\s/.test(clean) ? `"${clean}"` : clean;
  });
  const patterns = (parts.length ? parts : [trimmed]).map(
    (p) => new RegExp(escapeEssieQuoted(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'),
  );
  return {
    condExpr: trimmed,
    termExpr: trimmed,
    areaTerms: terms,
    matchPatterns: patterns,
  };
}

interface BasketCursor {
  v: 1;
  c: string | null;
  t: string | null;
  a: string | null;
}

function decodeBasketCursor(raw: string | undefined): BasketCursor | undefined {
  if (!raw) return undefined;
  if (!raw.startsWith('b1:')) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(raw.slice(3), 'base64url').toString('utf8')) as Partial<BasketCursor>;
    if (parsed && parsed.v === 1) {
      return {
        v: 1,
        c: typeof parsed.c === 'string' ? parsed.c : null,
        t: typeof parsed.t === 'string' ? parsed.t : null,
        a: typeof parsed.a === 'string' ? parsed.a : null,
      };
    }
  } catch {
    // Ignore invalid cursor and restart from page 1.
  }
  return undefined;
}

function encodeBasketCursor(cursor: BasketCursor): string | undefined {
  if (!cursor.c && !cursor.t && !cursor.a) return undefined;
  return 'b1:' + Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function validateDateRange(fromRaw: string | undefined, toRaw: string | undefined, label: string): { from?: string; to?: string } {
  const from = fromRaw?.trim();
  const to = toRaw?.trim();
  if (from && !DATE_RE.test(from)) {
    throw new AdapterError('FAILED', 'INVALID_DATE_RANGE', `${label} 起始日期格式无效（${from}），请使用 YYYY-MM-DD。`);
  }
  if (to && !DATE_RE.test(to)) {
    throw new AdapterError('FAILED', 'INVALID_DATE_RANGE', `${label} 结束日期格式无效（${to}），请使用 YYYY-MM-DD。`);
  }
  return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

function parseStudy(study: Record<string, unknown>): RawSourceRecord {
  const ps = (study['protocolSection'] ?? {}) as Record<string, unknown>;
  const idMod = (ps['identificationModule'] ?? {}) as Record<string, unknown>;
  const statusMod = (ps['statusModule'] ?? {}) as Record<string, unknown>;
  const descMod = (ps['descriptionModule'] ?? {}) as Record<string, unknown>;
  const condMod = (ps['conditionsModule'] ?? {}) as Record<string, unknown>;
  const designMod = (ps['designModule'] ?? {}) as Record<string, unknown>;
  const armsMod = (ps['armsInterventionsModule'] ?? {}) as Record<string, unknown>;
  const eligMod = (ps['eligibilityModule'] ?? {}) as Record<string, unknown>;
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

  const protocolNumbers: string[] = [];
  const orgStudyId = asString((idMod['orgStudyIdInfo'] as Record<string, unknown> | undefined)?.['id']);
  if (orgStudyId) protocolNumbers.push(orgStudyId);
  const secondaryInfos = Array.isArray(idMod['secondaryIdInfos']) ? idMod['secondaryIdInfos'] : [];
  for (const info of secondaryInfos) {
    if (info && typeof info === 'object') {
      const sid = asString((info as Record<string, unknown>)['id']);
      if (sid && !protocolNumbers.includes(sid)) protocolNumbers.push(sid);
    }
  }
  if (protocolNumbers.length) record.protocolNumbers = protocolNumbers;

  const briefSummary = asString(descMod['briefSummary']);
  if (briefSummary) record.briefSummary = briefSummary;

  const conditions = asStringArray(condMod['conditions']);
  if (conditions) record.conditionOrDisease = conditions;

  const rawInterventions = Array.isArray(armsMod['interventions']) ? armsMod['interventions'] : [];
  const interventions = rawInterventions
    .map((item) => (item && typeof item === 'object' ? asString((item as Record<string, unknown>)['name']) : undefined))
    .filter((v): v is string => Boolean(v));
  if (interventions.length) record.interventions = interventions;

  const rawArmGroups = Array.isArray(armsMod['armGroups']) ? armsMod['armGroups'] : [];
  const armDescriptions = rawArmGroups
    .map((item) => (item && typeof item === 'object' ? asString((item as Record<string, unknown>)['description']) : undefined))
    .filter((v): v is string => Boolean(v));
  if (armDescriptions.length) record.armGroupDescriptions = armDescriptions;

  const eligText = asString(eligMod['eligibilityCriteria']);
  if (eligText) {
    record.eligibilityCriteria = eligText;
    const split = splitEligibilityCriteria(eligText);
    if (split.inclusion) record.inclusionCriteria = split.inclusion;
    if (split.exclusion) record.exclusionCriteria = split.exclusion;
  }
  if (typeof eligMod['healthyVolunteers'] === 'boolean') {
    record.acceptsHealthyVolunteers = eligMod['healthyVolunteers'];
  }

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
  if (countries.length) {
    record.countries = countries;
    record.isChina = hasGreaterChinaLocation(countries);
  }

  const sites: TrialSite[] = [];
  for (const loc of rawLocations) {
    if (!loc || typeof loc !== 'object') continue;
    const obj = loc as Record<string, unknown>;
    const name = asString(obj['facility']);
    const city = asString(obj['city']);
    const state = asString(obj['state']);
    const country = asString(obj['country']);
    const status = asString(obj['status']);
    const geo = obj['geoPoint'] as Record<string, unknown> | undefined;
    const lat = typeof geo?.['lat'] === 'number' ? (geo['lat'] as number) : undefined;
    const lon = typeof geo?.['lon'] === 'number' ? (geo['lon'] as number) : undefined;
    if (name || city || country) {
      sites.push({
        ...(name ? { name } : {}),
        ...(city ? { city } : {}),
        ...(state ? { state } : {}),
        ...(country ? { country } : {}),
        ...(status ? { status } : {}),
        ...(lat !== undefined && lon !== undefined ? { lat, lon } : {}),
      });
    }
  }
  if (sites.length) record.sites = sites;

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
  private readonly pageDelayMs: number;

  constructor(options?: { fetchImpl?: typeof fetch; pageDelayMs?: number }) {
    this.descriptor = getDescriptor('ctgov');
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.pageDelayMs = options?.pageDelayMs ?? 300;
  }

  private async delay(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0 || signal.aborted) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      const onAbort = () => {
        clearTimeout(t);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async fetchJson(url: string, ctx: AdapterContext, allow404 = false): Promise<Record<string, unknown> | undefined> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        signal: ctx.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'unified-trial-mcp/0.5.0',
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

  private buildBaseParams(
    query: CanonicalQuery,
    pageSize: number,
    options?: { overrideCond?: string; overrideTerm?: string; extraAdvanced?: string; includeCountTotal?: boolean },
  ): URLSearchParams {
    const params = new URLSearchParams();
    params.set('format', 'json');
    if (options?.includeCountTotal !== false) params.set('countTotal', 'true');
    params.set('pageSize', String(Math.max(1, Math.min(pageSize, MAX_PAGE_SIZE))));

    if (query.fieldSet === 'list') {
      params.set('fields', CTGOV_LIST_FIELDS.join(','));
    } else if (query.fieldSet === 'screening') {
      params.set('fields', CTGOV_SCREENING_FIELDS.join(','));
    }

    const termParts: string[] = [];
    if (options?.overrideTerm !== undefined) {
      if (options.overrideTerm.trim()) termParts.push(options.overrideTerm.trim());
    } else {
      if (query.keyword?.trim()) termParts.push(query.keyword.trim());
      if (query.keywords?.length) termParts.push(...query.keywords.map((k) => k.trim()).filter(Boolean));
      if (query.terms?.trim()) termParts.push(query.terms.trim());
    }
    if (query.phase?.length) {
      const phases = query.phase.map((p) => p.trim()).filter(Boolean);
      if (phases.length === 1) termParts.push(phases[0]!);
      else if (phases.length > 1) termParts.push(`(${phases.join(' OR ')})`);
    }
    if (termParts.length) params.set('query.term', termParts.join(' '));

    const cond = options?.overrideCond !== undefined ? options.overrideCond.trim() : query.condition?.trim();
    if (cond) params.set('query.cond', cond);

    const advancedClauses: string[] = [];
    if (query.country?.trim()) {
      params.set('query.locn', query.country.trim());
    } else if (query.isChina === true) {
      const locList = GREATER_CHINA_QUERY_COUNTRIES.map((c) => `"${c}"`).join(' OR ');
      advancedClauses.push(`AREA[LocationCountry](${locList})`);
    }

    if (query.status?.length) {
      params.set('filter.overallStatus', query.status.map(mapStatusToken).join(','));
    }

    if (query.startDateFrom || query.startDateTo) {
      const { from, to } = validateDateRange(query.startDateFrom, query.startDateTo, 'startDate');
      advancedClauses.push(`AREA[StartDate]RANGE[${from ?? 'MIN'},${to ?? 'MAX'}]`);
    }

    if (query.updatedFrom || query.updatedTo) {
      const { from, to } = validateDateRange(query.updatedFrom, query.updatedTo, 'updatedDate');
      advancedClauses.push(`AREA[LastUpdatePostDate]RANGE[${from ?? 'MIN'},${to ?? 'MAX'}]`);
    }

    if (options?.extraAdvanced) {
      advancedClauses.push(options.extraAdvanced);
    }

    if (advancedClauses.length) {
      params.set('filter.advanced', advancedClauses.join(' AND '));
    }

    return params;
  }

  private async fetchPaginated(
    baseParams: URLSearchParams,
    targetLimit: number,
    initialCursor: string | undefined,
    ctx: AdapterContext,
  ): Promise<{
    records: RawSourceRecord[];
    totalCount?: number;
    nextCursor?: string;
    pagesFetched: number;
    warnings: string[];
  }> {
    const records: RawSourceRecord[] = [];
    const warnings: string[] = [];
    let totalCount: number | undefined;
    let cursor = initialCursor?.trim() || undefined;
    let pagesFetched = 0;

    while (records.length < targetLimit && pagesFetched < MAX_AUTO_PAGES) {
      if (pagesFetched > 0) await this.delay(this.pageDelayMs, ctx.signal);
      const remaining = targetLimit - records.length;
      const pageParams = new URLSearchParams(baseParams);
      pageParams.set('pageSize', String(Math.min(remaining, MAX_PAGE_SIZE)));
      if (cursor) {
        pageParams.set('pageToken', cursor);
        // Subsequent pages do not need totalCount recalculated.
        pageParams.delete('countTotal');
      }

      const payload = (await this.fetchJson(`${CTGOV_API_BASE}?${pageParams.toString()}`, ctx))!;
      pagesFetched += 1;
      if (totalCount === undefined && typeof payload['totalCount'] === 'number') {
        totalCount = payload['totalCount'] as number;
      }

      const studies = Array.isArray(payload['studies']) ? payload['studies'] : [];
      for (const item of studies) {
        if (!item || typeof item !== 'object') continue;
        try {
          records.push(parseStudy(item as Record<string, unknown>));
        } catch (error) {
          warnings.push((error as Error).message);
        }
      }

      cursor = asString(payload['nextPageToken']);
      if (!cursor || studies.length === 0) break;
    }

    return {
      records: records.slice(0, targetLimit),
      ...(totalCount !== undefined ? { totalCount } : {}),
      ...(cursor ? { nextCursor: cursor } : {}),
      pagesFetched,
      warnings,
    };
  }

  async search(query: CanonicalQuery, ctx: AdapterContext): Promise<AdapterSearchResult> {
    const targetLimit = Math.max(1, Math.min(query.limit ?? 20, this.descriptor.maxResults));
    const warnings: string[] = [];
    if ((query.offset ?? 0) > 0 && !query.pageCursor) {
      warnings.push('ClinicalTrials.gov API v2 使用游标分页（pageCursor），数值 offset 未跳过首页，请传入上一页返回的 nextCursor。');
    }

    if (query.basketRecall) {
      return this.searchBasketRecall(query, targetLimit, warnings, ctx);
    }

    const baseParams = this.buildBaseParams(query, targetLimit);
    if (
      !baseParams.has('query.term') &&
      !baseParams.has('query.cond') &&
      !baseParams.has('query.locn') &&
      !baseParams.has('filter.overallStatus') &&
      !baseParams.has('filter.advanced')
    ) {
      throw new AdapterError('FAILED', 'CTGOV_QUERY_REQUIRED', 'ClinicalTrials.gov 需要至少一个检索条件。');
    }

    const fetched = await this.fetchPaginated(baseParams, targetLimit, query.pageCursor, ctx);
    warnings.push(...fetched.warnings);

    const hasNextPage = Boolean(fetched.nextCursor);
    const truncated = (fetched.totalCount !== undefined && fetched.totalCount > fetched.records.length) || hasNextPage;
    return {
      records: fetched.records,
      rowsReturned: fetched.records.length,
      ...(fetched.totalCount !== undefined ? { upstreamReportedTotal: fetched.totalCount } : {}),
      recordsIncomplete: truncated,
      truncated,
      ...(fetched.nextCursor ? { nextCursor: fetched.nextCursor } : {}),
      warnings,
      retrievedAt: new Date().toISOString(),
      coverage: {
        apiVersion: 'v2',
        fieldSet: query.fieldSet ?? 'full',
        pagesFetched: fetched.pagesFetched,
        totalCount: fetched.totalCount ?? null,
        returned: fetched.records.length,
        hasNextPage,
        ...(fetched.nextCursor ? { nextCursor: fetched.nextCursor } : {}),
      },
    };
  }

  /**
   * 3-way basket trial recall: merges `query.cond` ∪ `query.term` ∪
   * `AREA[EligibilityCriteria / ArmGroupDescription / BriefSummary]`, deduplicating
   * by NCT ID and guarding Path 3 against exclusion-only mentions.
   */
  private async searchBasketRecall(
    query: CanonicalQuery,
    targetLimit: number,
    initialWarnings: string[],
    ctx: AdapterContext,
  ): Promise<AdapterSearchResult> {
    const anchor = query.condition?.trim() || query.keyword?.trim() || query.keywords?.join(' ').trim() || query.terms?.trim();
    if (!anchor) {
      throw new AdapterError('FAILED', 'CTGOV_QUERY_REQUIRED', '篮子召回模式需要 condition 或 keyword。');
    }

    const requestedFieldSet = query.fieldSet ?? 'screening';
    // Path 1 & 2 honor caller's fieldSet; Path 3 ALWAYS requests at least `screening`
    // so eligibility/armGroup/briefSummary are present for exclusion-only filtering.
    const path12Query: CanonicalQuery = { ...query, fieldSet: requestedFieldSet };
    const areaQuery: CanonicalQuery = {
      ...query,
      fieldSet: requestedFieldSet === 'full' ? 'full' : 'screening',
    };

    const expanded = expandBasketAnchor(anchor);
    const orTerms = expanded.areaTerms.join(' OR ');
    const areaExpr = `(AREA[EligibilityCriteria](${orTerms}) OR AREA[ArmGroupDescription](${orTerms}) OR AREA[BriefSummary](${orTerms}))`;

    const condParams = this.buildBaseParams(path12Query, targetLimit, { overrideCond: expanded.condExpr, overrideTerm: '' });
    const termParams = this.buildBaseParams(path12Query, targetLimit, { overrideCond: '', overrideTerm: expanded.termExpr });
    const areaParams = this.buildBaseParams(areaQuery, targetLimit, {
      overrideCond: '',
      overrideTerm: '',
      extraAdvanced: areaExpr,
    });

    const inCursor = decodeBasketCursor(query.pageCursor);
    const emptyPage: {
      records: RawSourceRecord[];
      totalCount?: number;
      nextCursor?: string;
      pagesFetched: number;
      warnings: string[];
    } = { records: [], pagesFetched: 0, warnings: [] };
    const [condRes, termRes, areaRes] = await Promise.all([
      inCursor && inCursor.c === null ? Promise.resolve(emptyPage) : this.fetchPaginated(condParams, targetLimit, inCursor?.c ?? undefined, ctx),
      inCursor && inCursor.t === null ? Promise.resolve(emptyPage) : this.fetchPaginated(termParams, targetLimit, inCursor?.t ?? undefined, ctx),
      inCursor && inCursor.a === null ? Promise.resolve(emptyPage) : this.fetchPaginated(areaParams, targetLimit, inCursor?.a ?? undefined, ctx),
    ]);

    const warnings = [...initialWarnings, ...condRes.warnings, ...termRes.warnings, ...areaRes.warnings];
    const seen = new Map<string, RawSourceRecord>();
    for (const r of [...condRes.records, ...termRes.records]) {
      if (!seen.has(r.sourceRecordId)) seen.set(r.sourceRecordId, r);
    }

    let filteredExclusionOnly = 0;
    for (const r of areaRes.records) {
      if (seen.has(r.sourceRecordId)) continue;
      // Guard against studies where the term only appears in Exclusion Criteria.
      const positiveArmOrSummary =
        (r.armGroupDescriptions ?? []).some((d) => expanded.matchPatterns.some((re) => re.test(d))) ||
        Boolean(r.briefSummary && expanded.matchPatterns.some((re) => re.test(r.briefSummary!)));
      const positiveElig = r.eligibilityCriteria
        ? hasPositiveEligibilityMatch(r.eligibilityCriteria, expanded.matchPatterns)
        : false;
      if (positiveArmOrSummary || positiveElig) {
        seen.set(r.sourceRecordId, r);
      } else {
        filteredExclusionOnly += 1;
      }
    }

    if (filteredExclusionOnly > 0) {
      warnings.push(`三路篮子召回已过滤 ${filteredExclusionOnly} 条仅在排除/否定语境中提及检索词的记录。`);
    }

    const allMerged = Array.from(seen.values());
    const nextCursor = encodeBasketCursor({
      v: 1,
      c: condRes.nextCursor ?? null,
      t: termRes.nextCursor ?? null,
      a: areaRes.nextCursor ?? null,
    });
    const pathMaxTotal = Math.max(
      condRes.totalCount ?? 0,
      termRes.totalCount ?? 0,
      areaRes.totalCount ?? 0,
      allMerged.length,
    );
    const anyMore = Boolean(nextCursor);
    return {
      records: allMerged,
      rowsReturned: allMerged.length,
      // Lower bound across the 3 paths (never falsely under-reports below the largest single path).
      upstreamReportedTotal: pathMaxTotal,
      recordsIncomplete: anyMore,
      truncated: anyMore,
      ...(nextCursor ? { nextCursor } : {}),
      warnings,
      retrievedAt: new Date().toISOString(),
      coverage: {
        apiVersion: 'v2',
        fieldSet: requestedFieldSet,
        areaFieldSet: areaQuery.fieldSet,
        basketRecall: true,
        basketRecallPaths: {
          condCount: condRes.records.length,
          condTotal: condRes.totalCount ?? null,
          termCount: termRes.records.length,
          termTotal: termRes.totalCount ?? null,
          areaCount: areaRes.records.length,
          areaTotal: areaRes.totalCount ?? null,
          filteredExclusionOnly,
          unionCount: allMerged.length,
          lowerBoundTotal: pathMaxTotal,
        },
        returned: allMerged.length,
        hasNextPage: anyMore,
        ...(nextCursor ? { nextCursor } : {}),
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
    const warnings: string[] = [];
    if (record.sourceRecordId.toUpperCase() !== nctId) {
      record.aliases = [nctId];
      warnings.push(`ClinicalTrials.gov 发生官方别名重定向：请求 ${nctId}，权威主登记号为 ${record.sourceRecordId}。`);
    }
    return { record, rawFields: payload, warnings };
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
    return { refs, warnings: detail.warnings ?? [] };
  }

  async getStatus(_ctx: AdapterContext): Promise<SourceStatus> {
    return {
      sourceId: this.descriptor.id,
      label: this.descriptor.label,
      enabled: this.descriptor.enabledByDefault,
      available: true,
      state: 'SUCCESS',
      reasonCode: 'OK',
      explanation: 'ClinicalTrials.gov 官方 API v2 在线入口就绪（支持双字段集、游标分页、更新日增量与大中华口径）。',
      freshness: { kind: this.descriptor.freshness },
      coverage: {
        scope: this.descriptor.scope,
        zeroResultMeaning: this.descriptor.zeroResultMeaning,
        indexOrArchiveOnly: false,
      },
    };
  }
}
