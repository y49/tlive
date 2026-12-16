# Manual hook install (no plugin CLI)

Use `tlive setup` to configure IM and register plugins. The Claude plugin
includes hooks. For older Claude CLIs, merge the fallback below. The Codex
plugin includes skills only. For Orca or another host that runs vendor
hooks, follow [Codex and Antigravity](#codex-and-antigravity).

## Claude Code — `~/.claude/settings.json`

Merge the `hooks` block below into your existing `~/.claude/settings.json`
(create the file with `{}` if it doesn't exist yet; if you already have
`hooks` entries for other tools, merge event-by-event instead of
overwriting).

```json
{
  "hooks": {
    "PermissionRequest":  [{ "matcher": "*", "hooks": [{ "type": "command", "command": "tlive hook permission-request", "timeout": 86400 }] }],
    "PermissionDenied":   [{ "matcher": "*", "hooks": [{ "type": "command", "command": "tlive hook permission-denied" }] }],
    "Stop":               [{ "hooks": [{ "type": "command", "command": "tlive hook stop", "async": true, "asyncRewake": true, "timeout": 1860 }] }],
    "PostToolUse":        [{ "matcher": "*", "hooks": [{ "type": "command", "command": "tlive hook post-tool-use" }] }],
    "Notification":       [{ "hooks": [{ "type": "command", "command": "tlive hook notification" }] }],
    "UserPromptSubmit":   [{ "hooks": [{ "type": "command", "command": "tlive hook user-prompt-submit" }] }],
    "SessionStart":       [{ "hooks": [{ "type": "command", "command": "tlive hook session-start" }] }],
    "SessionEnd":         [{ "hooks": [{ "type": "command", "command": "tlive hook session-end" }] }],
    "PostToolUseFailure": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "tlive hook post-tool-use-failure" }] }],
    "StopFailure":        [{ "hooks": [{ "type": "command", "command": "tlive hook stop-failure" }] }],
    "SubagentStart":      [{ "hooks": [{ "type": "command", "command": "tlive hook subagent-start" }] }],
    "SubagentStop":       [{ "hooks": [{ "type": "command", "command": "tlive hook subagent-stop" }] }]
  }
}
```

Approval gating only happens in `mode: full` or `mode: all` (remote approval —
opt-in via `tlive mode full`, or `tlive mode all` to also hold sub-agent
approvals); tlive's default posture is `notify`, where the shim passes every
`PermissionRequest` through untouched and prompts stay 100% local. When it is
on, approval gating on Claude Code rides `PermissionRequest`, which runs in
PARALLEL with the local permission dialog for a main-session request: both are
live, first answer wins, and a local answer releases the remote card within
seconds. (A held sub-agent request under `all` is the one exception — Claude
Code decides whether to build its dialog only after the hook returns, so there
is no local dialog to race until the window ends.) The 24-hour `timeout` is
what keeps the remote card answerable while you're away from the keyboard.

`tlive hook <event>` must resolve on `PATH` (the same binary `tlive setup`
installs). No further action needed on the Claude Code side — hooks fire as
soon as `settings.json` is saved.

You won't get the `tlive` skill or the `/tlive:url` / `/tlive:status` slash
commands this way (those only ship inside the plugin) — `tlive status` and
`tlive url` from the CLI cover the same ground.

## Codex and Antigravity

Back up each file first. Run `tlive --version` and `tlive --help` to check
that the installed CLI matches this guide and lists both vendor flags. The host
must resolve that same executable on PATH. For a GUI with a different PATH,
replace `tlive` in the commands with its quoted absolute path.

Start with `tlive mode notify`. For Feishu, configure the bot and destination
chat in `tlive setup`. Restrict `allowedSenders` in `~/.tlive/config.json`
to your own Feishu open ID before enabling control. An empty list permits
all senders. Merge settings into existing objects, preserving other fields.
For Codex hook mode, disable the default app-server companion to avoid
duplicate events. Omit the codex setting for Antigravity alone.

```json
{
  "codex": { "companion": false },
  "allowedSenders": [{ "channel": "feishu", "userId": "ou_REPLACE_ME" }]
}
```

Use `$TLIVE_HOME/config.json` if overridden. Run `tlive stop`, then
`tlive start` and `tlive status`. A companion disabled by configuration is
expected in Codex hook mode. Plugin health and companion state do not
confirm hook delivery.

### Codex

In `~/.codex/hooks.json` (or `$CODEX_HOME/hooks.json`), append each group to
the corresponding event array inside `hooks`, creating missing keys. Update
existing tlive groups in place. Preserve other groups and their order.

```json
{
  "hooks": {
    "SessionStart": [{"hooks": [{"type": "command", "command": "tlive hook --codex session-start"}]}],
    "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "tlive hook --codex user-prompt-submit"}]}],
    "PermissionRequest": [{"hooks": [{"type": "command", "command": "tlive hook --codex permission-request", "timeout": 86400}]}],
    "PostToolUse": [{"hooks": [{"type": "command", "command": "tlive hook --codex post-tool-use"}]}],
    "Stop": [{"hooks": [{"type": "command", "command": "tlive hook --codex stop"}]}],
    "Interrupt": [{"hooks": [{"type": "command", "command": "tlive hook --codex interrupt", "timeout": 3}]}],
    "SessionEnd": [{"hooks": [{"type": "command", "command": "tlive hook --codex session-end", "timeout": 3}]}]
  }
}
```

Open Codex with the same configuration as your host. Use `/hooks` to
inspect each source and command, trust the intended definitions and confirm
they are enabled. Review again after edits. Never copy trust hashes.
[Codex hook reference](https://developers.openai.com/codex/hooks/) covers
version-dependent events. Interrupt cancels a turn. SessionEnd removes
the session and may arrive later than switching conversations.

### Antigravity

Merge a unique top-level name into `~/.gemini/config/hooks.json` or the
workspace's `.agents/hooks.json`. Install in one location only. Check
the bundled agy-customizations guide for the active customization root.

```json
{
  "tlive": {
    "SessionStart": [{"type": "command", "command": "tlive hook --antigravity session-start"}],
    "PreInvocation": [{"type": "command", "command": "tlive hook --antigravity user-prompt-submit"}],
    "PreToolUse": [{"matcher": "run_command|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|call_mcp_tool", "hooks": [{"type": "command", "command": "tlive hook --antigravity permission-request", "timeout": 3600}]}],
    "PostToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": "tlive hook --antigravity post-tool-use"}]}],
    "Stop": [{"type": "command", "command": "tlive hook --antigravity stop"}]
  }
}
```

PreInvocation runs before each model call. This host reports cancellation
via Stop and has no SessionEnd in its documented event set. PreToolUse
returns `ask` in both `off` and `notify`, respecting native cached decisions.
When tlive holds an Antigravity call, the card shows the command's working
directory or the proposed changes, including supported multi-edit batches.
If the session or operation is unclear, or the preview omits or masks
essential details, **Review locally** offers only **Deny** and **Answer at
the terminal instead**. Older approval actions on these requests hand back
control without granting access or changing trust.

For a complete preview and identified session, an explicit remote approval
returns `auto_approve` for that call only. Antigravity still enforces explicit
permission rules. Session grants and `/trust` affect tlive prompts only.
Automatic decisions return `allow` for normal native checks. Handback returns
`ask`. Restart the daemon after upgrading the hook so both use the same rules.
User hook execution errors can fail open. Keep native protections enabled.

### Check delivery and roll back

Start a new host session and complete a harmless turn. Check `tlive logs -f`,
dashboard state and the destination chat separately after the notification
grace period. Hook completion cards may include a masked excerpt. Masking
cannot catch every secret. These cards do not support reply-to-continue.

With `tlive mode full` or `all`, trigger a harmless action requiring approval.
Both vendor hooks wait synchronously for a decision. Check that a card
arrives immediately and choose **Answer at the terminal instead** to return
control to the host. A per-tool grant applies only to this Agent session.
`/trust off` revokes session tool grants and turns off global trust.

To roll back, hand back pending approvals and run `tlive mode notify`.
Remove only the added Codex handlers and Antigravity group (or set
`"enabled": false` inside that group). Restore previous companion, mode and
sender settings, restart tlive and start fresh host sessions. Verify
remaining hooks and check that duplicate notifications have stopped.

## Upgrading later

If you ever get a newer `claude` with a plugin CLI, prefer
switching to the plugin path: run `tlive setup --hooks-only` — it detects
the vendor plugin CLI and installs the plugin instead. Then remove the
hand-written Claude Code blocks above yourself (tlive never edits vendor config, so
they would double-fire alongside the plugin's hooks). Until then,
re-copy the Claude Code blocks above whenever a tlive release changes the hook set (see
the note at the top of this file).

## Upgrading from a pre-plugin dev build

Early development builds wrote hook entries directly into vendor config.
tlive no longer touches those files and does not auto-clean old entries —
if you ran such a build, remove them once by hand (otherwise every hook
fires twice):

- `~/.claude/settings.json` — delete the hook groups tagged `"_tlive": true`.
- `~/.codex/hooks.json` — remove obsolete duplicate handlers only. Keep
  the active groups in Codex hook mode.
- `~/.claude/commands/tlive.md` and `~/.claude/skills/tlive/` — the old
  standalone slash command / skill (`tlive install skills` era; that CLI
  command no longer exists). If present alongside the plugin you'll see two
  `/tlive` entries in the `/` menu — delete the standalone copies.
