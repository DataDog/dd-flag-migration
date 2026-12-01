# Datadog → Datadog migration

This guide tells you how to copy feature flags from one Datadog org (the source) to another (the target), and how to compare two orgs. For installation and the steps that all migrations share, see the [main README](README.md). To manage migrated flags in bulk, see [Post-migration actions](README-Post-Migration.md).

The tool reads credentials from environment variables. Each section gives the variables that it needs. The tool never saves credentials.

---

## Contents

- [Migrate flags](#migrate-flags)
  - [Migration credentials](#migration-credentials)
  - [Filtering by tag](#filtering-by-tag)
  - [Advanced filtering](#advanced-filtering)
  - [Saved filters](#saved-filters)
  - [What is synced](#what-is-synced)
- [Non-interactive migrations](#non-interactive-migrations)
- [Migration status](#migration-status)
- [Org diff](#org-diff)
- [Unsupported features](#unsupported-features)

---

## Migrate flags

```bash
npx @datadog/dd-flag-migration migrate   # choose "Datadog → Datadog"
```

The tool uses the [general migration workflow](README.md#step-1--migrate-flags):

1. **Select source org environments**.
2. **Link environments**: map each source environment to one or more target org environments.
3. **Select flags**: if a flag key is already in the target org, the tool syncs that flag.

### Migration credentials

| Variable | Description |
|---|---|
| `SOURCE_DD_API_KEY`, `SOURCE_DD_APP_KEY`, `SOURCE_DD_SITE` | API key, application key, and site of the org that you copy flags **from** |
| `TARGET_DD_API_KEY`, `TARGET_DD_APP_KEY`, `TARGET_DD_SITE` | API key, application key, and site of the org that you copy flags **to** |

All six variables are necessary. The tool ignores `DD_API_KEY`, `DD_APP_KEY`, and `DD_SITE`. You cannot use `DD_BASE_URL` or `DD_HTTP_HEADERS`, because they apply to both orgs.

Enable these scopes on the application keys in **Organization Settings → Application Keys** of each org:

| Scope | Required on | Description |
|---|---|---|
| `feature_flag_config_read` | both keys | View Feature Flag Configurations |
| `feature_flag_environment_config_read` | both keys | View Feature Flag Environment settings |
| `feature_flag_config_write` | target key | Edit Feature Flag Configurations |

```bash
export SOURCE_DD_API_KEY=...
export SOURCE_DD_APP_KEY=...
export SOURCE_DD_SITE=datadoghq.com
export TARGET_DD_API_KEY=...
export TARGET_DD_APP_KEY=...
export TARGET_DD_SITE=datadoghq.eu

npx @datadog/dd-flag-migration migrate   # choose "Datadog → Datadog"
```

### Filtering by tag

The flag list shows the source org tags of each flag. To show only the flags with a tag, type the tag, such as `team:checkout`. To match more than one tag, separate the tags with spaces. Then press **Ctrl+A** to select all visible flags.

### Advanced filtering

In the flag list, you can filter flags by these categories:

| Category | Applies when |
|---|---|
| **previously-migrated** | A flag with the same key is in the target org. Its targeting can be different |
| **not-yet-migrated** | No flag with the same key is in the target org |

### Saved filters

The tool copies the saved filters that the selected flags use. If the tool copied a saved filter before, it updates that saved filter. The tool never deletes saved filters from the target org.

If a flag's targeting uses a saved filter that the tool cannot copy, the flag fails and the tool does not write it.

If the target org has a saved filter with the same name, which the tool did not copy, you can:

- **Skip** the saved filter.
- **Add a prefix** to the name of the copied saved filter.
- **Adopt** the existing saved filter. The tool replaces its targeting with the source targeting, and keeps it in sync on later runs.

**Adopting a saved filter changes the evaluation of each target org flag that uses it.** The tool tells you if a flag uses the saved filter before you adopt it. Non-interactive runs skip all name conflicts.

### What is synced

The tool matches flags by key, and copies variant keys without changes. On each run, it syncs:

- The name, description, JSON schema, distribution channel, and tags. Tags follow `--tag-mode` or the tag prompt.
- The targeting and default variant of each mapped environment that is enabled in the source org.
- The state of each mapped environment: enabled or disabled, as in the source org.

See [Re-syncing existing flags](README.md#re-syncing-existing-flags).

---

## Non-interactive migrations

Pass `--interactive=false` to run the migration from CLI arguments, with no prompts. It uses the same [credentials](#migration-credentials) as an interactive migration. The sites come from `SOURCE_DD_SITE` and `TARGET_DD_SITE`, so you cannot use `--datadog-site`.

The tool writes a JSON result to stdout, and all other output to stderr. You can pipe stdout to tools such as `jq`.

**Required options**

| Option | Description |
|---|---|
| `--provider Datadog` | Copy flags from the `SOURCE_DD_*` org to the `TARGET_DD_*` org (not case-sensitive) |
| `--env-map <source,target>` | Map a source org environment to a target org environment. To map one source to more than one target environment, repeat the option |
| `--feature-flag <key>` | Flag key to migrate. Repeat for each flag |

**Optional options**

| Option | Description |
|---|---|
| `--dry-run` | Preview changes without writing to the target org |
| `--export[=<bool>]` | Export results to an `.xlsx` file in the current directory (default: `false`) |
| `--tag-mode <merge\|replace>` | `merge` (default) keeps tags that are only in the target org. `replace` replaces them with the source org tags |

**Example**

```bash
npx @datadog/dd-flag-migration migrate --interactive=false \
  --provider Datadog \
  --env-map Production,Production \
  --env-map Staging,Staging \
  --feature-flag flag-one
```

---

## Migration status

```bash
npx @datadog/dd-flag-migration migration-status   # choose "Datadog → Datadog"
```

This command makes the same report as [Org diff](#org-diff).

---

## Org diff

To compare the flags of two Datadog orgs:

```bash
npx @datadog/dd-flag-migration org-diff
```

The command uses the same `SOURCE_DD_*` and `TARGET_DD_*` variables as a [migration](#migration-credentials). Both application keys need the `feature_flag_config_read` and `feature_flag_environment_config_read` scopes. The command does not change either org, and it does not treat one org as the source of truth.

You select environments, environment mappings, and flags. The tool pairs flags by key and compares:

- The name, description, value type, distribution channel, tags, and variants.
- For each environment pair: the state, default variant, environment override, and targeting.

The tool compares targeting by behavior: filter order, rules, and rollout weights. It does not compare filter keys and names, or saved filter contents. It does not compare targeting in environments that are disabled in both orgs.

The tool writes `org-diff-<source-site>-<target-site>-<timestamp>.xlsx` to the current directory, with a summary tab and one tab for each environment pair. To fix differences, decide which org is correct. Then run `migrate` with **Datadog → Datadog**, and use that org as the source.

---

## Unsupported features

| Feature | What the tool does |
|---|---|
| Progressive rollouts, scheduled rollouts, experiments, and environment overrides | Skips the flag. The tool cannot copy this state between orgs. For existing flags, it checks only environments that are enabled in the source org. |
| Restriction policies and team permissions | Does not copy them. To give team permissions in the target org, use [`bulk-permissions`](README-Post-Migration.md#bulk-permission-management). |
