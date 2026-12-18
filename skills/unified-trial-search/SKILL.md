---
name: unified-trial-search
description: Unified clinical trial search orchestration across global (ClinicalTrials.gov API v2, WHO ICTRP, Veeva CTV), Chinese (ChiCTR online/offline, ChinaDrugTrials/CDE with PI info, multi-cancer 2026 snapshots), and CenterWatch geo-distance/eligibility CLI. Enforce honest terminal-state and data-cutoff reporting.
---

# Unified Clinical Trial Search (`unified-trial-search`)

Use this skill whenever the user asks to search, screen, verify, or compare clinical trials across global or Chinese registries.

## 1. Routing Decision Tree

1. **Primary Multi-Registry Search -> `unified-trial-mcp` MCP**
   Call `search_trials` first. It fans out across all 8 registered channels and deduplicates by confirmed registration identity (`NCT`, `ChiCTR`, `CTR`):
   - **Global live & aggregated**: `ctgov` (ClinicalTrials.gov official API v2), `ictrp` (WHO ICTRP), `ctv` (Veeva CTV local FTS)
   - **China live & controlled**: `chictr_online` (ChiCTR), `chinadrugtrials` (CDE with investigator/PI details)
   - **Offline curated archives**: `chictr_pancreatic_archive`, `xyb_chinadrugtrials_archive`, `research_cancer_snapshots` (cervical, colorectal, esophageal, gastric, ovarian 2026 snapshots)
   - Use `get_trial_detail` and `get_record_evidence` for single-record inspection and raw evidence.

2. **Geo-Distance, Split Eligibility, or WCG Featured Trials -> `centerwatch-trials` Skill**
   When the user needs:
   - Site proximity filtering (`--lat`, `--lon`, `--distance`)
   - Pre-split `inclusion_criteria` / `exclusion_criteria` or normalized CenterWatch `condition_id`
   - WCG `featured_trial` listings
   Use the `centerwatch-trials` Python CLI (`tools/centerwatch-cli/` or standalone `/Users/qinxiaoqiang/Downloads/centerwatch-cli/`). Remember: CenterWatch mirrors CT.gov (~99.996% carry `nct_id`) and does **not** replace ChiCTR or ChinaDrugTrials.

3. **Bulk CDE Scraping / New Keyword Archive -> `china-drug-trials-skills`**
   Only when the user explicitly wants to build a new offline CDE keyword package or download bulk Word/HTML records.

## 2. Mandatory Honest-Reporting Rules

Never collapse an unqueried, failed, or bounded source into "no trials exist":
- **Only `SUCCESS` and `NO_RESULTS` mean the source was actually queried.**
- Always surface non-queried/degraded states (`NEEDS_SETUP`, `NOT_ENABLED`, `NOT_QUERIED`, `TIMEOUT`, `CHALLENGE_REQUIRED`, `RATE_LIMITED`, `DENIED`, `FAILED`) with their `reasonCode` and `fixHint`.
- Always report `freshness.dataCutoff` for offline archives (`chictr_pancreatic_archive`, `xyb_chinadrugtrials_archive`, `research_cancer_snapshots`), `isLowerBound: true` for `ictrp`, and `truncated: true` when pagination is capped.

## 3. Diagnostics & Recovery

If any source reports `NEEDS_SETUP`, `DENIED`, or `CHALLENGE_REQUIRED`:
1. Call `get_source_status` (or run `unified-trial-mcp doctor`).
2. Surface the exact `fixHint` (e.g., `configure --cookie-from-entry-page`, `configure --chictr-corpus ...`, `configure --research-snapshots ...`). Never attempt to bypass CAPTCHAs, WAFs, or login gates.
