---
doc_id: reference/shortcuts-and-dock
audience: user
mode: mixed
review_policy: contract
stability: stable
covers_surfaces: ['shortcut:ctrl+alt+b', 'shortcut:ctrl+alt+c', 'shortcut:shift+down']
covers_sources: []
---
# Shortcuts and dock reference

<!-- pi-docs:begin name="shortcut-contracts" generator="scripts/docs/generate.mjs" -->
| Shortcut | Availability | Default | Description | Provenance |
| --- | --- | --- | --- | --- |
| `ctrl+alt+b` | `dock:ctrl+alt+b` | no | Open focused background task footer dock | `src/extension.ts:873` |
| `ctrl+alt+c` | `always` | yes | Clear finished background task footer notices (terminal-dependent fallback for /bg-clear) | `src/extension.ts:881` |
| `shift+down` | `dock:shift+down` | yes | Open focused background task footer dock | `src/extension.ts:864` |
<!-- pi-docs:end name="shortcut-contracts" -->

## Registered shortcuts

`PI_BG_DOCK_SHORTCUT` selects exactly one dock binding:

| Value | Registered dock key | Footer hint | Default |
|---|---|---|---|
| `shift+down` | `Shift+Down` | `Shift↓` | yes |
| `ctrl+alt+b` | `Ctrl+Alt+B` | `CtrlAltB` | no |
| `off` | none | `/tasks` | no |

Only the configured literal key is registered, so selecting the alternate key or `off` avoids a Shift+Down conflict with another extension rather than merely hiding a label. Invalid, blank, differently cased, or whitespace-bearing values fail extension load with `pi_bg_config_invalid`; they do not fall back to Shift+Down. The setting is re-read on `/reload`.

`Ctrl+Alt+C` is separate and remains registered in all three modes. It clears finished background task footer notices as an optional terminal-dependent fallback for [`/bg-clear`](../commands/bg-clear.md). If a terminal does not deliver it, use `/bg-clear`, the canonical command path.

## Footer states

The footer appears when there are running tasks or unseen finished tasks. Count labels are:

- `running` for active tasks;
- `failed` for status `failed`;
- `stopped` for status `killed`;
- `done` for status `completed`.

Examples:

```text
bg 1 running · Shift↓
bg 1 running · CtrlAltB
bg 1 running · /tasks
bg 1 done · Shift↓ · /bg-clear
bg 1 running · 1 failed · 1 stopped · 1 done · Shift↓ · /bg-clear
bg 1 running · focused
```

The `/bg-clear` hint is hidden while the dock is open, where the entry hint becomes `focused`. A finished task's badge is marked seen when its detail view opens; `/bg-clear` or `Ctrl+Alt+C` marks all currently unseen finished tasks seen. Merely opening the list view or closing the dock does not clear badges.

`PI_BG_FOOTER_DISPLAY` chooses how much the footer shows:

| Value | Footer | Default |
|---|---|---|
| `all` | running and unseen finished counts | yes |
| `running` | running count only, without the `/bg-clear` hint | no |
| `off` | nothing | no |

This is a display setting only. Completion notifications and wake-ups still arrive, finished tasks stay unread, and `/tasks`, `/bg-tasks`, `/bg-clear`, and the dock shortcut keep working. With `off`, a failed task is visible only through its notification and the dock. Invalid values fail extension load with `pi_bg_config_invalid`, and the setting is re-read on `/reload`.

## Colors

The footer and the dock use the active Pi theme, including light, dark, and custom themes. To change their colors, select or edit a [Pi theme](https://github.com/earendil-works/pi-coding-agent); the package has no separate color setting.

## Dock entry points

- the configured `Shift+Down` or `Ctrl+Alt+B` key, unless set to `off`;
- [`/tasks`](../commands/task-manager.md);
- [`/bg-tasks`](../commands/task-manager.md).

All enabled entry points open the same task manager when an interactive UI is available. The commands remain available with the shortcut off and are the conflict-free fallback.

## Rerun and reload survival

`R` reruns only ordinary shell tasks. If the selected task used `surviveReload:true`, rerun preserves that opt-in but deliberately creates a new execution with a new task id and launch nonce. It resolves the current activation's shell policy and captures current timeout/output-cap configuration; it never reuses or restarts the selected process. Delegate and Fusion rows remain typed-workflow refusals.

A currently running opted ordinary task that crosses a supported real reload remains the same row/id/PID/output path in the fresh dock. The dock does not scan metadata or adopt PIDs.

## Dock output detail

The detail view follows a UI-only 128 KiB tail buffer, refreshes once per second while following, and shows up to 12 output lines. Scrolling up pauses following; reaching the bottom or pressing `r` resumes it.

The dock uses at most 90% of the terminal height and always keeps its key hints visible. On a short terminal it shows fewer tasks or output lines, and the detail view leaves out facts shown elsewhere: the name and id (in the panel title) and the model, context, token, and tool rows (in the task list).

## Related docs

- [`/bg-clear`](../commands/bg-clear.md)
- [`/tasks` and `/bg-tasks`](../commands/task-manager.md)
- [Host UI and telemetry](../subsystems/host-ui-and-telemetry.md)

## Source ownership/reference

Shortcut and footer implementation is owned by [host-ui-and-telemetry](../subsystems/host-ui-and-telemetry.md).
