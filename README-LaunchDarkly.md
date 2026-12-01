# LaunchDarkly → Datadog migration

This guide tells you how to migrate feature flags from LaunchDarkly to Datadog Feature Flags. For installation and the steps that all migrations share, see the [main README](README.md). To manage migrated flags in bulk, see [Post-migration actions](README-Post-Migration.md).

The tool reads credentials from environment variables. Each section gives the variables that it needs. The tool never saves credentials.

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

A LaunchDarkly migration adds these steps to the [general migration workflow](README.md#step-1--migrate-flags):

1. **Select a LaunchDarkly project**: you migrate one project at a time.
2. **Select LaunchDarkly environments**.
3. **Link environments**: map each LaunchDarkly environment to one or more Datadog environments.
4. **Select flags**.
5. **Choose a distribution channel**: **Auto** keeps the channel of existing flags and gives new flags the Datadog default. **Client**, **Server**, and **All** set that channel on each selected flag.

The tool copies the segments that the flags use to Datadog saved filters. Then it translates targeting rules, individual targets, percentage rollouts, and fallthrough variations to Datadog targeting filters. Some features cause the tool to skip, fail, or change a flag. See [Unsupported features](#unsupported-features).

### Migration credentials

| Variable | Where to find it |
|---|---|
| `DD_API_KEY` | Datadog → Organization Settings → API Keys |
| `DD_APP_KEY` | Datadog → Organization Settings → Application Keys |
| `LAUNCHDARKLY_API_KEY` | LaunchDarkly → Account settings → Authorization → Access tokens |

The LaunchDarkly access token needs the **Reader** role, or a custom role with `viewProject` access.

`DD_SITE` is optional. It sets the Datadog site, and `--datadog-site` overrides it. See [Non-US Datadog sites](README.md#non-us-datadog-sites).

Enable these scopes on the application key in **Organization Settings → Application Keys**:

| Scope | Description |
|---|---|
| `feature_flag_config_read` | View Feature Flag Configurations |
| `feature_flag_config_write` | Edit Feature Flag Configurations |
| `feature_flag_environment_config_read` | View Feature Flag Environment settings |
| `teams_read` | View Teams for team-based access controls |

```bash
export DD_API_KEY=...
export DD_APP_KEY=...
export LAUNCHDARKLY_API_KEY=...

npx @datadog/dd-flag-migration migrate
```

### Advanced filtering

In the flag list, you can filter flags by these categories:

| Category | Applies when |
|---|---|
| **new** | LaunchDarkly reports the flag as new in at least one environment |
| **active** | LaunchDarkly reports the flag as active in at least one environment |
| **inactive** | LaunchDarkly reports the flag as inactive in all environments |
| **launched** | LaunchDarkly reports the flag as launched in at least one environment |
| **previously-migrated** | The flag is in Datadog. Its targeting can be different |
| **not-yet-migrated** | The flag is not in Datadog |

The lifecycle categories use the [LaunchDarkly flag status](https://launchdarkly.com/docs/api/feature-flags/get-feature-flag-status-across-environments) in all non-archived environments of the project, not only the selected environments.

### Re-syncing existing flags

The tool syncs selected flags to their existing Datadog flags, including flags that you created manually. If a Datadog flag is linked to a different LaunchDarkly flag or project, the tool reports a conflict and does not change it.

Interactive runs find existing flags from their migration metadata. Non-interactive runs use the Datadog key. If the keys are different, pass `--feature-flag <source-key>,<datadog-key>`.

See [Re-syncing existing flags](README.md#re-syncing-existing-flags).

---

## Non-interactive migrations

Pass `--interactive=false` to run the migration from CLI arguments, with no prompts. It uses the same [credentials](#migration-credentials) as an interactive migration.

The tool writes a JSON result to stdout, and all other output to stderr. You can pipe stdout to tools such as `jq`.

**Required options**

| Option | Description |
|---|---|
| `--provider LaunchDarkly` | Source provider (not case-sensitive) |
| `--project <key>` | LaunchDarkly project key |
| `--datadog-site <site>` | Datadog site, such as `datadoghq.com`. Optional if `DD_SITE` is set |
| `--env-map <source,target>` | Map a LaunchDarkly environment to a Datadog environment. To map one source to more than one Datadog environment, repeat the option |
| `--feature-flag <key>` | Flag key to migrate. Repeat for each flag. Use `<source-key>,<datadog-key>` to give the Datadog flag a different key |

**Optional options**

| Option | Description |
|---|---|
| `--dry-run` | Preview changes without writing to Datadog |
| `--export[=<bool>]` | Export results to an `.xlsx` file in the current directory (default: `false`) |
| `--distribution-channel <auto\|client\|server\|all>` | Distribution channel (default: `auto`) |
| `--tag-mode <merge\|replace>` | `merge` (default) keeps tags that are only in Datadog. `replace` replaces them with the LaunchDarkly tags, including `project:<key>` |

**Examples**

Migrate two flags in two environments:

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

Give a flag a different key in Datadog:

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

You select the project, environments, environment mappings, and flags in the same way as for a migration. The tool compares each flag in the selected mappings only. It writes `migration-status-launchdarkly-<project>-<timestamp>.xlsx` to the current directory, with a summary tab and one tab for each Datadog environment.

The report compares the current configuration. It does not tell you which platform changed. It does not compare tags, permissions, restriction policies, or saved filter contents.

### Migration status credentials

`migration-status` uses the same variables as [Migrate flags](#migration-credentials). The application key needs the `feature_flag_config_read` and `feature_flag_environment_config_read` scopes.

---

## Evaluate the migration

See [Step 2 — Evaluate the migration](README.md#step-2--evaluate-the-migration). For LaunchDarkly, you can only evaluate **A migration**, not **A flag**.

Percentage rollouts can serve a different variation in Datadog. The tool marks these differences as expected. It uses the rollout from the last migration, so re-migrate after you change a rollout in LaunchDarkly.

### Evaluation credentials

| Variable | Required when | Where to find it |
|---|---|---|
| `DD_API_KEY`, `DD_APP_KEY` | always | Datadog → Organization Settings → API Keys and Application Keys |
| `DD_CLIENT_TOKEN` | always | Datadog → Organization Settings → Client Tokens |
| `LAUNCHDARKLY_API_KEY` | *(preferred)* the tool gets the SDK key from it | LaunchDarkly → Account settings → Authorization → Access tokens |
| `LAUNCHDARKLY_SDK_KEY` | you do not have the API key | LaunchDarkly server-side SDK key for one environment |

```bash
export DD_API_KEY=...
export DD_APP_KEY=...
export DD_CLIENT_TOKEN=...
export LAUNCHDARKLY_API_KEY=...   # or LAUNCHDARKLY_SDK_KEY

npx @datadog/dd-flag-migration evaluate
```

---

## Unsupported features

Some LaunchDarkly features have no equivalent in Datadog. The tool skips the flag, fails it, or uses the closest equivalent. The migration results give the reason for each flag.

The tool checks the default rule and the enabled rules of each mapped environment. When you re-migrate an existing flag, it checks only environments that are on in LaunchDarkly.

### Flags that are skipped

| Feature | Reason |
|---|---|
| Archived flags | The tool does not migrate archived flags. |
| Date targeting (`before`, `after`) | Datadog has no date operators. |
| Progressive rollouts that are in progress | The tool also skips the flag if it cannot read the release status. |
| Percentage rollouts with `bucketBy` | Datadog buckets by the targeting key only. See [Rollouts bucketed by another attribute](#rollouts-bucketed-by-another-attribute). |
| Percentage rollouts on a context kind other than `user` | Datadog buckets by the user key, not by the key of another context, such as an organization. The [same workaround](#rollouts-bucketed-by-another-attribute) applies. |

Rollouts that serve only one variation are not skipped.

#### Rollouts bucketed by another attribute

In LaunchDarkly, all subjects with the same `bucketBy` value, such as one `visitor_id`, get the same variation. Datadog buckets each user key separately.

To keep the bucketing unit, create the flag in Datadog yourself. Evaluate it with the bucketing attribute as the targeting key:

- **Server-side SDKs:** pass the attribute as `targetingKey` in the evaluation context of the flag.
- **Browser SDK in rules-based mode (`DatadogCoreProvider`):** set a context for a separate OpenFeature domain, and evaluate the flag with the client of that domain. Do not register a provider for the domain.

  ```ts
  await OpenFeature.setContext('by-visitor', { targetingKey: visitorId, user_key: userKey, ...attrs })
  OpenFeature.getClient('by-visitor').getBooleanValue('checkout-holdout', false)
  ```

Limits:

- All percentage rollouts in the flag must use the same bucketing attribute.
- Rules and individual targets on the user key must use a different attribute, such as `user_key`.
- Evaluations without the attribute return the code default.
- Providers that precompute assignments, such as the default browser `DatadogProvider`, do not support a second context. Use rules-based mode.

### Flags that fail migration

A flag fails if its targeting uses a segment that the tool cannot copy to a saved filter. The tool does not write the flag, because without the segment the rule targets different subjects. The **Saved Filters** tab of the migration report gives the reason.

| Case | How to fix it |
|---|---|
| Big segments, such as synced segments (for example, Hightouch) and list-based big segments | The LaunchDarkly API does not return their members. Replace the segment with targeting rules, or migrate the flag manually. |
| Deleted or missing segments | Remove the reference from the flag in LaunchDarkly. |
| Segments with multi-context membership, nested segments, or an `is not in` form that needs too many targeting rules | Simplify the segment in LaunchDarkly, or migrate the flag manually. |
| Saved filter name conflicts that you skipped | Run the migration again and add a prefix. |
| The tool cannot read the segment, or cannot create or update the saved filter | Fix the error on the **Saved Filters** tab, then run the migration again. |

### Flags that are migrated with adjustments

| Feature | What the tool does |
|---|---|
| Prerequisites | Migrates the flag with a warning. Datadog does not enforce prerequisites. |
| Percentage rollouts | Migrates the flag with a warning. Datadog buckets subjects differently, so some subjects get a different variation when you switch to Datadog. After the switch, assignments are stable. To keep all subjects on their variation, fully roll out the flag in LaunchDarkly and re-migrate it before you switch. |
| JSON variants that are top-level arrays | Changes `[...]` to `{ "value": [...] }`, because Datadog JSON values must be objects. |
| JSON flag schemas | Clears the Datadog schema on re-migration. LaunchDarkly has no flag schemas. |

### Features with limited evaluation support

| Feature | Behavior |
|---|---|
| Mobile context kinds (`ld_application`, `ld_device`) | The tool cannot evaluate them with the server-side SDK. The migration is correct: the rules use prefixed attributes, such as `ld_application.versionName`. |

---

## How it works

First, the tool copies segments:

- It finds the segments that the enabled rules of the selected flags use, in each environment.
- It finds saved filters from earlier migrations with `migration_metadata`, and updates them. It creates a saved filter for each new segment.
- For a segment used with `is not in`, it creates a negated saved filter.
- It asks you to skip or add a prefix when a saved filter name is already in use.

Then, for each flag, the tool:

- Maps the flag type to a Datadog value type (`BOOLEAN`, `STRING`, `NUMERIC`, or `JSON`).
- Converts individual targets to targeting filters on the `id` attribute for user contexts, or on `<kind>.key` for other context kinds.
- Translates rule clauses to Datadog conditions, and replaces segment clauses with saved filters.
- Converts rollout weights from the LaunchDarkly 100,000 scale to the Datadog 0–100 scale.
- Uses a single-variation fallthrough as the Datadog default variant. A fallthrough with a rollout becomes a catch-all targeting filter.
- Enables the flag in each Datadog environment where it is on in LaunchDarkly.
