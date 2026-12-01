# Changelog

All notable changes to this project will be documented in this file.

## [1.8.0] — 2026-12-01

### CLI

- Fix: save migration records under Windows-safe filenames so migrate commands no longer crash on Windows; `evaluate` still finds and orders records saved by older versions (#194)

### Migration — All providers

- Feat: add a Saved Filters tab to migration `.xlsx` reports, and record each saved filter's outcome (created, reused, skipped, or failed) as `savedFilters` in migration records and dry-run output (#196)
- Fix: fail flags whose migrated targeting depends on a saved filter that could not be migrated, instead of silently dropping that targeting; nothing is written for the flag and non-interactive runs exit 1 (#196)
  - A reused saved filter whose update fails is no longer referenced with stale targeting
  - A saved filter failure takes precedence over an unsupported-targeting skip; structural skips (such as archived flags or flags without variants) are unchanged

### Migration — LaunchDarkly

- Feat: warn when a migrated flag has a percentage rollout, since Datadog buckets subjects differently and some subjects are reassigned when the application switches SDKs (#197)
- Feat: note `evaluate` differences that come from percentage rollout bucketing rather than targeting in the results table, `.xlsx` export, and summary (#197)
- Fix: include prerequisite and environment warnings in the migration report, and report every warning for a flag instead of only the first (#197)
- Fix: fail flags that use big segments (synced segments or lists over 15,000 entries) instead of treating those segments as matching no one (#196)
- Fix: skip flags whose percentage rollouts bucket by an attribute other than the context key (#196)
- Fix: a segment read failure in one environment fails only the targeting in that environment; disabled rules no longer trigger skip checks (#196)

### Migration — Eppo

- Fix: replacing a flag migrated before Eppo-compatible bucketing keeps the old flag's distribution channel and applies the selected tag mode to its Datadog tags; interactive migrations now ask for the tag mode even when every matched flag is replaced (#193)
- Fix: fail flags whose targeting filters reference an audience without a saved filter or exclude an audience (is not in), instead of dropping or inverting the reference (#196)

### Migration — Datadog

- Fix: fail flags blocked by a saved filter, with a reason naming the saved filter, instead of skipping them (#196)

### Documentation

- Document the LaunchDarkly `bucketBy` limitation and its workaround (#197)
- Document Saved Filters report statuses and when saved filters cause a flag to fail or be skipped (#196)

## [1.7.1] — 2026-11-24

### Migration — Eppo

- Feat: offer to replace flags migrated before Eppo-compatible bucketing with new Eppo-bucketed flags, so subjects keep their Eppo assignments after cutover (#191)
  - Interactive migrations ask whether to keep Datadog bucketing (default) or replace the flags; non-interactive migrations keep Datadog bucketing unless `--replace-legacy-flags` is passed
  - Replacement archives the old flag if active, clears its targeting filters to free their keys, then creates a new flag with the same key; flags with required approvals or a restriction policy are not replaced
  - Migration reports list replacements in `replacedKeys`

### Documentation

- Clarify that only flags migrated before v1.7.0 retain Datadog bucketing (#187)

### Dependencies

- Fix: update dependencies with vulnerability patches (#183, #186)

## [1.7.0] — 2026-10-29

### CLI

- Fix: accept bare, equals, and space-separated boolean options consistently, preserving explicit `false` values and existing defaults when omitted
- Fix: honor explicit `--export` choices without prompting; omitting the option preserves the interactive export prompt and skips export in non-interactive mode

### Migration — LaunchDarkly & Eppo

- Fix: stop forcing the CLIENT distribution channel for semver targeting now that server SDKs support it; auto mode preserves existing channels and uses the Datadog default for new flags (#175)

### Migration — Eppo

- Feat: add read-only Eppo migration status reports with flag and per-environment comparisons, review warnings, and automatic `.xlsx` export through `migration-status`
- Feat: tag migrated flags with `team:<handle>` for owning Eppo teams matched to Datadog teams, with interactive mapping for unmatched teams; team tags do not grant permissions (#173)
- Feat: allow Eppo-compatible flags without defaults so unmatched subjects receive the SDK fallback value, without prompting for a default (#174)
  - Flags migrated before Eppo-compatible bucketing still require a default; existing Datadog defaults are retained because they cannot be cleared
- Fix: automatically restore archived Datadog flags during Eppo re-migration (#172)

### Documentation

- Split migration instructions into provider-specific guides and a separate post-migration guide (#168)
- Add a guide for handling large migrations, including batching, resuming, and checking migration status
- Add a guide for evaluating flags without APM or infrastructure monitoring (#170)

### Dependencies

- Fix: update dependencies and patch axios vulnerabilities
- Fix: add missing third-party dependency license attributions

## [1.6.0] — 2026-10-22

### CLI

- Feat: support custom Datadog API request headers through `DD_HTTP_HEADERS` (#157)

### Migration — Datadog

- Feat: migrate flags between Datadog organizations, including saved filters (#163)
- Feat: compare Datadog organizations with the read-only `org-diff` command and export differences to an `.xlsx` workbook (#163)

### Migration — LaunchDarkly & Eppo

- Feat: control tag synchronization with `--tag-mode`; non-interactive migrations now merge tags by default
- Fix: preserve collision-suffixed flag names during re-migration and export LaunchDarkly dry-run plans with clear create/sync labels

### Migration — LaunchDarkly

- Fix: map user identity references to Datadog's `id` attribute consistently in flag targeting, saved filters, and evaluation (#159)

### Migration — Eppo

- Feat: migrate Eppo flags with Eppo-compatible bucketing, so subjects in splits and partial rollouts keep their assignments
- Feat: migrate partial exposure as a rollout that starts immediately instead of exposing the targeting filter to everyone
- Feat: fail flags whose Eppo default Datadog can't reproduce, and refuse to overwrite Datadog flags that weren't migrated from Eppo
- Feat: ask for a default variant in interactive migrations when Eppo's production environment has none
- Fix: skip disabled Eppo targeting filters and leave deactivated variations out of splits
- Fix: set environment defaults before enabling a new flag, and sync targeting in disabled environments on re-migration
- Fix: record variant migration metadata when creating a flag
- Fix: stop serving a Datadog-chosen default to unmatched subjects in active environments where Eppo has no default; flags migrated by earlier versions fail re-migration until a default is set in Eppo

### Evaluation

- Feat: evaluate one migrated Eppo flag for many random subjects (10,000 by default) and report every subject whose Eppo and Datadog assignments differ; both platforms evaluate locally, so the subject count doesn't drive network requests
- Feat: export every flag evaluation to an .xlsx workbook with matches in green, different values in red, and one-sided assignments in yellow

## [1.5.0] — 2026-09-16

### Migration — LaunchDarkly

- Feat: add LaunchDarkly migration status report with per-environment workbook sections (#154)
- Fix: sync flag names on re-migration (#146)
- Fix: strip slashes from LaunchDarkly built-in attributes (#151)

## [1.4.0] — 2026-09-10

### Migration — Eppo & LaunchDarkly

- Feat: support one-to-many source-to-Datadog environment mappings (#130)
- Feat: choose whether re-migration merges source tags with existing Datadog tags or overwrites them (#143)
- Fix: synchronize source environments that are disabled, including during re-migration (#149)

### Migration — LaunchDarkly

- Feat: make the distribution channel configurable for migrated flags (#144)
- Fix: align migrated default variations and distribution channels with LaunchDarkly settings (#144)
- Fix: normalize LaunchDarkly SEMVER values before migration (#131)
- Fix: retain migration access when applying restrictions to migrated flags (#122)
- Fix: update targeting-filter keys after a migrated flag is renamed to resolve a conflict (#126)
- Fix: emit only the selected variant at 100% weight for single-variation targeting filters (#120)

### Permissions

- Feat: add bulk flag-permission management with team-tag syncing (#127)
- Feat: support distinct permission policies for each team in bulk permission updates (#136)
- Fix: avoid unsupported viewer-team permission policies (#137)

### CLI

- Feat: add the `bulk-enable` command for enabling flag environments in bulk (#129)
- Feat: add the `sync-tags` command for synchronizing tags on migrated flags (#133)
- Feat: use `DD_SITE` to configure the Datadog site (#132)

## [1.3.0] — 2026-07-27

### Migration — LaunchDarkly

- Feat: allow users to prefix all flags from a LaunchDarkly project at once (#111)
- Feat: resolve key conflicts before migration starts instead of mid-run (#115)
- Feat: retry flag creation with a suffixed name on 409 name conflicts (#116)
- Fix: update flag name when it matches the key and the key is renamed (#116)
- Fix: resolve variant sync failures for boolean flags and name-conflicting flags (#118)
- Fix: force `distribution_channel: CLIENT` when a flag references a semver saved filter (#113)
- Fix: force `distribution_channel: CLIENT` for SEMVER targeting; add xlsx warnings (#106)
- Fix: reserve custom key immediately; include semver/JSON-array keys in SIGINT partial save (#112)

### Export

- Feat: add environment mappings section to migration `.xlsx` (#117)
- Feat: default xlsx export prompt to Yes (#117)

### CLI

- Fix: remove `MAX_SETTLED` cap that broke rendering for migrations with more than 500 flags (#114)
- Fix: add checkmark prefix to created/synced output lines; fix progress bar counter (#109)

## [1.2.0] — 2026-07-06

### CLI

- Feat: Tab opens a multi-select advanced-filter screen (#96)

### Migration — LaunchDarkly

- Feat: tag migrated flags with the source LaunchDarkly project key as `project:<key>` (#93)
- Feat: tag migrated flags with Datadog team handles for LD teams with editor access (#94)
- Fix: show progress while downloading LD flag details (#97)
- Fix: fetch all pages of Datadog flags during the sync check, not just the first page (#97)
- Fix: treat per-flag migration failures as non-fatal so the batch continues (#97)

### Migration — Eppo

- Feat: record `migration_metadata` (`provider: 'eppo'`, `source_id`, `source_key`) on migrated Eppo flags; re-migration now resolves flags by source aliases in addition to the flag key (#97)

## [1.1.0] — 2026-06-29

### CLI

- Feat: fail early when Datadog app key is missing required permissions (#87, #89)
- Feat: sync variants and saved filters on re-migration (#88)
- Fix: use `id` attribute for LD user-key targeting instead of `key` (#90)

## [1.0.3] — 2026-06-22

### Migration — LaunchDarkly

- Feat: preserve multi-context `contextKind` through migration and evaluation (#85)
  - Non-user context attributes are now prefixed with `contextKind.` in all emitted Datadog targeting conditions (flag rules, individual context targets, segment saved-filter rules) so Datadog targeting correctly matches LaunchDarkly multi-context semantics
  - CSV test case import supports dotted `contextKind.attr` column headers; reserved kinds are validated and context keys are automatically stringified

### Evaluation — LaunchDarkly

- Feat: auto-fetch the SDK key via `LAUNCHDARKLY_API_KEY` during evaluation (#85)
  - If `LAUNCHDARKLY_API_KEY` is set, the correct server-side SDK key is fetched automatically for the selected project/environment — `LAUNCHDARKLY_SDK_KEY` is no longer required
  - Falls back to the manually supplied key when the API key is absent or the fetch fails
  - Warns when both are set but disagree, and identifies which project/environment the manual key belongs to so mismatches are easy to fix
- Feat: validate `LAUNCHDARKLY_SDK_KEY` against the migration project/environment before evaluation starts (#85)
  - Fails fast with a descriptive error naming the expected project and environment; prints the correct key when a mismatch is detected

## [1.0.2] — 2026-06-18

### Evaluate

- Fix: `yarn evaluate` would hang indefinitely on orgs with many flags (#83)
  - The Datadog feature flags list API changed its pagination parameters from `limit`/`offset` to `page[limit]`/`page[offset]`; with the old params ignored by the API, every page request returned the same first page, causing an infinite loop
  - Also adds `meta.page.total_count` as a secondary termination guard so pagination stops as soon as all flags have been fetched

## [1.0.1] — 2026-06-15

### Migration — LaunchDarkly

- Fix: fold empty segments during migration instead of creating synthetic saved filters (#80)
  - Empty segments (no rules, no included targets) match no contexts; non-negated references make the containing rule unreachable and are omitted, negated references are always true and the clause is dropped
  - Multi-segment OR clauses drop false empty-segment constants and continue using real saved filters
  - Records segment migration stats in migration output so Phase 1 outcomes are visible without re-running

### Export

- Fix: include skip reason in the `Error` column of the `.xlsx` migration export for both Eppo and LaunchDarkly (#81)
  - Also fixes a bug in the Eppo migration where the "no variants" skip case was not tracked in `skippedFlags`, causing the reason to be absent from the JSON export

## [1.0.0] — 2026-06-15

### CLI — Non-interactive / scripted mode

- Add `--interactive=false` flag that bypasses all prompts for CI and scripted usage (#77)
  - Accepts `--provider`, `--env-map`, `--feature-flag`, `--project`, `--datadog-site`, `--dry-run`, and `--export` as pure CLI arguments
  - Exits with code 1 when any per-flag migration fails, so CI callers get a non-zero status on partial failure
  - Rejects archived LaunchDarkly environments passed via `--env-map`; the error message lists only non-archived environments
  - Validates that each requested Eppo flag exists in a mapped source environment before starting
  - Omits terminal escape sequences (clear-screen) so scrollback is preserved in CI logs
  - Emits JSON output for migration results in non-interactive runs
  - Handles LaunchDarkly cross-project key conflicts non-interactively
- Replace `--no-export` with `--export=<bool>` (default: `false`) so scripted runs only write an `.xlsx` when explicitly opted in (#77)

### CLI — Credential handling

- Replace interactive API/SDK key prompts with environment variables (#76)
  - Required for migration: `DD_API_KEY`, `DD_APP_KEY`, and `EPPO_API_KEY` or `LAUNCHDARKLY_API_KEY`
  - Required for evaluation: `DD_API_KEY`, `DD_APP_KEY`, `DD_CLIENT_TOKEN`, and `EPPO_SDK_KEY` or `LAUNCHDARKLY_SDK_KEY`
  - Missing variables are reported to stderr with the full list of missing names and exit code 1
  - `datadogSite` preference continues to be saved and loaded from `~/.dd-flag-migration/config.json`
  - Removes the `--use-saved-keys` flag from the evaluate command
  - Adds `--datadog-site` as a CLI option for the evaluate command
  - Prints a reminder after evaluation when any test case differs, noting that SDK keys are scoped to a single environment

## [0.3.0] — 2026-06-08

### UX — Large migrations

- Show a real-time progress bar during migrations (#70)
  - ETA is calculated from a 20-flag sliding window and displayed as whole minutes or "< 1 min"
- Save a partial migration file when the user interrupts a migration with Ctrl+C (#70)
  - The file is written before exit if at least one flag was already processed; `success` is set to `false` to distinguish interrupted files from complete ones
- Add a tab toggle in the flag selection screen to hide flags already migrated to Datadog (#70)
  - The filter line shows how many flags are hidden; the toggle only appears when previously-migrated flags are present

### Migration — Eppo

- Fix: skip allocations with `percent_exposure: 0` (passthrough allocations) (#73)
  - Zero-exposure allocations are never served to users in Eppo; the migration now omits them instead of emitting a "Targeting all traffic" targeting rule with the raw variant weights
- Fix: correctly set `default_variant_key` per environment on sync (#74)
  - `default_variant_key` is now resolved independently per Datadog environment and written via the allocations-sync endpoint; environments with split or unresolvable defaults retain their targeting rule
  - Removes the spurious "Default / Targeting all traffic" targeting rule that appeared in the Datadog flag UI after re-migration
- Fix: use slugified variant name as the Datadog variant key for Eppo JSON flags (#71)
  - Eppo JSON flags can store the full JSON payload as `variant_key`, which exceeds Datadog's 200-byte limit; the migration now uses a lowercase slugified form of the variation name as the key
- Fix: wrap JSON array variant values in `{"value": [...]}` before submission (#72)
  - Datadog requires JSON variant values to be objects; array-typed JSON variants from Eppo are now wrapped automatically

### Migration — LaunchDarkly

- Fix: wrap JSON array variant values in `{"value": [...]}` before submission (#72)

## [0.2.1] — 2026-05-28

### Migration — Eppo

- Fix default variant mapping for Eppo flags whose only allocation is a pure default (`is_default: true` with no targeting rules) (#67)
  - These allocations are now translated to `default_variant_key` on the Datadog flag instead of a "Targeting all traffic" targeting rule, matching Eppo's intended evaluation semantics
  - Re-migration (sync) also sets `default_variant_key` and forces a PUT to clear any stale catch-all targeting rules left by previous migrations
  - Flags with conflicting default variants across environments fall back to the previous targeting-rule behavior
  - Extraction aborts and falls back when any environment's default cannot be unambiguously resolved (split weights or unknown variation ID)

### CLI

- Add `--version` / `-V` flag that prints the installed tool version and exits
- Document global options (`-V`/`--version`, `-h`/`--help`) in help output

## [0.2.0] — 2026-05-27

### Migration — Eppo

- Migrate Eppo audiences as Datadog saved filters using condition fingerprinting (#64)
  - Audiences are discovered by hashing allocation targeting rules into stable fingerprints (the Eppo flags API inlines audience conditions without exposing audience IDs)
  - Matching rules are replaced with `saved_filter_id` references; duplicates within one allocation are deduplicated
  - Audience migration runs as Phase 1, before flag migration
- Translate Eppo semver targeting conditions to `SEMVER_*` Datadog operators (#61)
  - `LT`/`LTE`/`GT`/`GTE` conditions on valid semver values now emit `SEMVER_LT`/`SEMVER_LTE`/`SEMVER_GT`/`SEMVER_GTE` instead of numeric operators
  - Flags with semver targeting automatically set `distribution_channel: CLIENT` as required by the Datadog API
- Sync Eppo `tag_names` to Datadog flag tags on create and re-migration (#62)
  - Tags are now synced on re-migration even when no targeting changes are detected
  - Tag sync replaces rather than merges, so removed tags propagate correctly

### Reliability

- Rate-limit handling for Eppo and Datadog APIs (#63)
  - Eppo flag fetch now paginates via `offset`/`limit` with progress surfaced in the loading spinner
  - Eppo client retries `429` responses with exponential backoff
  - Datadog client reads `x-ratelimit-remaining` and `x-ratelimit-reset` headers; proactively pauses requests when remaining drops to 5 or below, and retries `429` responses using the reset header delay

## [0.1.1] — 2026-05-19

### CLI

- Prompt for Application key before API key to match the order of the help text shown above the prompts
- Auto-select the first available DD_ENV query during evaluation instead of prompting the user to choose

### Requirements

- Require Node.js >=18

## [0.1.0] — 2026-05-11

First public release.

### Migration — Eppo

- Migrate Eppo flags to Datadog via interactive CLI
- Map variation types (`BOOLEAN`, `INTEGER`, `NUMERIC`, `JSON`, `STRING`)
- Translate targeting filters and targeting rules from Eppo allocations
- Enable flags in the Datadog environments that correspond to active Eppo environments
- Skip flags of unsupported types (`BANDIT`, `LAYER`)

### Migration — LaunchDarkly

- Migrate LaunchDarkly flags to Datadog via interactive CLI
- Map flag types (`boolean`, multivariate) to Datadog value types (`BOOLEAN`, `STRING`, `NUMERIC`, `JSON`)
- Convert individual user targets into `ONE_OF` targeting conditions on the `key` attribute
- Translate targeting rule clauses: `in`, `contains`, `startsWith`, `endsWith`, `matches`, numeric comparisons (`lt`, `lte`, `gt`, `gte`), and semver comparisons (`semVerEqual`, `semVerLessThan`, `semVerGreaterThan`, `semVerLessThanOrEqual`, `semVerGreaterThanOrEqual`)
- Support negated operators (De Morgan's law inversion for comparison operators; `NOT_ONE_OF`, `NOT_MATCHES`)
- Convert percentage rollouts from LaunchDarkly's 100,000-weight scale to Datadog's 0–100 scale
- Create a fallthrough (default) targeting filter per environment
- Enable flags in Datadog environments where the flag was enabled (`on: true`) in LaunchDarkly
- Set `distribution_channel: CLIENT` for flags with semver targeting conditions
- Sync targeting for flags that already exist in Datadog when new environments are added
- Detect and skip archived flags
- Detect progressive rollouts via the releases API and skip flags with rollouts still in progress
- Warn on flags with prerequisites (migrated but prerequisites are not enforced in Datadog)
- Skip flags that use unsupported date-based operators (`before`, `after`)

#### Segment migration (Phase 1)

- Discover all LD segments referenced by selected flags and migrate them as Datadog saved filters
- Non-negated `segmentMatch` clauses → OR fan-out targeting rules (one rule per segment)
- Negated `segmentMatch` clauses → AND-combined saved filter conditions (all segments required)
- Cap fan-out at 100 combinations; skip the flag if exceeded

#### Cross-project conflict resolution

- Detect flag key conflicts between LaunchDarkly projects migrating into the same Datadog organization
- Offer skip or prefix options for conflicting flags; prefix is applied to the Datadog flag key

#### Team-based access control (RBAC)

- Walk LaunchDarkly custom roles and team assignments to identify teams with edit access to the project
- Translate those teams to Datadog restriction policies on migrated flags
- Interactively resolve team key mismatches between LaunchDarkly and Datadog
- Migrate LaunchDarkly flag tags to Datadog

### Evaluation

- Compare flag evaluations side-by-side between Eppo and Datadog using source SDK and Datadog CDN
- Auto-generate test cases from each flag's targeting rules
- Import custom test cases from a CSV file
- Display results in a table with match/mismatch highlighting

### CLI

- Interactive provider selection (Eppo, LaunchDarkly)
- Credential prompts with server-side validation; credentials saved to `~/.dd-flag-migration/config.json`
- Dry run mode (`--dry-run`) writes all API requests to a timestamped JSON file without creating flags
- Multi-site support (`datadogSite` config key) for EU, US3, US5, AP1 regions
- Export migration results to `.xlsx`
- Supply chain security via `@lavamoat/allow-scripts` (all dependency install scripts blocked by default)
