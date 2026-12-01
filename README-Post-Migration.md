# Post-migration actions

Use these commands to manage flags after you migrate them to Datadog. For installation and the main commands (`migrate`, `migration-status`, and `evaluate`), see the [main README](README.md).

```bash
# add or remove team permissions
npx @datadog/dd-flag-migration bulk-permissions

# enable migrated flags in one or more environments
npx @datadog/dd-flag-migration bulk-enable

# sync tags from your source provider to migrated flags
npx @datadog/dd-flag-migration sync-tags
```

The tool reads credentials from environment variables. Each section gives the variables and application key scopes that the command needs.

Each command writes an `.xlsx` report to the current directory, with the result for each flag.

---

## Bulk permission management

To add or remove Datadog team permissions on migrated flags:

```bash
npx @datadog/dd-flag-migration bulk-permissions
```

This command needs `DD_API_KEY` and `DD_APP_KEY`. The application key needs the `feature_flag_config_read`, `teams_read`, `restriction_policies_read`, and `restriction_policies_write` scopes.

You select flags and teams, and then:

- **Add teams**: gives each team the `editor` (default) or `contributor` relation. You cannot give a team `viewer`, because all users in the organization have it.
- **Remove teams**: removes the teams from all relations. Other principals do not change.

You can also sync `team:<handle>` tags. The tool adds the tag when it adds a team, and removes the tag when it removes a team. Team tags show which team owns the flag, so you can find and filter flags by team. They do not give access. Only the permissions give access.

To select the flags of one LaunchDarkly project, type its tag, such as `project:my-ld-project`, and press **Ctrl+A**. If a team already has the permission, the tool changes nothing, so you can safely run the command again.

---

## Bulk environment enablement

To enable migrated flags in one or more Datadog environments:

```bash
npx @datadog/dd-flag-migration bulk-enable
```

This command needs `DD_API_KEY` and `DD_APP_KEY`. The application key needs the `feature_flag_config_read`, `feature_flag_config_write`, and `feature_flag_environment_config_read` scopes.

To hide the flags that are already enabled in all selected environments, use the **needs-enabling** filter. Then press **Ctrl+A** to select all visible flags.

If an environment needs approval, the tool sends an approval request. To bypass approvals, add the `feature_flag_approvals_override` scope.

---

## Tag sync

To sync tags from Eppo or LaunchDarkly to the migrated Datadog flags:

```bash
npx @datadog/dd-flag-migration sync-tags
```

This command needs `DD_API_KEY`, `DD_APP_KEY`, and `EPPO_API_KEY` or `LAUNCHDARKLY_API_KEY`. The application key needs the `feature_flag_config_read`, `feature_flag_config_write`, `feature_flag_environment_config_read`, and `teams_read` scopes.

The tool syncs only flags that are already in Datadog. Datadog → Datadog migrations do not use `sync-tags`, because `migrate` syncs tags on each run.

### Sync strategies

- **Additive Merge** (default): adds the source tags. The tool does not remove tags.
- **Full Replace**: replaces the Datadog tags with the source tags. The tool removes tags that are only in Datadog.

### Which tags get synced

- **Eppo**: the `tag_names` of the flag.
- **LaunchDarkly**: the tags of the flag, and the `project:<key>` tag that links the flag to its project. The tool does not add team tags, and **Full Replace** removes them. To add or remove team tags, use [`bulk-permissions`](#bulk-permission-management). That command also changes team access.

### Non-interactive mode

Pass `--interactive=false` to run the tag sync from CLI arguments. The tool writes a JSON result to stdout, with the report path in `exportPath`. It writes all other output to stderr.

**Required options**

| Option | Description |
|---|---|
| `--provider <Eppo\|LaunchDarkly>` | Source provider (not case-sensitive) |
| `--datadog-site <site>` | Datadog site, such as `datadoghq.com` |
| `--feature-flag <key>` | Flag key to sync. Repeat for each flag |
| `--project <key>` | LaunchDarkly project key *(LaunchDarkly only)* |

**Optional options**

| Option | Description |
|---|---|
| `--dry-run` | Preview tag changes without writing to Datadog |
| `--tag-mode <additive\|replace>` | Sync strategy (default: `additive`). `merge` and `full` are aliases |

**Examples**

Preview an additive tag sync for an Eppo flag:

```bash
npx @datadog/dd-flag-migration sync-tags --interactive=false \
  --provider Eppo \
  --datadog-site datadoghq.com \
  --dry-run \
  --feature-flag my-flag
```

Replace the tags of two LaunchDarkly flags:

```bash
npx @datadog/dd-flag-migration sync-tags --interactive=false \
  --provider LaunchDarkly \
  --project my-ld-project \
  --datadog-site datadoghq.com \
  --tag-mode replace \
  --feature-flag flag-one \
  --feature-flag flag-two
```
