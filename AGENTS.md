# Agent guidelines

Guidance for future changes to dd-flag-migration.

## Customer-facing terminology

Use the term "targeting filters" or "targeting" instead of "allocations" in customer-facing text.

Don't use "split" as a noun in customer-facing text (READMEs, CLI output, reports, and failure or skip reasons); customers don't know the term. Say "percentage rollout", or describe the behavior, such as "variation weights" or "a targeting filter that serves more than one variation". The verb is fine ("splits traffic by `visitor_id`"). Code identifiers, comments, and API fields such as `splits` may keep the name.

## README changes

These rules apply to `README.md` and to the guides, such as `README-LaunchDarkly.md`.

- Write in [ASD-STE100](https://www.asd-ste100.org/) Simplified Technical English. Use short sentences, active voice, and one instruction per sentence.
- Be concise. Write only what the reader needs to do the task or to understand the result.
- Do not explain what the CLI already shows. For example, do not explain hotkeys, filtering, or prompts.
- Do not explain failure or skip reasons that the migration report already gives.
- Keep information that the CLI gives only after it writes to Datadog, such as destructive side effects. Scripted runs have no prompts, so readers must learn this from the guide.
- Exception: mention **Ctrl+A** in flag selection steps. Most users want to select all flags, and the happy path should show how. Also mention **Ctrl+C** where you tell readers how to stop a migration, because the tool saves partial results only then.
- Exception: keep the "Unsupported features" section of each guide. Readers must know before they migrate which flags the tool skips, fails, or changes. Give each feature a short list item or table row: the feature and what the tool does with it. Do not explain edge cases or precedence rules there.
- Do not write long paragraphs about edge cases. Mention an edge case in one sentence only if the CLI gives no clear feedback about it.
- Put provider-specific details in the guide for that provider, not in `README.md`.

Bad example: a paragraph that lists each condition that causes a flag with a Skipped or Failed saved filter to fail. The flag results already give the reason for each flag. Write one sentence at most, for example: "A flag fails if the targeting that the tool writes needs a saved filter that the tool could not migrate."

## CLI boolean options

All CLI boolean options must preserve three states at the parsing layer (`boolean | undefined`):

- Omitted → `undefined` (not specified).
- Bare option (for example, `--export`) → `true`.
- `--export=false` or `--export false` → `false`.
- `--export=true` or `--export true` → `true`.

Apply defaults in the consuming command with `??`, not `||`, so explicit `false` is never mistaken for omission. Preserve existing omitted-option behavior: `--interactive` resolves to `true`; `--dry-run`, `--show-table`, and `--use-latest-migration` resolve to `false`. An omitted `--export` keeps the command's existing export prompt where applicable (no export in non-interactive mode); explicit `true` exports without prompting and explicit `false` skips without prompting. Use `shouldExportResults` in `src/helpers/export.ts` to resolve those export choices.

Use the shared parsers in `src/helpers/boolean-args.ts` instead of checking only for an option's presence. A bare boolean must not consume the following option. Reject invalid explicit boolean values, and cover omitted, bare, equals, and space-separated forms, plus command defaults and prompt behavior, in tests.

## API specifications

Use these specifications as the source of truth when working on the API integrations:

- [Datadog Feature Flag API](https://github.com/DataDog/datadog-api-spec/blob/master/spec/v2/feature_flags.yaml)
- [LaunchDarkly API](https://app.launchdarkly.com/api/v2/openapi.json)
- [Eppo API](https://eppo.cloud/api/docs-json)

## API authentication

Never commit API keys or tokens. DD_SITE is fine to store locally for convenience, but otherwise do not save credentials.

Use the following for authentication when building new scripts that require API integrations:

- **Datadog:** Set `DD_API_KEY`, `DD_APP_KEY`, and `DD_SITE` (the Datadog site host, such as `datadoghq.com` or `us5.datadoghq.com`). Requests send the keys as the `dd-api-key` and `dd-application-key` headers. `scripts/get-datadog-flag.sh` requires `DD_SITE`. For the CLI, an explicit `--datadog-site` takes precedence over `DD_SITE`; interactive prompts may also use the saved site preference when neither is provided.
- **LaunchDarkly:** Set `LAUNCHDARKLY_API_KEY`. The scripts send it directly in the `Authorization` header to `https://app.launchdarkly.com`.
- **Datadog → Datadog:** `yarn migrate` with the Datadog provider and `yarn org-diff` read two orgs from `SOURCE_DD_API_KEY`, `SOURCE_DD_APP_KEY`, `SOURCE_DD_SITE`, `TARGET_DD_API_KEY`, `TARGET_DD_APP_KEY`, and `TARGET_DD_SITE` (all required) instead of `DD_API_KEY` / `DD_APP_KEY` / `DD_SITE`. `DD_BASE_URL` and `DD_HTTP_HEADERS` are rejected for these commands because they would apply to both orgs.
- **Eppo:** `yarn migrate` requires `EPPO_API_KEY` when Eppo is selected as the source provider (alongside the Datadog keys). The migration client sends it in the `x-eppo-token` header to `https://eppo.cloud`. The standalone `scripts/eppo-raw.sh` helper currently reads `eppoApiKey` from `$HOME/.dd-flag-migration/config.json` and uses the same header.

## Committing and Opening PRs

Use [Conventional Commits](https://www.conventionalcommits.org/) for every commit message and PR title. Prefix the summary with a type followed by a colon and a space, e.g. `feat: `, `fix: `, `chore: `, `docs: `, `refactor: `, `test: `, `ci: `, `build: `, `perf: `.

- Commit messages: `feat: add Eppo audience sync to re-migration path`
- PR titles: same prefix on the PR title, e.g. `fix: preserve variant UUID on source-side rename`

## Re-migration sync contract

Customers typically run their source platform (LaunchDarkly, Eppo, or another Datadog org) and Datadog in parallel for weeks-to-months while migrating the code that evaluates flags. During this dual-run window the **source platform is the source of truth** — customers continue to edit flags there. The migration tool's job on re-migration is to make Datadog match.

When adding or changing what gets synced, classify each field into one of these tiers and follow the contract for that tier:

### Tier 1 — Full sync (replace, including deletes)

The source platform owns these end-to-end. On re-migration, make Datadog match exactly — add what's new, update what changed, delete what's gone.

- Targeting rules / allocations (PUT-replace per environment)
- Default variant (per environment)
- **JSON schema** for JSON flags: replace the source schema, including removal.
  LaunchDarkly and Eppo expose no flag schema, so JSON re-migrations clear the
  target schema.
- Environment state (enablement and disablement)
- **Variants** (POST/PUT/DELETE via the `/feature-flags/{id}/variants` sub-resource)

When introducing a new field in this tier: a missing value in the source must propagate as a removal in Datadog, not as a no-op.

### Configurable sync

- **Tags**, including `team:*` tags: interactive migrations ask whether to
  merge source-derived tags into existing Datadog tags or overwrite them.
  LaunchDarkly team tags are included only when the source team is matched to
  a Datadog team. Eppo team tags come from the teams that own each flag
  (`GET /api/v1/teams`), matched to Datadog teams by handle or name; they are
  tags only and never grant permissions.
  Merge preserves Datadog-only tags; overwrite is Tier 1 full sync and an empty
  source array clears all tags. Non-interactive migrations default to additive merge, preserving Datadog-only
  tags even when the source tag array is empty. Use `--tag-mode replace` to
  explicitly select full replacement; `--tag-mode merge` selects additive merge.

### Tier 2 — Additive merge

Datadog-side state may exist that the source system doesn't know about, and clobbering it would be surprising. Merge: union with what's on Datadog, dedupe, preserve unrelated bindings.

- **Restriction policies**: editor-team principals derived from RBAC walk are merged into existing editor bindings; non-editor bindings (e.g., viewer) are preserved.
- **Saved filters** for LD segments / Eppo audiences / saved filters copied from another Datadog org: PUT-replace the body (`name`, `targeting_rules`, `description`, `migration_metadata`) of every matched filter so source-side edits propagate, but saved filters outside the current re-migration's selection are preserved. Deletes are intentionally out of scope — a saved filter can be referenced by flags outside the current selection, so deleting one would orphan those references.

When introducing a new field in this tier: GET current state, compute union with source-derived state, PUT/POST merged result.

### Tier 3 — Never sync

Identifiers and anchors that downstream Datadog references depend on. Changing them silently has high blast radius (dashboards, alerts, links, allocations).

- Flag `key` (primary identifier)
- Flag `id` (UUID, immutable)
- Variant UUID (allocations reference variants by ID)
- Flag `bucketing_mode` (set once on create; changing it reassigns every subject)

Renames in the source platform do not propagate. Customers must delete + recreate if they truly need a different key.

## When adding a new sync field

1. Decide which tier it belongs to. Default to Tier 1 unless there's a concrete reason to merge or preserve.
2. Wire it into **every** re-migration path — `src/eppo/migrate.tsx`, `src/launchdarkly/migrate.tsx`, and `src/datadog-migration/migrate.tsx` have the same structure. If the field is compared, also update `src/org-diff/comparison.ts`.
3. Each path has two sub-branches: `envsToEnable.length === 0` (no active source environments; sync metadata and disable inactive mappings) and `envsToEnable.length > 0` (full re-sync, including disabling inactive mappings). Cover both.
4. Each branch has a `dryRun` and a live mode. Cover both.
5. Mirror the existing `migration_metadata` pattern when creating new Datadog resources, with `provider: 'launchdarkly' | 'eppo' | 'datadog'` plus a source identifier.
6. Update the spinner success message to include counts for the new field.

## When the backend gains new capabilities

Saved-filter deletes are intentionally out of scope (a saved filter can be referenced by flags outside the current re-migration's selection — deleting one orphans those references). When a new backend API ships:

1. Check whether it changes the tier of an existing field. If a Tier 3 field becomes updatable, promote to Tier 1.
2. Audit the dual-run divergence implication — what state does the new API let us reconcile that we couldn't before?
3. Wire it through both sources, both branches, both dry-run and live paths, with tests.

## Sync ordering invariants

Datadog allocations reference variants by **UUID**, not by key. That makes
variants write-after-references: any reordering that lets an allocation
reference a removed variant causes either a server-side delete rejection or a
dangling reference.

Two rules follow:

1. **Variant deletes run last.** In `syncVariants`, creates and updates fire
   before deletes. When a caller has its own allocation rewrites to interleave,
   it should call `syncVariantsCreatesAndUpdates` first, then
   `syncAllocationsForEnvironment`, then `applyVariantDeletes` — in that order.
2. **Variant key is immutable; UUID is the contract.** A source-side rename
   changes the slugified key but the matching DD variant's `key` stays put;
   only `name`, `value`, and `migration_metadata` move. `planVariantSync`
   matches on `migration_metadata.source_id` first (survives renames), then
   falls back to key (for legacy variants migrated before `source_id` was
   recorded).

The `envsToEnable.length === 0` re-migration sub-branch must **skip variant
deletes** entirely — a delete there could orphan UUID references that no code
path is going to clean up. Tags and restriction policy still sync, mapped
inactive environments are disabled, and variants only get creates and updates.
The LaunchDarkly and Datadog paths do not rewrite allocations in this branch;
the Eppo path rewrites the allocations of every mapped environment, active or
not, in both branches (see "Eppo-compatible bucketing").

## Eppo-compatible bucketing

Flags created by the Eppo migration use `bucketing_mode: "EPPO"` so Datadog
reproduces Eppo's shard count, salts and split order, and subjects keep their
assignments. Every new Eppo flag gets it, with or without splits: the mode is
immutable and a flag can gain splits before cutover.

- **Send source data, not derived data.** Eppo's raw weights (zero weights
  included), `eppo_allocation_id` on every allocation and
  `eppo_variant_weight_id` on every weight, on create and on every sync. The
  server stores them and ranks weights into the split order; the CLI does no
  sorting or ranking. Disabled allocations and deactivated variations are
  dropped before anything is computed.
- **Partial exposure** (`0 < percent_exposure < 1`, on a 0–1 scale) becomes a
  single-step `NO_ROLLOUT` schedule with `scheduled_start: "now"`.
- **Defaults mirror Eppo, including no default.** An environment's default
  is its fully exposed, untargeted Eppo default. Where Eppo has none, an
  `EPPO` flag keeps a null default, so unmatched subjects get the SDK fallback
  value as in Eppo; the CLI never invents one and never prompts for one. The
  create request carries no flag-level `default_variant_key`; each mapped
  environment with an Eppo default gets it through the allocation sync, and
  environments are enabled only afterwards.
- **Defaults can be set, not cleared.** Datadog cannot clear an existing
  default, so when an Eppo default is removed, re-migrating an `EPPO` flag
  keeps the Datadog default it already has.
- **Existing flags.** `EPPO` flags re-migrate with Eppo IDs. `DATADOG` flags
  with Eppo `migration_metadata` were migrated before this mode existed
  ("legacy"; converting would reassign subjects a second time). They follow
  the same rules as new flags — raw weights, defaults, exposure, preflight
  failures — except what their bucketing mode forbids: no Eppo IDs (Datadog
  rejects them), allocation keys never change (they are part of a
  `DATADOG` flag's salts), and no null defaults. A missing default (no fully
  exposed, untargeted Eppo default) fails a legacy flag
  (`findEppoMigrationBlockers`) when it is in Eppo's production environment
  (mapped or not, active or not) or in another active environment. Any other
  flag with the same key is refused, never overwritten.
- **The flag key is part of every Eppo salt**, so the Datadog key must equal
  the Eppo key. Allocation keys are not part of imported salts on `EPPO`
  flags, so they may be suffixed per environment to stay unique per org.

## When adding a new source provider

A new provider integration needs to translate around the constraints below.
Copying the source shape directly will produce evaluations that diverge from
the source even when migration reports success.

### Targeting on the subject's identity uses `id`, not `key`

Datadog's UFC evaluator only aliases the literal attribute name `"id"` to the
subject's `targeting_key`. Any condition emitted with `attribute: "key"` is
looked up in the attribute bag verbatim, finds nothing for SDK callers who pass
their identity via `targeting_key`, and fails to match — sending the subject
silently down the fallthrough.

Translate any source-side identity reference (LD individual `targets`,
user-kind `contextTargets`, rule clauses on `key`, equivalent Eppo / future
provider constructs) to `attribute: "id"` for user-kind contexts. For non-user
contexts, dot-notate the kind (see below). The `targetKeyAttribute` helper in
`src/launchdarkly/migration.ts` is the canonical implementation.

### Multi-context targeting uses dot notation

Datadog has no multi-context type — there is one flat attribute bag per
evaluation. LD's per-kind context attributes (and any analogous construct in a
new provider) must be flattened to dot-prefixed attribute names on emit
(`ld_application.versionName`, `device.os`, etc.). The evaluation tool mirrors
this on the read side: synthetic test cases for non-user kinds attach
`${kind}.key` to the attribute bag rather than expecting Datadog to understand
a separate context object.

### JSON variants cannot be top-level arrays

Datadog's variant-value schema rejects top-level JSON arrays. When the source
provider allows a variant whose value is `[...]`, wrap it as `{ "value": [...] }`
during migration (and unwrap symmetrically anywhere the migration tool needs to
compare against the source). Top-level objects, scalars, and null are accepted
as-is; only the array case needs the wrapper.

## Required verification

`yarn typecheck && yarn lint:fix && yarn test` must pass before claiming a change complete. Do not skip.
