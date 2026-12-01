# Handling large migrations

This guide tells you how to migrate a large flag set in several `migrate` runs, and how to use `migration-status` to check progress between runs. For installation and the steps that all migrations share, see the [main README](README.md).

---

## Contents

- [Migrate in batches](#migrate-in-batches)
  - [Select the remaining flags](#select-the-remaining-flags)
  - [Stop and resume](#stop-and-resume)
- [Check migration status](#check-migration-status)
  - [Statuses](#statuses)
- [Fix flags that need another run](#fix-flags-that-need-another-run)

---

## Migrate in batches

```bash
npx @datadog/dd-flag-migration migrate
```

Each run migrates only the flags that you select. You can migrate a large flag set in several runs.

### Select the remaining flags

To select the flags for the next run, filter the flag list by `not-yet-migrated`, then press **Ctrl+A** to select all visible flags. The categories for each migration are in its guide:

- [Eppo → Datadog advanced filtering](README-Eppo.md#advanced-filtering)
- [LaunchDarkly → Datadog advanced filtering](README-LaunchDarkly.md#advanced-filtering)
- [Datadog → Datadog advanced filtering](README-Datadog.md#advanced-filtering)

For Datadog → Datadog migrations, you can also [filter by tag](README-Datadog.md#filtering-by-tag), for example to migrate one team at a time.

### Stop and resume

If you stop a migration, the tool saves the flags that it completed to `~/.dd-flag-migration/migration-<timestamp>.json`. To continue, run `migrate` again and select the `not-yet-migrated` flags.

The flag that was in progress when you stopped can be in Datadog but not fully migrated. It does not show as `not-yet-migrated`. To find it, run [`migration-status`](#check-migration-status).

---

## Check migration status

```bash
npx @datadog/dd-flag-migration migration-status
```

The report shows which flags are migrated, and if each migrated flag still matches the source. Run it between batches, and again before you switch. The command does not change Datadog.

Each guide gives the steps, report, and credentials for its migration:

- [Eppo → Datadog migration status](README-Eppo.md#migration-status)
- [LaunchDarkly → Datadog migration status](README-LaunchDarkly.md#migration-status)
- [Datadog → Datadog migration status](README-Datadog.md#migration-status)

### Statuses

For Eppo → Datadog and LaunchDarkly → Datadog, the report gives each flag one of these statuses:

| Status | Meaning |
|---|---|
| **Not yet migrated** | The tool found no linked Datadog flag |
| **Partially migrated** | A linked Datadog flag exists, but at least one mapped environment is not migrated |
| **Out of sync** | The flag is migrated, but its configuration is different from the source |
| **In sync** | The flag is migrated and matches the source in all selected mappings |
| **Needs review** | The tool cannot verify the flag. The report gives the reason |

For Datadog → Datadog statuses, see [Org diff](README-Datadog.md#org-diff).

---

## Fix flags that need another run

Run `migrate` again for the flags that need it:

- **Not yet migrated**: filter by `not-yet-migrated` and press **Ctrl+A**.
- **Partially migrated** or **Out of sync**: select the flags again. The tool syncs them from the source. See [Re-syncing existing flags](README.md#re-syncing-existing-flags).
- **Needs review**: read the details in the report before you run `migrate` again.

Re-syncing can overwrite changes made directly in Datadog. Use [`--dry-run`](README.md#dry-run) to preview updates.
