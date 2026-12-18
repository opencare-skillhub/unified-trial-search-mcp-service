# centerwatch-cli

Zero-dependency Python CLI and library for querying [CenterWatch Clinical Trial Listing Service (CTLS)](https://www.centerwatch.com/clinical-trials/listings) via its `/api-ctls/trials` JSON API.

## Features
- **Zero external dependencies**: Python 3.10+ standard library only (`urllib.request`, `json`, `argparse`, `csv`). No Playwright/browser needed.
- **Rich filtering**: keyword (`multi_match`), `condition_id` or `--condition <slug/name>`, trial phase (1–4 including combined `1/2`, `2/3`, `3/4`), actively recruiting, age range, gender, healthy volunteers, remote/on-site (`virtual_trial`), sponsor, country/state/city, geo-distance (`--lat`, `--lon`, `--distance`), and WCG `featured_only`.
- **Structured detail**: `detail <NCT_OR_CTLS_ID>` returns 29 structured fields including split `inclusion_criteria`, `exclusion_criteria`, `arm_groups`, `facilities` (with coordinates), `overall_contact`, and `last_update_posted`.
- **Polite rate-limiting & guardrails**: Serial requests with configurable delay (`--delay`, default `0.5s`), 429/5xx exponential backoff, and hard page cap (`max_pages <= 5`, no bulk scraping).

## Data Coverage Note
CenterWatch CTLS mirrors ClinicalTrials.gov (~617,912 trials; **99.996% carry an `nct_id`**). Its primary value-add over raw CT.gov is **geo-distance facility search**, **pre-split inclusion/exclusion criteria**, **normalized condition taxonomy**, and **WCG featured trials**. It does **not** replace Chinese registries (ChiCTR / ChinaDrugTrials).

## Usage

```bash
# Search pancreatic cancer (condition_id=35), actively recruiting
python3 -m centerwatch_cli search --condition-id 35 --recruiting --size 10 --format md

# Resolve condition by slug/name and filter by phase & country
python3 -m centerwatch_cli search --condition pancreatic-cancer --phase 2 3 --country China --format json

# Geo-distance search (within 50 miles of Boston)
python3 -m centerwatch_cli search --query "pancreatic" --lat 42.3601 --lon -71.0589 --distance 50mi

# Get single trial detail
python3 -m centerwatch_cli detail NCT05547074 --format md

# List conditions / therapeutic areas / autocomplete suggestions
python3 -m centerwatch_cli conditions --filter pancreatic
python3 -m centerwatch_cli areas
python3 -m centerwatch_cli suggest "gemcitabine"
```

## Testing

```bash
python3 -m unittest discover -s tests -v
```
