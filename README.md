# Datadog Feature Flag Migration Tool

A CLI tool that migrates feature flags from your current provider to [Datadog Feature Flags](https://docs.datadoghq.com/getting_started/feature_flags/). It also evaluates the flags in both platforms, so you can verify the migration before you switch.

**Supported providers:** Eppo, LaunchDarkly, and another Datadog org

---

## Guides

| Guide | Description |
|---|---|
| [Eppo → Datadog](README-Eppo.md) | Migrate flags from Eppo |
| [LaunchDarkly → Datadog](README-LaunchDarkly.md) | Migrate flags from LaunchDarkly |
| [Datadog → Datadog](README-Datadog.md) | Copy flags between Datadog orgs, and compare two orgs with `org-diff` |
| [Handling large migrations](README-Large-Migrations.md) | Split a large flag set across multiple runs and track progress with `migration-status` |
| [Post-migration actions](README-Post-Migration.md) | Bulk management of migrated flags: team permissions, environment enablement, and tag sync |
| [Evaluate flags without APM or Infrastructure Monitoring](README-Without-APM.md) | Configure the Datadog Agent and your services to evaluate flags with APM tracing and Infrastructure Monitoring turned off |

---

## Prerequisites

- [Node.js](https://nodejs.org/) v18 or later

---

## Installation

Run without installing using `npx`:

```bash
# migrate flags
npx @datadog/dd-flag-migration migrate

# check migration coverage and sync status
npx @datadog/dd-flag-migration migration-status

# evaluate migrated flags
npx @datadog/dd-flag-migration evaluate
```

### Contributing / running from source

See [CONTRIBUTING.md](CONTRIBUTING.md).

---

## Step 1 — Migrate flags

```bash
npx @datadog/dd-flag-migration migrate
```

The tool asks you to:

1. **Select your migration**: Eppo → Datadog, LaunchDarkly → Datadog, or Datadog → Datadog.
2. **Map environments**: link each source environment, such as `production`, to one or more Datadog environments.
3. **Select flags**: choose the flags to migrate. Press **Ctrl+A** to select all visible flags.
4. **Confirm**: the tool creates new flags, syncs existing flags, and enables them in the mapped environments.

Each migration guide gives the steps for its source:

- [Eppo → Datadog workflow](README-Eppo.md#migrate-flags)
- [LaunchDarkly → Datadog workflow](README-LaunchDarkly.md#migrate-flags)
- [Datadog → Datadog workflow](README-Datadog.md#migrate-flags)

The tool reads credentials and the Datadog site from environment variables. See the credentials section of your [migration guide](#guides). For scripted runs, see [Scripted migrations](#scripted-migrations).

### Migration results

When the migration completes, the tool saves a record to `~/.dd-flag-migration/migration-<timestamp>.json`. To export the results to an `.xlsx` file, pass `--export`. If you do not pass `--export`, interactive runs ask you.

The `.xlsx` file has a tab for flag results and a **Saved Filters** tab. The Saved Filters tab lists each Eppo audience, LaunchDarkly segment, or source-org saved filter with one of these statuses:

- **Created**: the tool created a new saved filter.
- **Reused**: the tool updated an existing saved filter.
- **Skipped**: the tool did not write the saved filter. The Details column gives the reason.
- **Failed**: the tool could not write the saved filter. The Details column gives the error.

A flag fails if the targeting that the tool writes needs a saved filter that the tool could not migrate. The tool does not write the flag. The migration record stores the saved filter results in `savedFilters`.

### Large migrations

You can migrate a large flag set in several runs, stop a run and continue it later, and check progress with `migration-status`. See [Handling large migrations](README-Large-Migrations.md).

### Re-syncing existing flags

If you select a flag that is already in Datadog, the tool syncs it from the source. The source stays the source of truth. You can continue to edit flags in the source and run `migrate` again until you switch.

**Re-syncing can overwrite changes made directly in Datadog.** To keep those changes, do not select the flag. Use `--dry-run` to preview updates. Use `--tag-mode` to merge or replace existing Datadog tags.

Your [migration guide](#guides) tells you what the tool syncs and how it matches existing flags.

### Scripted migrations

Pass `--interactive=false` to run the migration from CLI arguments, with no prompts. A non-interactive run exits with code 1 if a flag fails. Your migration guide gives the options and examples:

- [Eppo → Datadog](README-Eppo.md#non-interactive-migrations)
- [LaunchDarkly → Datadog](README-LaunchDarkly.md#non-interactive-migrations)
- [Datadog → Datadog](README-Datadog.md#non-interactive-migrations)

### Dry run

To preview the changes without writing to Datadog:

```bash
npx @datadog/dd-flag-migration migrate --dry-run
```

The tool writes the API requests it would send to `dry-run-<timestamp>.json` in the current directory.

---

## Step 2 — Evaluate the migration

After you migrate flags, evaluate them in your source provider and in Datadog with the same inputs, and compare the results:

```bash
npx @datadog/dd-flag-migration evaluate
```

You can evaluate one of these:

- **A migration**: a quick check of each flag in a previous migration for one test subject. Use it after each migration run to find targeting that did not migrate correctly.
- **A flag**: a full check of the percentage rollouts of one flag, for many random subjects (10,000 by default). Use it before you switch a flag that splits traffic, to make sure that subjects keep their variant. The command exits with code 1 if a subject gets a different value. Available for flags migrated from Eppo.

The tool reads credentials from environment variables. See the evaluation credentials in the [Eppo](README-Eppo.md#evaluation-credentials) or [LaunchDarkly](README-LaunchDarkly.md#evaluation-credentials) guide.

### Flags

Use these options instead of the prompts, for example in scripted runs.

| Flag | Applies to | Description |
|---|---|---|
| `--target=<migration\|flag>` | both | Choose what to evaluate. Inferred from the other flags when omitted |
| `--flag-environment=<name>` | both | Datadog environment to evaluate against |
| `--datadog-site=<site>` | both | Datadog site |
| `--use-latest-migration` | migration | Use the most recent migration file |
| `--test-subject-id=<id>` | migration | Subject ID to evaluate |
| `--provider=eppo` | flag | Source provider of the flag. Only `eppo` is supported |
| `--flag=<key>` | flag | Key of the flag to evaluate |
| `--subjects=<n>` | flag | Number of random subjects (default: 10,000) |
| `--export` | flag | Export every evaluation to an `.xlsx` file. If omitted, interactive runs ask you |

Evaluate the latest migration:

```bash
npx @datadog/dd-flag-migration evaluate \
  --use-latest-migration \
  --test-subject-id=user-123 \
  --flag-environment=production \
  --datadog-site=datadoghq.com
```

Evaluate one flag migrated from Eppo:

```bash
npx @datadog/dd-flag-migration evaluate \
  --target=flag \
  --provider=eppo \
  --flag=my-flag \
  --flag-environment=production \
  --datadog-site=datadoghq.com
```

Provider-specific evaluation details:

- [Evaluate an Eppo migration](README-Eppo.md#evaluate-the-migration)
- [Evaluate a LaunchDarkly migration](README-LaunchDarkly.md#evaluate-the-migration)

### How evaluation works

The tool makes test cases from the targeting rules of each flag: inputs that match each rule and inputs that do not. It evaluates each test case in both platforms with the same subject and attributes. To evaluate a migration, you can also give your own test cases in a CSV file.

- **A migration** uses the source provider's SDK and the Datadog precomputed assignments for your test subject (with `DD_CLIENT_TOKEN`).
- **A flag** uses the Eppo SDK and the Datadog configuration of the flag, from the flag's distribution channel. It compares the variant of each subject, so it also checks percentage rollouts.

---

## Migration status

To make a read-only migration status report:

```bash
npx @datadog/dd-flag-migration migration-status

# When running from this repository:
yarn migration-status
```

- [Eppo → Datadog migration status](README-Eppo.md#migration-status)
- [LaunchDarkly → Datadog migration status](README-LaunchDarkly.md#migration-status)
- [Datadog → Datadog migration status](README-Datadog.md#migration-status)

To track progress across migration runs, see [Handling large migrations](README-Large-Migrations.md#check-migration-status).

---

## Configuration

The tool saves only your Datadog site to `~/.dd-flag-migration/config.json`. It **never** reads or writes credentials in this file. Set credentials as environment variables.

### Non-US Datadog sites

If your Datadog organization is on a regional site, such as EU or US5, pass the site for one run:

```bash
npx @datadog/dd-flag-migration evaluate --datadog-site=datadoghq.eu
```

To set a default site for interactive runs, add it to your config:

```json
{
  "datadogSite": "datadoghq.eu"
}
```

| Site | `datadogSite` value |
|---|---|
| US1 (default) | `datadoghq.com` |
| EU | `datadoghq.eu` |
| US3 | `us3.datadoghq.com` |
| US5 | `us5.datadoghq.com` |
| AP1 | `ap1.datadoghq.com` |

---

## Unsupported features

Some source features have no equivalent in Datadog. The tool skips or fails the flag, or uses the closest equivalent. The migration results give the reason. See the unsupported features in each guide:

- [Eppo → Datadog unsupported features](README-Eppo.md#unsupported-features)
- [LaunchDarkly → Datadog unsupported features](README-LaunchDarkly.md#unsupported-features)
- [Datadog → Datadog unsupported features](README-Datadog.md#unsupported-features)
