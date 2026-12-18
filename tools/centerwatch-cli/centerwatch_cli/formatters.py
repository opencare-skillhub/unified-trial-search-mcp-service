"""Output formatters (JSON, Markdown, CSV) for CenterWatch CLI."""

from __future__ import annotations

import csv
import io
import json
from typing import Any


def format_search_output(result: dict[str, Any], fmt: str) -> str:
    """Format search response as json, md, or csv."""
    if fmt == "json":
        return json.dumps(result, indent=2, ensure_ascii=False)

    rows = result.get("results", [])
    if fmt == "csv":
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(
            [
                "nct_id",
                "ctls_id",
                "brief_title",
                "overall_status",
                "phase",
                "lead_sponsor",
                "start_date",
                "last_update_posted",
                "countries",
            ]
        )
        for r in rows:
            countries = sorted({str(f.get("country", "")).strip() for f in (r.get("facilities") or []) if f.get("country")})
            writer.writerow(
                [
                    r.get("nct_id", ""),
                    r.get("ctls_id", ""),
                    r.get("brief_title", ""),
                    r.get("overall_status", ""),
                    r.get("phase", ""),
                    r.get("lead_sponsor", ""),
                    r.get("start_date", ""),
                    r.get("last_update_posted", ""),
                    "; ".join(countries),
                ]
            )
        return buf.getvalue().rstrip("\n")

    # Markdown
    lines = [
        f"### CenterWatch CTLS Search Results ({result.get('returned', 0)} / {result.get('total_results', 0)} total)",
        "",
        f"> **Note**: {result.get('overlap_notice', '')}",
        "",
    ]
    if not rows:
        lines.append("_No matching trials returned._")
        return "\n".join(lines)

    lines.extend(
        [
            "| NCT / CTLS ID | Title | Status | Phase | Sponsor | Updated |",
            "|---|---|---|---|---|---|",
        ]
    )
    for r in rows:
        tid = r.get("nct_id") or r.get("ctls_id") or "-"
        title = str(r.get("brief_title", "-")).replace("|", "\\|")
        status = str(r.get("overall_status", "-")).replace("|", "\\|")
        phase = str(r.get("phase", "-")).replace("|", "\\|")
        sponsor = str(r.get("lead_sponsor", "-")).replace("|", "\\|")
        updated = str(r.get("last_update_posted", "-"))
        lines.append(f"| `{tid}` | {title} | {status} | {phase} | {sponsor} | {updated} |")

    if result.get("truncated"):
        lines.append("")
        lines.append(
            f"_Showing {result.get('returned')} of {result.get('total_results')} hits "
            f"(page {result.get('page')}, pages_fetched={result.get('pages_fetched')})._"
        )
    return "\n".join(lines)


def format_detail_output(detail: dict[str, Any], fmt: str) -> str:
    """Format single trial detail as json, md, or csv."""
    if fmt == "json":
        return json.dumps(detail, indent=2, ensure_ascii=False)

    if fmt == "csv":
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(["field", "value"])
        for k, v in detail.items():
            val = json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else str(v)
            writer.writerow([k, val])
        return buf.getvalue().rstrip("\n")

    tid = detail.get("nct_id") or detail.get("ctls_id") or "-"
    lines = [
        f"## {tid}: {detail.get('brief_title', '-')}",
        "",
        f"- **Status**: {detail.get('overall_status', '-')}",
        f"- **Phase**: {detail.get('phase', '-')}",
        f"- **Lead Sponsor**: {detail.get('lead_sponsor', '-')}",
        f"- **Protocol ID**: {detail.get('protocol_id', '-')}",
        f"- **Enrollment**: {detail.get('enrollment', '-')}",
        f"- **Dates**: start `{detail.get('start_date', '-')}`, completion `{detail.get('completion_date', '-')}`, last_update `{detail.get('last_update_posted', '-')}`",
        f"- **Eligibility**: gender `{detail.get('gender', '-')}`, min_age `{detail.get('min_age_type', '-')}`, max_age `{detail.get('max_age_type', '-')}`, healthy_volunteers `{detail.get('accepts_healthy_volunteers', '-')}`",
    ]
    if detail.get("summary"):
        lines.extend(["", "### Summary", str(detail["summary"]).strip()])
    if detail.get("inclusion_criteria"):
        lines.extend(["", "### Inclusion Criteria", str(detail["inclusion_criteria"]).strip()])
    if detail.get("exclusion_criteria"):
        lines.extend(["", "### Exclusion Criteria", str(detail["exclusion_criteria"]).strip()])

    facilities = detail.get("facilities") or []
    if facilities:
        lines.extend(["", f"### Facilities ({len(facilities)} sites, showing up to 10)"])
        for f in facilities[:10]:
            loc = ", ".join(p for p in [f.get("city"), f.get("state"), f.get("country")] if p)
            lines.append(f"- {f.get('name', '-')} ({loc}) — {f.get('status', '-')}")
    return "\n".join(lines)


def format_list_output(items: Any, fmt: str, columns: list[str] | None = None) -> str:
    """Format taxonomy/suggest output."""
    if fmt == "json":
        return json.dumps(items, indent=2, ensure_ascii=False)
    if isinstance(items, dict):
        lines = []
        for k, vals in items.items():
            lines.append(f"### {k}")
            for v in vals:
                lines.append(f"- {v}")
        return "\n".join(lines)
    if fmt == "csv":
        buf = io.StringIO()
        writer = csv.writer(buf)
        cols = columns or (list(items[0].keys()) if items else [])
        writer.writerow(cols)
        for item in items:
            writer.writerow([item.get(c, "") for c in cols])
        return buf.getvalue().rstrip("\n")
    cols = columns or (list(items[0].keys()) if items else [])
    if not items:
        return "_No entries found._"
    lines = ["| " + " | ".join(cols) + " |", "|" + "|".join(["---"] * len(cols)) + "|"]
    for item in items:
        lines.append("| " + " | ".join(str(item.get(c, "")).replace("|", "\\|") for c in cols) + " |")
    return "\n".join(lines)
