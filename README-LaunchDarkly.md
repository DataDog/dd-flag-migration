# LaunchDarkly → Datadog migration

This guide covers migrating feature flags from LaunchDarkly to Datadog Feature Flags. For installation and the workflow shared by every migration, see the [main README](README.md). For bulk management of migrated flags, see [Post-migration actions](README-Post-Migration.md).

Credentials are read from environment variables, and each section below lists the ones it needs. Set them in your shell (or `.envrc`, `.env` loader, secret manager, etc.) before running the tool. If any required variable is missing, the tool prints a list of the missing names to stderr and exits with code 1. Credentials are never read from or written to the tool's config file.

---

## Contents

- [Migrate flags](#migrate-flags)
  - [Migration credentials](#migration-credentials)
  - [Advanced filtering](#advanced-filtering)
  - [Re-syncing existing flags](#re-syncing-existing-flags)
- [Non-interactive migrations](#non-interactive-migrations)
- [Migration status](#migration-status)
  - [Migration status credentials](#migration-status-credentials)
- [Evaluate the migration](#evaluate-the-migration)
  - [Evaluation credentials](#evaluation-credentials)
  - [Mobile context kinds](#mobile-context-kinds)
- [Unsupported features](#unsupported-features)
  - [Flags that are skipped](#flags-that-are-skipped)
  - [Flags that fail migration](#flags-that-fail-migration)
  - [Flags that are migrated with adjustments](#flags-that-are-migrated-with-adjustments)
  - [Features with limited evaluation support](#features-with-limited-evaluation-support)
- [How it works](#how-it-works)

---

## Migrate flags

```bash
npx @datadog/dd-flag-migration migrate   # choose "LaunchDarkly → Datadog"
```

When migrating from LaunchDarkly, the [general migration workflow](README.md#step-1--migrate-flags) adds these steps:

1. **Select a LaunchDarkly project** — flags in LaunchDarkly are scoped to a project, so you pick one project at a time
2. **Select LaunchDarkly environments** — choose which environments within that project to migrate
3. **Link environments** — map each selected LaunchDarkly environment to one or more Datadog environments
4. **Select flags** — existing Datadog flags are marked with a checkmark. Selected flags are updated from LaunchDarkly, including their targeting in mapped environments where the source flag is enabled
5. **Choose a distribution channel** — keep each flag's current channel automatically, or explicitly use Client, Server, or All for every selected flag

The tool translates LaunchDarkly targeting rules, individual user targets, percentage rollouts, and fallthrough variations into equivalent Datadog targeting filters. Before migrating flags, the tool runs a segment migration phase that converts referenced LaunchDarkly segments into Datadog saved filters and substitutes them into targeting rules. Flags whose migrated targeting uses a segment that couldn't be migrated fail, even if they also use unsupported operators (`before`, `after`) or percentage rollouts that Datadog can't bucket the same way. Otherwise, flags with those unsupported features in the default rule or an enabled rule of a checked environment are automatically skipped with an explanation (see [Unsupported features](#unsupported-features) for which rules and environments are checked). Flags with prerequisites are migrated with a warning, since Datadog does not enforce prerequisites. Flags with percentage rollouts bucketed by the user key are migrated with a warning, since some subjects will get a different variation when you switch to Datadog (see [Flags that are migrated with adjustments](#flags-that-are-migrated-with-adjustments)).

In **Auto** distribution-channel mode, existing flags keep their current channel and new flags use Datadog's default. Semantic-version targeting is supported by both client and server SDKs, so it does not change the channel. Explicit Client, Server, and All modes set the corresponding channel on every selected flag.

### Migration credentials

| Variable | Where to find it |
|---|---|
| `DD_API_KEY` | Datadog → Organization Settings → API Keys |
| `DD_APP_KEY` | Datadog → Organization Settings → Application Keys |
| `LAUNCHDARKLY_API_KEY` | LaunchDarkly → Account settings → Authorization → Access tokens |

Your LaunchDarkly access token needs **Reader** role permissions (or a custom role with `viewProject` access) to read projects, environments, and flag configurations.

`DD_SITE` is optional for interactive runs and pre-fills the Datadog site prompt when set. For non-interactive runs, use either `DD_SITE` or `--datadog-site`; the explicit CLI option takes precedence. See [Non-US Datadog sites](README.md#non-us-datadog-sites) for site values.

Enable these scopes on the key in `DD_APP_KEY`:

| Scope | Description |
|---|---|
| `feature_flag_config_read` | View Feature Flag Configurations |
| `feature_flag_config_write` | Edit Feature Flag Configurations |
| `feature_flag_environment_config_read` | View Feature Flag Environment settings |
| `teams_read` | View Teams for team-based access controls |

To set these permissions, go to **Organization Settings → Application Keys**, select your key, and enable the scopes. The feature flag scopes are under **Feature Flags** and `teams_read` is under **Teams**.

```bash
export DD_API_KEY=...
export DD_APP_KEY=...
export LAUNCHDARKLY_API_KEY=...

npx @datadog/dd-flag-migration migrate
```

### Advanced filtering

During flag selection, press **Tab** to open a multi-select filter screen. Categories start unchecked, which means no category filter is applied and all flags remain visible. Check one or more categories to narrow the flag list, then press **Enter** to apply the filter selection and return to flag selection, or **Escape** to cancel filter changes. Checking every category is equivalent to applying no category filter. Any selected flags that no longer match the applied filters are automatically unselected on return.

The available categories are:

- **new** — any environment — LaunchDarkly reports new for at least one non-archived environment
- **active** — any environment — LaunchDarkly reports active for at least one non-archived environment
- **inactive** — all environments — LaunchDarkly reports inactive for every non-archived environment whose status could be loaded
- **launched** — any environment — LaunchDarkly reports launched for at least one non-archived environment
- **previously-migrated** — flag — a matching flag already exists in Datadog; its targeting rules may still differ
- **not-yet-migrated** — flag — no matching flag exists in Datadog yet

The four lifecycle categories (**new**, **active**, **inactive**, and **launched**) are derived from [LaunchDarkly flag statuses](https://launchdarkly.com/docs/api/feature-flags/get-feature-flag-status-across-environments), which are tracked per environment. Environment selection still controls what gets migrated; lifecycle filters look across all non-archived LaunchDarkly environments in the project so they can answer whether a flag appears to be used anywhere. If a status fetch fails, the tool does not treat that missing data as inactive.

### Re-syncing existing flags

In both interactive and non-interactive modes, the tool syncs selected LaunchDarkly flags with existing Datadog flags, including those created manually. If a Datadog flag is linked to a different source flag or project, the tool reports a conflict instead of overwriting it.

Interactive mode uses migration metadata to identify previously migrated flags. Non-interactive mode uses the specified Datadog key; pass `--feature-flag source-key,datadog-key` when the source and target keys differ.

See [Re-syncing existing flags](README.md#re-syncing-existing-flags) for general behavior.

The tool preserves numbered suffixes added to resolve duplicate display names, such as `Flag (1)`, while applying source name changes. If an updated name is already taken, the tool tries another numbered suffix without changing the flag's key or ID. Dry runs cannot check whether a new name is already taken.

---

## Non-interactive migrations

Pass `--interactive=false` to run the migration entirely from CLI arguments, with no prompts. This is useful for scripted or CI environments. It uses the same [credentials](#migration-credentials) as an interactive migration. Set `DD_SITE` in the job environment or pass `--datadog-site`; you do not need to provide both.

Non-interactive migrations use `--tag-mode merge` by default, preserving tags that exist only in Datadog. Use `--tag-mode replace` to replace existing tags with the source-derived tags, including the `project:<key>` tag.

Environments awaiting enable approval are reported separately and do not count as enabled.

Non-interactive migrations write a JSON result document to stdout. Status messages, progress output, and export messages are written to stderr so stdout can be piped into tools such as `jq`.

**Required flags**

| Flag | Description |
|---|---|
| `--provider LaunchDarkly` | Source provider (case-insensitive) |
| `--project <key>` | LaunchDarkly project key |
| `--datadog-site <site>` | Datadog site (e.g. `datadoghq.com`); optional when `DD_SITE` is set |
| `--env-map <source,target>` | Map a source environment to a Datadog environment. Repeat the option—including the same source—to map one source environment to multiple Datadog environments |
| `--feature-flag <key>` | Flag key to migrate. Repeat for each flag. Use `<source-key>,<datadog-key>` to rename the Datadog flag |

**Optional flags**

| Flag | Description |
|---|---|
| `--dry-run` | Preview changes without writing to Datadog |
| `--export[=<bool>]` | Export results to an `.xlsx` file in the current directory (bare option enables export; default: `false`). Dry-run reports label planned changes as “Would create” or “Would sync”. |
| `--distribution-channel <auto\|client\|server\|all>` | Distribution-channel behavior (default: `auto`); applies to new and existing flags |
| `--tag-mode <merge\|replace>` | Tag sync behavior (non-interactive default: `merge`) |

**Examples**

Map one LaunchDarkly environment to two Datadog environments:

```bash
npx @datadog/dd-flag-migration migrate --interactive=false \
  --provider LaunchDarkly \
  --project my-ld-project \
  --datadog-site datadoghq.com \
  --env-map Production,Production \
  --env-map Production,QA \
  --feature-flag flag-one
```

Migrate two LaunchDarkly flags across two environments:

```bash
npx @datadog/dd-flag-migration migrate --interactive=false \
  --provider LaunchDarkly \
  --project my-ld-project \
  --datadog-site datadoghq.com \
  --env-map Production,Production \
  --env-map Staging,QA \
  --feature-flag flag-one \
  --feature-flag flag-two
```

Rename a LaunchDarkly flag while migrating it:

```bash
npx @datadog/dd-flag-migration migrate --interactive=false \
  --provider LaunchDarkly \
  --project my-ld-project \
  --datadog-site datadoghq.com \
  --env-map Production,Production \
  --feature-flag my-flag-1,my-renamed-flag-1
```

---

## Migration status

```bash
npx @datadog/dd-flag-migration migration-status   # choose "LaunchDarkly → Datadog"
```

The interactive workflow uses the same environment selection and one-to-many mapping experience as migration:

1. Select a LaunchDarkly project.
2. Select the LaunchDarkly environments to analyze.
3. Map each selected LaunchDarkly environment to one or more Datadog environments.
4. Select the flags to check. This is the same flag picker as migration, including the **Tab** advanced filters (see [Advanced filtering](#advanced-filtering)); press **Ctrl+A** to check every visible flag.
5. Confirm the analysis scope.

The command reports the selected flags as **Not yet migrated**, **Partially migrated**, **Out of sync**, **In sync**, or **Needs review**. Environment sync is calculated only for the selected mappings; unselected Datadog environments do not affect the result. A `migration-status-launchdarkly-<project>-<timestamp>.xlsx` workbook is written automatically to the current directory with a global summary and one status tab per selected Datadog environment. Each environment tab includes scoped status counts at the top.

The report compares current configuration and does not identify which platform changed after migration. Tags, permissions, restriction policies, and saved-filter contents are not assessed.

### Migration status credentials

`migration-status` uses the same variables as [Migrate flags](#migration-credentials): `DD_API_KEY`, `DD_APP_KEY`, and `LAUNCHDARKLY_API_KEY`. The application key needs the `feature_flag_config_read` and `feature_flag_environment_config_read` scopes.

---

## Evaluate the migration

See [Step 2 — Evaluate the migration](README.md#step-2--evaluate-the-migration) for the general workflow and options. Results show the LaunchDarkly value next to the Datadog value. Single-flag evaluation (**A flag**) isn't available for LaunchDarkly yet; evaluate **A migration** instead.

When LaunchDarkly serves a test case from a [percentage rollout](#flags-that-are-migrated-with-adjustments) and Datadog serves another variation of the same rollout from the targeting filter migrated from it, the difference is expected: the row is still shown as a difference, with a note, and the summary counts these differences. A Datadog value that the rollout doesn't serve, or that another targeting filter or the default variation serves (for example, because the test case no longer matches the migrated targeting in Datadog), is not marked. The rollout is looked up in the flag as it was last migrated, not as it is in LaunchDarkly now. Rollouts added in LaunchDarkly since then are not marked, and a rollout changed since then (for example, fully rolled out) is still compared as migrated, so its differences can be marked even though Datadog is out of date. Re-migrate after changing a rollout, then evaluate again.

### Evaluation credentials

| Variable | Required when | Where to find it |
|---|---|---|
| `DD_API_KEY`, `DD_APP_KEY` | always | Datadog → Organization Settings → API Keys and Application Keys |
| `DD_CLIENT_TOKEN` | always | Datadog → Organization Settings → Client Tokens |
| `LAUNCHDARKLY_API_KEY` | *(preferred)* the SDK key is fetched automatically | LaunchDarkly → Account settings → Authorization → Access tokens |
| `LAUNCHDARKLY_SDK_KEY` | you don't have the API key available | LaunchDarkly server-side SDK key, scoped to one environment |

If `LAUNCHDARKLY_API_KEY` is already set (from running `migrate`), the SDK key is fetched automatically:

```bash
export DD_API_KEY=...
export DD_APP_KEY=...
export DD_CLIENT_TOKEN=...
export LAUNCHDARKLY_API_KEY=...   # SDK key fetched automatically

npx @datadog/dd-flag-migration evaluate
```

Or set the SDK key directly if you don't have the API key available:

```bash
export DD_API_KEY=...
export DD_APP_KEY=...
export DD_CLIENT_TOKEN=...
export LAUNCHDARKLY_SDK_KEY=...   # server-side key, scoped to one environment

npx @datadog/dd-flag-migration evaluate
```

### Mobile context kinds

Flags that target `ld_application` or `ld_device` context kinds (auto-populated by LaunchDarkly's mobile client SDKs) cannot be evaluated via the Node.js server-side SDK used by this tool. Test cases for those rules are shown as **not evaluated** (dimmed) with an explanatory note. The migration itself is correct — the targeting rules are translated into Datadog using the same prefixed attribute format (e.g. `ld_application.versionName`).

---

## Unsupported features

Some LaunchDarkly features have no direct equivalent in Datadog. The tool handles each case automatically — either by skipping the affected flag entirely, by failing it with a reason when migrating it would change who it targets, or by applying the closest supported equivalent and recording the adjustment in the migration results.

### Flags that are skipped

| Feature | Reason |
|---|---|
| Date targeting (`before` / `after` operators) | Date-based targeting conditions have no equivalent in Datadog targeting filters. Flags with these operators in an enabled rule of a [checked environment](#flags-that-fail-migration) are skipped, unless a [segment failure takes precedence](#flags-that-fail-migration). |
| Archived flags | Archived flags are excluded from the migration entirely. |
| Progressive rollouts that are still running | When the default rule or an enabled rule in a [checked environment](#flags-that-fail-migration) uses a progressive rollout, the tool checks the flag's LaunchDarkly release. Flags whose release is in progress, or whose release status can't be checked, are skipped, unless a [segment failure takes precedence](#flags-that-fail-migration). |
| Percentage rollouts with `bucketBy` | Datadog has no `bucketBy` attribute, so users who share that attribute's value would no longer get the same variation (see [Rollouts bucketed by another attribute](#rollouts-bucketed-by-another-attribute)). Flags with a percentage rollout bucketed by an attribute other than the user key in the default rule or an enabled rule of a [checked environment](#flags-that-fail-migration) are skipped, unless a [segment failure takes precedence](#flags-that-fail-migration). A rollout without a context kind treats `bucketBy` as a literal attribute name, so `bucketBy: "/key"` is skipped too. Rollouts that serve a single variation are not affected. |
| Percentage rollouts on a context kind other than `user` | Datadog buckets subjects by their targeting key, which the tool maps to the user key, so a percentage rollout by another context's key (for example, an organization) would bucket each user separately. Flags with such a rollout in the default rule or an enabled rule of a [checked environment](#flags-that-fail-migration) are skipped, unless a [segment failure takes precedence](#flags-that-fail-migration). The [same workaround](#rollouts-bucketed-by-another-attribute) applies, with that context's key as the targeting key. Rollouts that serve a single variation are not affected. |

#### Rollouts bucketed by another attribute

Datadog buckets every percentage rollout by the subject's targeting key, which the tool maps to the LaunchDarkly user key. Datadog hashes subjects differently from LaunchDarkly, so after any percentage rollout is migrated, a subject may get a different variation. A percentage rollout with `bucketBy` also loses its bucketing unit: in LaunchDarkly, every subject with the same value (for example, every user on one `visitor_id`) gets the same variation, but Datadog buckets each user key separately.

To keep the bucketing unit, create the flag in Datadog yourself and evaluate it with the bucketing attribute as the targeting key:

- **Server-side SDKs:** pass the attribute as `targetingKey` in the evaluation context of that flag's calls.
- **Browser SDK in rules-based mode (`DatadogCoreProvider`):** set a context for a separate OpenFeature domain, and evaluate the flag through that domain's client. Don't register a provider for the domain; its client uses the default provider with the domain's context.

  ```ts
  await OpenFeature.setContext('by-visitor', { targetingKey: visitorId, user_key: userKey, ...attrs })
  OpenFeature.getClient('by-visitor').getBooleanValue('checkout-holdout', false)
  ```

This has limits:

- Every percentage rollout in the flag must use the same bucketing attribute.
- Targeting on the subject ID matches the targeting key, so rules and individual targets on the user key must target a separate attribute, such as `user_key`.
- Evaluations without the attribute return the code default.
- Providers that precompute assignments, such as the default browser `DatadogProvider`, only serve the context they were computed for, so a second context gets the code default. Use rules-based mode.

### Flags that fail migration

A flag fails with a reason, and nothing is written for it, when the targeting the migration would write depends on a segment that couldn't be migrated as a saved filter. Dropping the condition would widen the rule (`is in`) or invert it (`is not in`). The flag's reason names the segment, and the **Saved Filters** tab of the migration report explains why it wasn't migrated. In non-interactive mode the run exits with code 1.

New flags are checked in every mapped environment. When you re-migrate a flag that already exists in Datadog, only environments that are on in LaunchDarkly get their targeting rewritten, so only their targeting can fail or skip the flag. Environments that are off are still disabled in Datadog. Disabled rules are not migrated, so they don't skip or fail a flag. A segment failure takes precedence over [unsupported targeting](#flags-that-are-skipped): a flag that would otherwise be skipped for it fails, its reason names the segment and the unsupported targeting, and a non-interactive run exits with code 1. Flags skipped for structural reasons are still skipped: archived flags, flags with no variants, and targeting that reaches another migration limit before the segment, such as a rule with too many segment combinations.

| Case | How to fix it |
|---|---|
| Big segments: synced segments (such as Hightouch segments) and list-based big segments | LaunchDarkly's segment endpoints don't return big segment membership, and the migration tool doesn't import big segment exports, so they can't be copied. Replace the segment with targeting rules, or migrate the flag manually. |
| Deleted or missing segments | Remove the reference from the flag in LaunchDarkly. |
| Segments that use multi-context membership or nested segments, or whose `is not in` form would need too many targeting rules | Simplify the segment in LaunchDarkly, or migrate the flag manually. |
| Saved filter name conflicts that were skipped | Re-run and choose to add a prefix. |
| The segment couldn't be read from LaunchDarkly | Fix the error shown on the **Saved Filters** tab (for example, the API key's access to that environment) and re-run the migration. Only flags whose migrated targeting uses a segment that couldn't be read fail; the error doesn't affect other environments. |
| The saved filter couldn't be created or updated | Fix the error shown on the **Saved Filters** tab and re-run the migration. |

### Flags that are migrated with adjustments

| Feature | How it's handled |
|---|---|
| Dependent flags (prerequisites) | Datadog does not enforce flag prerequisites. Flags that depend on another flag being in a specific state are migrated with a warning, since the prerequisite relationship is not preserved. |
| Percentage rollouts | Datadog buckets subjects differently from LaunchDarkly, so after a percentage rollout is migrated, some subjects will get a different variation when your application switches to Datadog. This happens once, at the switch; assignments are stable afterward. Flags with a percentage rollout that serves more than one variation in the default rule or an enabled rule of a [checked environment](#flags-that-fail-migration) are migrated with a warning that names each rollout. To keep every subject on its variation, fully roll out the flag in LaunchDarkly and re-migrate it before switching, so Datadog serves the full rollout too. Percentage rollouts that [Datadog can't bucket by the same unit](#flags-that-are-skipped) are skipped instead. |
| JSON variants that are top-level arrays | Datadog requires JSON variant values to be objects. Array-valued variants are automatically wrapped: `[...]` becomes `{ "value": [...] }`. A warning is recorded in the migration results. |
| JSON flag schemas | LaunchDarkly exposes no flag schema, so re-migrating a JSON flag clears any schema in Datadog. |

### Features with limited evaluation support

| Feature | Behavior |
|---|---|
| Mobile context kinds (`ld_application`, `ld_device`) | These context kinds are auto-populated by LaunchDarkly's mobile client SDKs and cannot be evaluated by the server-side Node.js SDK used by this tool. Targeting rules that use them are shown as **not evaluated** during the evaluation step. The migration itself is correct — targeting rules are translated using the same prefixed attribute format (e.g. `ld_application.versionName`). |

---

## How it works

Before processing individual flags, the tool runs a **segment migration phase**:

- Scans the enabled rules of all selected flags for `segmentMatch` clauses and collects the referenced segment keys per environment
- Fetches those segments from the LaunchDarkly API
- Checks existing Datadog saved filters for already-migrated segments (idempotency via `migration_metadata`)
- Creates a Datadog saved filter for each new segment, or updates the existing one — using `LIST` type for pure key-inclusion segments and `RULES` type for all others. Segments that can't be copied are reported as Skipped or Failed on the **Saved Filters** tab
- Builds a negated variant for any segment referenced with `negate: true`, using De Morgan's law to derive the inverse rules
- Handles cross-project name conflicts interactively (skip or add a prefix)
- Returns a lookup map used by the flag targeting step to substitute saved filter references in place of `segmentMatch` clauses

For each selected flag, the tool:

- Reads the flag's variations, targeting rules, individual targets, and rollout configuration from LaunchDarkly
- Maps the flag type (`boolean` or `multivariate`) to the corresponding Datadog value type (`BOOLEAN`, `STRING`, `NUMERIC`, or `JSON`)
- Converts individual targets into targeting filters with `ONE_OF` conditions on the `id` attribute for user contexts, or `<kind>.key` for other context kinds
- Translates each targeting rule's clauses into Datadog targeting rule conditions, mapping operators like `in`, `contains`, `startsWith`, `endsWith`, `matches`, and semver comparisons to their Datadog equivalents; replaces `segmentMatch` clauses with the saved filter IDs created in the segment phase
- Converts percentage rollouts from LaunchDarkly's 100,000-weight scale to Datadog's 0-100 scale
- Maps a fallthrough that serves a single variation to the environment's Datadog default variant; keeps a fallthrough with a percentage rollout or progressive rollout as a catch-all targeting filter
- Updates existing Datadog flags with the LaunchDarkly display name and replaces their targeting in mapped environments where the source flag is enabled
- Enables the flag in Datadog environments where it was enabled (`on: true`) in LaunchDarkly

Archived flags are skipped automatically, and so are flags with unsupported operators (`before`, `after`) or percentage rollouts that don't bucket by the user key in the default rule or an enabled rule of a checked environment, unless a segment failure takes precedence ([details](#flags-that-are-skipped)), with a reason in the migration results. Flags whose migrated targeting uses a segment that couldn't be migrated as a saved filter [fail](#flags-that-fail-migration). Segments that match no one (no rules and no included targets) are not copied: a condition never matches them with `is in` and always matches them with `is not in`, while other segments in the same condition and the rule's other conditions still apply. Big segments can look empty through the LaunchDarkly API, but they are not treated as matching no one; flags whose migrated targeting uses them fail, unless the rule can never match because it also requires `is in` a segment that matches no one.
