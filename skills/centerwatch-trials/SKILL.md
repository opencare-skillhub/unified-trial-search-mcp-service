---
name: centerwatch-trials
description: Query CenterWatch Clinical Trial Listing Service (CTLS) via the zero-dependency centerwatch-cli Python tool for geo-distance facility search, pre-split inclusion/exclusion criteria, condition taxonomy, and WCG featured trials.
---

# CenterWatch Clinical Trials CLI (`centerwatch-trials`)

Use this skill when the user wants to search or inspect clinical trials on **CenterWatch** (`centerwatch.com/clinical-trials/listings`), especially for:
- **Geo-distance facility search** (`--lat`, `--lon`, `--distance`)
- **Pre-split eligibility criteria** (`inclusion_criteria` / `exclusion_criteria` in `detail`)
- **Normalized CenterWatch condition taxonomy** (e.g., `condition_id=35` for pancreatic cancer)
- **WCG featured trials** (`--featured-only`)

## Data Coverage & Boundaries (Read Before Reporting)
- CenterWatch CTLS mirrors ClinicalTrials.gov (~617,912 trials; **99.996% carry an `nct_id`**).
- It does **not** replace Chinese clinical trial registries (`ChiCTR` / `ChinaDrugTrials`). For comprehensive multi-registry search (including China registries), use `unified-trial-mcp` (`unified-trial-search` skill).
- Requests are rate-limited serially (`--delay 0.5` default) and capped at `--max-pages 5` per invocation. Never attempt bulk scraping.

## Commands

Run from `tools/centerwatch-cli` (or standalone `/Users/qinxiaoqiang/Downloads/centerwatch-cli`, or with `PYTHONPATH=tools/centerwatch-cli`):

```bash
# 1. Search by condition ID (e.g. 35 = Pancreatic Cancer), actively recruiting
PYTHONPATH=tools/centerwatch-cli python3 -m centerwatch_cli search \
  --condition-id 35 --recruiting --size 10 --format md

# 2. Search by condition slug/name + phase + country
PYTHONPATH=tools/centerwatch-cli python3 -m centerwatch_cli search \
  --condition pancreatic-cancer --phase 2 3 --country China --format json

# 3. Search by keyword + geo-distance
PYTHONPATH=tools/centerwatch-cli python3 -m centerwatch_cli search \
  --query "KRAS" --lat 31.2304 --lon 121.4737 --distance 100km --format md

# 4. Get full 29-field trial detail (inclusion/exclusion criteria, facilities, contact)
PYTHONPATH=tools/centerwatch-cli python3 -m centerwatch_cli detail NCT05547074 --format md

# 5. Lookup condition IDs, therapeutic areas, or autocomplete suggestions
PYTHONPATH=tools/centerwatch-cli python3 -m centerwatch_cli conditions --filter pancreatic
PYTHONPATH=tools/centerwatch-cli python3 -m centerwatch_cli areas
PYTHONPATH=tools/centerwatch-cli python3 -m centerwatch_cli suggest "gemcitabine"
```
