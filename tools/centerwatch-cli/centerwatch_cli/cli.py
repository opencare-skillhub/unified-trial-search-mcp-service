"""Argparse CLI for CenterWatch CTLS JSON API."""

from __future__ import annotations

import argparse
import sys
from typing import Sequence

from .client import CenterWatchClient, CenterWatchError, DEFAULT_DELAY_SEC, SearchParams
from .formatters import format_detail_output, format_list_output, format_search_output


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="centerwatch-cli",
        description="Query CenterWatch CTLS clinical trials via its JSON API.",
    )
    parser.add_argument("--delay", type=float, default=DEFAULT_DELAY_SEC, help="Polite delay between requests (sec).")
    sub = parser.add_subparsers(dest="command", required=True)

    # search
    sp = sub.add_parser("search", help="Search CenterWatch clinical trials.")
    sp.add_argument("--query", "-q", help="Free-text phrase query (title/condition/intervention/sponsor/NCT).")
    sp.add_argument("--condition-id", type=int, help="Numeric CenterWatch condition_id (e.g. 35 for pancreatic cancer).")
    sp.add_argument("--condition", help="Condition slug or name (resolved via /conditions, e.g. pancreatic-cancer).")
    sp.add_argument("--phase", nargs="+", default=[], help="Trial phase(s): 1 2 3 4.")
    sp.add_argument("--recruiting", action="store_true", help="Filter to Active - Recruiting trials only.")
    sp.add_argument("--min-age", type=int, help="Minimum patient age.")
    sp.add_argument("--max-age", type=int, help="Maximum patient age.")
    sp.add_argument("--gender", choices=["male", "female", "Male", "Female"], help="Gender eligibility.")
    sp.add_argument("--healthy-volunteers", action="store_true", help="Accepts healthy volunteers.")
    sp.add_argument("--remote", action="store_true", help="Remote / virtual trials only.")
    sp.add_argument("--on-site", action="store_true", help="On-site trials only.")
    sp.add_argument("--sponsor", action="append", default=[], help="Lead sponsor filter (repeatable).")
    sp.add_argument("--country", help="Facility country (e.g. China, United States).")
    sp.add_argument("--state", help="Facility state/province.")
    sp.add_argument("--city", help="Facility city.")
    sp.add_argument("--lat", type=float, help="Latitude for geo-distance search.")
    sp.add_argument("--lon", type=float, help="Longitude for geo-distance search.")
    sp.add_argument("--distance", help="Geo-distance radius, e.g. 50mi or 100km.")
    sp.add_argument("--featured-only", action="store_true", help="WCG featured trials only.")
    sp.add_argument("--page", type=int, default=1, help="Start page (1-based).")
    sp.add_argument("--size", type=int, default=10, help="Results per page (1-50).")
    sp.add_argument("--max-pages", type=int, default=1, help="Max pages to fetch (hard capped at 5).")
    sp.add_argument("--format", choices=["md", "json", "csv"], default="md", help="Output format.")

    # detail
    dp = sub.add_parser("detail", help="Get full trial detail by NCT or CTLS ID.")
    dp.add_argument("trial_id", help="Trial ID, e.g. NCT05547074.")
    dp.add_argument("--format", choices=["md", "json", "csv"], default="md", help="Output format.")

    # conditions
    cp = sub.add_parser("conditions", help="List CenterWatch condition IDs and slugs.")
    cp.add_argument("--filter", help="Case-insensitive substring filter.")
    cp.add_argument("--limit", type=int, default=50, help="Max rows to print.")
    cp.add_argument("--format", choices=["md", "json", "csv"], default="md", help="Output format.")

    # areas
    ap = sub.add_parser("areas", help="List CenterWatch therapeutic areas.")
    ap.add_argument("--format", choices=["md", "json", "csv"], default="md", help="Output format.")

    # suggest
    gp = sub.add_parser("suggest", help="Autocomplete suggestions for condition/intervention/sponsor.")
    gp.add_argument("prefix", help="Prefix string to complete.")
    gp.add_argument("--format", choices=["md", "json"], default="md", help="Output format.")

    return parser


def main(argv: Sequence[str] | None = None, *, client: CenterWatchClient | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    cw = client or CenterWatchClient(delay_sec=args.delay)

    try:
        if args.command == "search":
            condition_id: int | str | None = args.condition_id
            if condition_id is None and args.condition:
                condition_id = cw.resolve_condition_id(args.condition)
            params = SearchParams(
                query=args.query,
                condition_id=condition_id,
                phases=args.phase,
                actively_recruiting=args.recruiting,
                min_age=args.min_age,
                max_age=args.max_age,
                gender=args.gender,
                accepts_healthy_volunteers=True if args.healthy_volunteers else None,
                remote=True if args.remote else None,
                on_site=True if args.on_site else None,
                sponsors=args.sponsor,
                country=args.country,
                state=args.state,
                city=args.city,
                lat=args.lat,
                lon=args.lon,
                distance=args.distance,
                featured_only=args.featured_only,
                page=args.page,
                size=args.size,
                max_pages=args.max_pages,
            )
            res = cw.search(params)
            print(format_search_output(res, args.format))
            return 0

        if args.command == "detail":
            detail = cw.get_detail(args.trial_id)
            print(format_detail_output(detail, args.format))
            return 0

        if args.command == "conditions":
            items = cw.list_conditions(filter_text=args.filter)[: args.limit]
            print(format_list_output(items, args.format, ["condition_id", "condition_name", "condition_slug"]))
            return 0

        if args.command == "areas":
            items = cw.list_areas()
            print(format_list_output(items, args.format, ["area_id", "area_name", "area_slug"]))
            return 0

        if args.command == "suggest":
            out = cw.suggest(args.prefix)
            print(format_list_output(out, args.format))
            return 0
    except CenterWatchError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    return 0
