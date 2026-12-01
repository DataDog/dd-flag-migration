# Eppo → Datadog migration

This guide tells you how to migrate feature flags from Eppo to Datadog Feature Flags. For installation and the steps that all migrations share, see the [main README](README.md). To manage migrated flags in bulk, see [Post-migration actions](README-Post-Migration.md).

The tool reads credentials from environment variables. Each section gives the variables that it needs. The tool never saves credentials.

---

## Contents

- [Migrate flags](#migrate-flags)
  - [Migration credentials](#migration-credentials)
  - [Team tags](#team-tags)
  - [Re-syncing existing flags](#re-syncing-existing-flags)
    - [Switching older flags to Eppo-compatible bucketing](#switching-older-flags-to-eppo-compatible-bucketing)
- [Non-interactive migrations](#non-interactive-migrations)
- [Migration status](#migration-status)
  - [Migration status credentials](#migration-status-credentials)
- [Evaluate the migration](#evaluate-the-migration)
  - [Evaluation credentials](#evaluation-credentials)
- [Unsupported features](#unsupported-features)
  - [Flags that are skipped](#flags-that-are-skipped)
  - [Flags that fail migration](#flags-that-fail-migration)
  - [Flags that are migrated with adjustments](#flags-that-are-migrated-with-adjustments)
- [How it works](#how-it-works)

---

## Migrate flags

```bash
npx @datadog/dd-flag-migration migrate   # choose "Eppo → Datadog"
```

The tool uses the [general migration workflow](README.md#step-1--migrate-flags): map each Eppo environment to one or more Datadog environments, select flags, then confirm.

New flags use Eppo-compatible bucketing, so subjects keep their percentage rollout assignments. Flags migrated before v1.7.0 use Datadog bucketing. See [Switching older flags to Eppo-compatible bucketing](#switching-older-flags-to-eppo-compatible-bucketing).

### Migration credentials

| Variable | Where to find it |
|---|---|
| `DD_API_KEY` | Datadog → Organization Settings → API Keys |
| `DD_APP_KEY` | Datadog → Organization Settings → Application Keys |
| `EPPO_API_KEY` | Eppo → Configuration → API Keys |

`DD_SITE` is optional. It sets the Datadog site, and `--datadog-site` overrides it. See [Non-US Datadog sites](README.md#non-us-datadog-sites).

Enable these scopes on the application key in **Organization Settings → Application Keys**:

| Scope | Description |
|---|---|
| `feature_flag_config_read` | View Feature Flag Configurations |
| `feature_flag_config_write` | Edit Feature Flag Configurations |
| `feature_flag_environment_config_read` | View Feature Flag Environment settings |
| `teams_read` | View Teams, to add `team:<handle>` tags |

```bash
export DD_API_KEY=...
export DD_APP_KEY=...
export EPPO_API_KEY=...

npx @datadog/dd-flag-migration migrate
```

### Team tags

Each flag gets a `team:<handle>` tag for each Eppo team that owns it, if the team matches a Datadog team. An Eppo team matches if its name, or its name as a slug (`Team A` → `team-a`), is a Datadog team handle, or if its name is a Datadog team name. Matching ignores case.

Interactive runs let you map teams that do not match. Non-interactive runs skip them.

Team tags show which team owns a flag, so you can find and filter flags by team. They do not give the team permission to edit the flag. To give permissions, use [`bulk-permissions`](README-Post-Migration.md#bulk-permission-management).

### Re-syncing existing flags

If you select an Eppo flag that is already in Datadog, the tool syncs it from Eppo. See [Re-syncing existing flags](README.md#re-syncing-existing-flags).

If the matching Datadog flag is archived, the tool restores it and keeps its flag and variant IDs. Reports list restored flags in `restoredKeys`.

#### Switching older flags to Eppo-compatible bucketing

Flags migrated before v1.7.0 use Datadog bucketing, so some subjects get a different variation than in Eppo. You cannot change the bucketing of a flag. To use Eppo-compatible bucketing, the tool must replace the flag. Interactive runs ask you. Non-interactive runs keep Datadog bucketing unless you pass `--replace-legacy-flags`.

When the tool replaces a flag, it:

- Archives the old flag. This stops its running experiments.
- Clears the targeting filters of the old flag. If you restore the old flag, its targeting filters do not come back.
- Creates a new flag with the same key and a new flag ID. Some subjects get a different variation than with the old flag. The new flag keeps the distribution channel of the old flag, and its tags follow the tag mode.
- Enables the new flag in the mapped environments. Until then, the flag serves no value.

The tool does not replace a flag that:

- Is enabled in a Datadog environment that is not mapped to an active Eppo environment.
- Has required approvals or a restriction policy. To read the restriction policy, the application key needs the `restriction_policies_read` scope.

If a replacement fails, the error tells you what the tool changed. Run the migration again with replacement on. If the new flag exists, the tool syncs it. Reports list replaced flags in `replacedKeys`.

---

## Non-interactive migrations

Pass `--interactive=false` to run the migration from CLI arguments, with no prompts. It uses the same [credentials](#migration-credentials) as an interactive migration.

The tool writes a JSON result to stdout, and all other output to stderr. You can pipe stdout to tools such as `jq`.

**Required options**

| Option | Description |
|---|---|
| `--provider Eppo` | Source provider (not case-sensitive) |
| `--datadog-site <site>` | Datadog site, such as `datadoghq.com`. Optional if `DD_SITE` is set |
| `--env-map <source,target>` | Map an Eppo environment to a Datadog environment. To map one source to more than one Datadog environment, repeat the option |
| `--feature-flag <key>` | Flag key to migrate. Repeat for each flag |

**Optional options**

| Option | Description |
|---|---|
| `--dry-run` | Preview changes without writing to Datadog |
| `--export[=<bool>]` | Export results to an `.xlsx` file in the current directory (default: `false`) |
| `--tag-mode <merge\|replace>` | `merge` (default) keeps tags that are only in Datadog. `replace` replaces them with the Eppo tags |
| `--replace-legacy-flags[=<bool>]` | Replace flags migrated before v1.7.0 with Eppo-bucketed flags (default: `false`). See [details](#switching-older-flags-to-eppo-compatible-bucketing) |

**Example**

```bash
npx @datadog/dd-flag-migration migrate --interactive=false \
  --provider Eppo \
  --datadog-site datadoghq.com \
  --env-map production,Production \
  --feature-flag my-flag
```

---

## Migration status

```bash
npx @datadog/dd-flag-migration migration-status   # choose "Eppo → Datadog"
```

You select environments, environment mappings, and flags in the same way as for a migration. The command does not change Datadog. It writes `migration-status-eppo-<timestamp>.xlsx` to the current directory, with a summary tab and one tab for each Datadog environment.

The report compares flag names, variants, environment state, defaults, targeting filters, weights, partial exposure, Eppo bucketing IDs, and audience references. It does not compare tags, permissions, restriction policies, JSON schemas, or saved filter contents.

Flags migrated before v1.7.0 use Datadog bucketing. For these flags, the same configuration does not mean the same subject assignments. Use [evaluation](#evaluate-the-migration) to check assignments.

### Migration status credentials

Set `DD_API_KEY`, `DD_APP_KEY`, and `EPPO_API_KEY`. The application key needs only the `feature_flag_config_read` and `feature_flag_environment_config_read` scopes.

---

## Evaluate the migration

See [Step 2 — Evaluate the migration](README.md#step-2--evaluate-the-migration).

To evaluate **A flag**, the tool compares the Eppo environment of `EPPO_SDK_KEY` with the Datadog environment that you select. Flags migrated before v1.7.0 use Datadog bucketing, so some subjects get a different variation than in Eppo.

### Evaluation credentials

| Variable | Required when | Where to find it |
|---|---|---|
| `DD_API_KEY`, `DD_APP_KEY` | always | Datadog → Organization Settings → API Keys and Application Keys |
| `DD_CLIENT_TOKEN` | you evaluate a migration or a client-only flag | Datadog → Organization Settings → Client Tokens |
| `EPPO_SDK_KEY` | always | Eppo → SDK Keys (server SDK key for one environment) |
| `EPPO_API_KEY` | you evaluate a flag | Eppo → Configuration → API Keys |

```bash
export DD_API_KEY=...
export DD_APP_KEY=...
export DD_CLIENT_TOKEN=...
export EPPO_SDK_KEY=...

npx @datadog/dd-flag-migration evaluate
```

---

## Unsupported features

Some Eppo features have no equivalent in Datadog. The tool skips the flag, fails it, or uses the closest equivalent. The migration results give the reason for each flag.

The tool checks the targeting of each mapped environment, including inactive environments. It ignores targeting filters that are disabled, have zero exposure, or serve only deactivated variations.

### Flags that are skipped

| Feature | Reason |
|---|---|
| `BANDIT` and `LAYER` flags | The tool does not support these flag types. |
| `SWITCHBACK` targeting filters | Datadog has no switchback targeting. |

### Flags that fail migration

A flag fails if Datadog cannot assign its subjects in the same way as Eppo. The tool does not write the flag.

| Case | How to fix it |
|---|---|
| The targeting that the tool writes needs an audience that the tool cannot copy to a saved filter | Fix the audience. The **Saved Filters** tab of the migration report gives the reason. |
| A targeting filter excludes an audience (`is not in`) | Migrate the flag manually. Datadog saved filters cannot be negated. |
| All active variations of a percentage rollout have zero weight | Give one variation a weight in Eppo. |
| Eppo returns no variation weight IDs for a percentage rollout | Use an Eppo API version that returns them. They set the bucketing order. |
| Two targeting filters get the same key | Change the key of one Eppo targeting filter. Datadog targeting filter keys must be unique in the org. |
| A Datadog flag with the same key was not migrated from Eppo | Rename or delete the Datadog flag. The tool never overwrites it. |
| The Eppo flag is linked to a Datadog flag with a different key | Use the same key. The key is part of the Eppo bucketing. |
| A flag migrated before v1.7.0 has no default for all subjects in the Eppo production environment or in another active environment | Set a default variation in Eppo. These flags use Datadog bucketing, which needs a default variant. |

### Flags that are migrated with adjustments

| Feature | What the tool does |
|---|---|
| JSON variants that are top-level arrays | Changes `[...]` to `{ "value": [...] }`, because Datadog JSON values must be objects. |
| JSON flag schemas | Clears the Datadog schema on re-migration. Eppo has no flag schemas. |
| Environments without a default | Sets no default in Datadog. Subjects that match no targeting get the fallback value from your code, as in Eppo. Datadog cannot clear a default, so if you remove an Eppo default after the migration, Datadog keeps its default. |

---

## How it works

For each selected flag, the tool:

- Reads the variations and targeting filters from Eppo. It ignores disabled targeting filters and deactivated variations.
- Creates the flag in Datadog with Eppo-compatible bucketing. It sends the Eppo weights and IDs, so Datadog assigns subjects in the same way as Eppo.
- Converts partial exposure to a rollout that starts immediately.
- Sets the default variant of each environment where Eppo has one, before it enables an environment.
- Enables the flag in each Datadog environment that is mapped to an active Eppo environment.

When you re-migrate a flag, the tool syncs the name and the targeting of each mapped environment. Flags migrated before v1.7.0 keep Datadog bucketing and their targeting filter keys. To change them, [replace the flag](#switching-older-flags-to-eppo-compatible-bucketing).
