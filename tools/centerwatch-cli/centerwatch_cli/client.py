"""CenterWatch CTLS JSON API client (Python 3.10+ stdlib only)."""

from __future__ import annotations

import http.client
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable

BASE_URL = "https://www.centerwatch.com/api-ctls/trials"
DEFAULT_TIMEOUT_SEC = 20.0


def _parse_default_delay() -> float:
    raw = os.environ.get("CENTERWATCH_DELAY_SEC", "0.5")
    try:
        return max(0.0, float(raw))
    except ValueError:
        return 0.5


DEFAULT_DELAY_SEC = _parse_default_delay()
MAX_PAGES_CAP = 5
MAX_RETRIES = 3

DEFAULT_SOURCE_FIELDS = [
    "ctls_id",
    "nct_id",
    "protocol_id",
    "brief_title",
    "overall_status",
    "phase",
    "lead_sponsor",
    "start_date",
    "completion_date",
    "last_update_posted",
    "featured_trial",
    "virtual_trial",
    "accepts_healthy_volunteers",
    "gender",
    "min_age_type",
    "max_age_type",
    "enrollment",
    "ctls_conditions",
    "conditions",
    "interventions",
    "facilities",
    "study_external_url",
]

SEARCH_FIELDS = [
    "brief_title^4",
    "ctls_conditions.condition_name^9",
    "conditions.condition_name^8",
    "interventions.intervention_name^7",
    "lead_sponsor^2",
    "ctls_id",
    "nct_id",
    "protocol_id",
    "secondary_ids",
]

PHASE_COMBINATIONS: dict[str, list[str]] = {
    "1": ["1/2"],
    "2": ["1/2", "2/3"],
    "3": ["2/3", "3/4"],
    "4": ["3/4"],
}


class CenterWatchError(RuntimeError):
    """Raised when the CenterWatch API returns an error or invalid response."""

    def __init__(self, message: str, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


@dataclass
class SearchParams:
    """Parameters for CenterWatch CTLS trial search."""

    query: str | None = None
    condition_id: int | str | None = None
    phases: list[str] = field(default_factory=list)
    actively_recruiting: bool = False
    min_age: int | None = None
    max_age: int | None = None
    gender: str | None = None
    accepts_healthy_volunteers: bool | None = None
    remote: bool | None = None
    on_site: bool | None = None
    sponsors: list[str] = field(default_factory=list)
    country: str | None = None
    state: str | None = None
    city: str | None = None
    lat: float | None = None
    lon: float | None = None
    distance: str | None = None
    featured_only: bool = False
    page: int = 1
    size: int = 10
    max_pages: int = 1


def build_search_body(params: SearchParams) -> dict[str, Any]:
    """Build the Elasticsearch-style POST /search request body."""
    page = max(1, params.page)
    size = max(1, min(params.size, 50))
    offset = (page - 1) * size

    filters: list[dict[str, Any]] = []

    if params.condition_id is not None:
        cid: int | str = params.condition_id
        if isinstance(cid, str) and cid.isdigit():
            cid = int(cid)
        filters.append({"term": {"ctls_conditions.condition_id": cid}})

    if params.actively_recruiting:
        filters.append({"bool": {"must": [{"match": {"overall_status": "Active - Recruiting"}}]}})

    if params.phases:
        expanded: list[str] = []
        seen: set[str] = set()
        for raw_p in params.phases:
            p = str(raw_p).strip().removeprefix("Phase ").removeprefix("phase ")
            if p and p not in seen:
                seen.add(p)
                expanded.append(p)
            for combo in PHASE_COMBINATIONS.get(p, []):
                if combo not in seen:
                    seen.add(combo)
                    expanded.append(combo)
        if expanded:
            filters.append({"bool": {"should": [{"match": {"phase": {"query": p}}} for p in expanded]}})

    if params.min_age is not None:
        filters.append(
            {
                "bool": {
                    "should": [
                        {"range": {"min_age": {"lte": params.min_age}}},
                        {"bool": {"must_not": {"exists": {"field": "min_age"}}}},
                    ]
                }
            }
        )

    if params.max_age is not None:
        filters.append(
            {
                "bool": {
                    "should": [
                        {"bool": {"must_not": {"exists": {"field": "max_age"}}}},
                        {"range": {"max_age": {"gte": params.max_age}}},
                    ]
                }
            }
        )

    if params.gender:
        g = params.gender.strip().capitalize()
        filters.append(
            {
                "bool": {
                    "should": [
                        {"match": {"gender": {"query": "All"}}},
                        {"match": {"gender": {"query": g}}},
                    ]
                }
            }
        )

    if params.accepts_healthy_volunteers is not None:
        filters.append({"bool": {"must": [{"match": {"accepts_healthy_volunteers": params.accepts_healthy_volunteers}}]}})

    if params.remote is True and params.on_site is not True:
        filters.append({"term": {"virtual_trial": True}})
    elif params.on_site is True and params.remote is not True:
        filters.append({"term": {"virtual_trial": False}})

    if params.sponsors:
        filters.append(
            {
                "bool": {
                    "should": [{"match_phrase": {"lead_sponsor": s}} for s in params.sponsors if s.strip()]
                }
            }
        )

    facility_terms: list[dict[str, Any]] = []
    if params.city:
        facility_terms.append({"term": {"facilities.city": params.city.strip().lower()}})
    if params.state:
        facility_terms.append({"term": {"facilities.state": params.state.strip().lower()}})
    if params.country:
        facility_terms.append({"term": {"facilities.country": params.country.strip().lower()}})
    if facility_terms:
        filters.append({"nested": {"path": "facilities", "query": {"bool": {"filter": facility_terms}}}})

    if params.lat is not None and params.lon is not None and params.distance:
        filters.append(
            {
                "nested": {
                    "path": "facilities",
                    "query": {
                        "geo_distance": {
                            "distance": params.distance,
                            "facilities.coordinates": {"lat": params.lat, "lon": params.lon},
                        }
                    },
                    "inner_hits": {
                        "sort": [
                            {
                                "_geo_distance": {
                                    "facilities.coordinates": {"lat": params.lat, "lon": params.lon},
                                    "order": "asc",
                                    "unit": "mi",
                                    "mode": "min",
                                    "distance_type": "arc",
                                    "ignore_unmapped": True,
                                }
                            }
                        ]
                    },
                }
            }
        )

    if params.featured_only:
        filters.append({"term": {"featured_trial": True}})

    must_clause: dict[str, Any] = (
        {"multi_match": {"query": params.query.strip(), "type": "phrase", "fields": SEARCH_FIELDS}}
        if params.query and params.query.strip()
        else {"match_all": {}}
    )

    bool_query: dict[str, Any] = {"must": must_clause}
    if filters:
        bool_query["filter"] = filters

    return {
        "from": offset,
        "size": size,
        "track_total_hits": True,
        "_source": DEFAULT_SOURCE_FIELDS,
        "query": {"bool": bool_query},
    }


class CenterWatchClient:
    """Polite, serial HTTP client for CenterWatch CTLS JSON endpoints."""

    def __init__(
        self,
        *,
        base_url: str = BASE_URL,
        timeout_sec: float = DEFAULT_TIMEOUT_SEC,
        delay_sec: float = DEFAULT_DELAY_SEC,
        opener: Callable[..., Any] | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout_sec = timeout_sec
        self.delay_sec = max(0.0, delay_sec)
        self._opener = opener or urllib.request.urlopen
        self._sleep = sleep_fn
        self._last_request_at = 0.0

    def _throttle(self) -> None:
        if self.delay_sec <= 0:
            return
        elapsed = time.monotonic() - self._last_request_at
        if self._last_request_at > 0 and elapsed < self.delay_sec:
            self._sleep(self.delay_sec - elapsed)

    def _request_json(
        self,
        method: str,
        path: str,
        payload: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        url = f"{self.base_url}/{path.lstrip('/')}"
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {
            "Accept": "application/json",
            "User-Agent": "centerwatch-cli/0.1.0 (clinical-trial-research)",
            "Origin": "https://www.centerwatch.com",
            "Referer": "https://www.centerwatch.com/clinical-trials/listings",
        }
        if data is not None:
            headers["Content-Type"] = "application/json"

        last_err: Exception | None = None
        for attempt in range(MAX_RETRIES + 1):
            self._throttle()
            req = urllib.request.Request(url, data=data, headers=headers, method=method)
            self._last_request_at = time.monotonic()
            try:
                with self._opener(req, timeout=self.timeout_sec) as resp:
                    raw = resp.read().decode("utf-8")
                    parsed = json.loads(raw)
                    if not isinstance(parsed, dict):
                        raise CenterWatchError(f"Expected JSON object from CenterWatch {url}")
                    return parsed
            except urllib.error.HTTPError as exc:
                last_err = exc
                if exc.code in (429, 500, 502, 503, 504) and attempt < MAX_RETRIES:
                    backoff = max(self.delay_sec, 0.5) * (2**attempt)
                    self._sleep(backoff)
                    continue
                body = ""
                try:
                    body = exc.read().decode("utf-8", errors="ignore")[:240]
                except Exception:
                    pass
                raise CenterWatchError(
                    f"CenterWatch HTTP {exc.code} on {method} {url}: {body or exc.reason}",
                    status_code=exc.code,
                ) from exc
            except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException) as exc:
                last_err = exc
                if attempt < MAX_RETRIES:
                    self._sleep(max(self.delay_sec, 0.5) * (2**attempt))
                    continue
                reason = getattr(exc, "reason", None) or str(exc)
                raise CenterWatchError(f"CenterWatch network error on {method} {url}: {reason}") from exc
            except json.JSONDecodeError as exc:
                raise CenterWatchError(f"Invalid JSON from CenterWatch {url}: {exc}") from exc

        raise CenterWatchError(f"CenterWatch request failed after retries: {last_err}")

    def search(self, params: SearchParams) -> dict[str, Any]:
        """Execute a bounded search (capped at MAX_PAGES_CAP pages)."""
        start_page = max(1, params.page)
        effective_size = max(1, min(params.size, 50))
        pages_to_fetch = max(1, min(params.max_pages, MAX_PAGES_CAP))
        all_results: list[dict[str, Any]] = []
        total_results = 0
        pages_fetched = 0
        truncated_by_cap = params.max_pages > MAX_PAGES_CAP

        for offset_page in range(pages_to_fetch):
            current_page = start_page + offset_page
            page_params = SearchParams(**{**params.__dict__, "page": current_page, "size": effective_size})
            body = build_search_body(page_params)
            raw = self._request_json("POST", "search", body)
            hits_obj = raw.get("hits", {})
            total_obj = hits_obj.get("total", {})
            total_results = int(total_obj.get("value", 0)) if isinstance(total_obj, dict) else int(total_obj or 0)
            hits = hits_obj.get("hits", [])
            pages_fetched += 1
            for hit in hits:
                src = dict(hit.get("_source", {}))
                if "inner_hits" in hit:
                    src["inner_hits"] = hit["inner_hits"]
                all_results.append(src)
            if not hits or current_page * effective_size >= total_results:
                break

        return {
            "source": "centerwatch_ctls",
            "overlap_notice": "CenterWatch CTLS mirrors ClinicalTrials.gov (~99.996% carry nct_id); does not replace ChiCTR/CDE.",
            "total_results": total_results,
            "returned": len(all_results),
            "page": start_page,
            "pages_fetched": pages_fetched,
            "truncated": len(all_results) < total_results,
            "cap_applied": truncated_by_cap,
            "results": all_results,
        }

    def get_detail(self, trial_id: str) -> dict[str, Any]:
        """Fetch full structured record by NCT ID or CTLS ID."""
        clean = urllib.parse.quote(trial_id.strip(), safe="")
        if not clean:
            raise CenterWatchError("trial_id must not be empty")
        raw = self._request_json("GET", clean)
        source = raw.get("_source")
        if not isinstance(source, dict):
            raise CenterWatchError(f"Record {trial_id} did not contain _source payload")
        return source

    def list_conditions(self, filter_text: str | None = None, size: int = 5000) -> list[dict[str, Any]]:
        """List CenterWatch condition taxonomy entries."""
        raw = self._request_json(
            "POST",
            "conditions",
            {
                "from": 0,
                "size": min(max(1, size), 5000),
                "_source": ["condition_id", "condition_name", "condition_slug"],
                "query": {"match_all": {}},
                "collapse": {"field": "condition_id"},
                "sort": [{"condition_name": {"order": "asc"}}],
            },
        )
        items = [h.get("_source", {}) for h in raw.get("hits", {}).get("hits", [])]
        if filter_text and filter_text.strip():
            needle = filter_text.strip().lower()
            items = [
                item
                for item in items
                if needle in str(item.get("condition_name", "")).lower()
                or needle in str(item.get("condition_slug", "")).lower()
            ]
        return items

    def resolve_condition_id(self, name_or_slug: str) -> int | str:
        """Resolve a condition slug/name (e.g. 'pancreatic-cancer') to condition_id."""
        needle = name_or_slug.strip().lower()
        if needle.isdigit():
            return int(needle)
        conditions = self.list_conditions(filter_text=needle)
        for item in conditions:
            if str(item.get("condition_slug", "")).lower() == needle or str(item.get("condition_name", "")).lower() == needle:
                cid = item.get("condition_id")
                return int(cid) if str(cid).isdigit() else str(cid)
        if len(conditions) == 1:
            cid = conditions[0].get("condition_id")
            return int(cid) if str(cid).isdigit() else str(cid)
        if not conditions:
            raise CenterWatchError(f"No CenterWatch condition matched '{name_or_slug}'")
        sample = ", ".join(f"{c.get('condition_id')}:{c.get('condition_slug')}" for c in conditions[:5])
        raise CenterWatchError(f"Multiple conditions matched '{name_or_slug}': {sample}. Pass --condition-id.")

    def list_areas(self) -> list[dict[str, Any]]:
        """List CenterWatch therapeutic areas."""
        raw = self._request_json(
            "POST",
            "therapeutic-areas",
            {
                "from": 0,
                "size": 200,
                "_source": ["area_id", "area_name", "area_slug"],
                "query": {"match_all": {}},
                "collapse": {"field": "area_id"},
                "sort": [{"area_name": {"order": "asc"}}],
            },
        )
        return [h.get("_source", {}) for h in raw.get("hits", {}).get("hits", [])]

    def suggest(self, prefix: str) -> dict[str, list[str]]:
        """Fetch autocomplete suggestions for conditions, interventions, and sponsors."""
        raw = self._request_json(
            "POST",
            "suggest",
            {
                "suggest": {
                    "condition-suggest": {
                        "prefix": prefix,
                        "completion": {"field": "ctls_conditions.condition_name.ahead", "skip_duplicates": True, "size": 6},
                    },
                    "interventions-suggest": {
                        "prefix": prefix,
                        "completion": {"field": "interventions.intervention_name.ahead", "skip_duplicates": True, "size": 6},
                    },
                    "sponsor-suggest": {
                        "prefix": prefix,
                        "completion": {"field": "lead_sponsor.ahead", "skip_duplicates": True, "size": 6},
                    },
                }
            },
        )
        suggest_obj = raw.get("suggest", {})
        out: dict[str, list[str]] = {}
        for key in ("condition-suggest", "interventions-suggest", "sponsor-suggest"):
            entries = suggest_obj.get(key, [])
            opts: list[str] = []
            for entry in entries:
                for opt in entry.get("options", []):
                    text = opt.get("text")
                    if text:
                        opts.append(text)
            out[key] = opts
        return out
