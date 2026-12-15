# Barnacle

> **Brings [CC]'s open-source agent-harness power to [DSH].**

Barnacle is a barnacle on the DeepSeek whale: a standalone [DSH] bundle that brings the power of
[CC]'s open-source agent harness to [DSH] through native tools, policy gates, session hooks, agent
presets, and a skill provider. It does not modify the DSH kernel and does not require an MCP server.
Repository: <https://github.com/solo-code-com/barnacle>

## Lineage

Barnacle is the DSH port of the Solo-Code Harness (`g-harness`), which is based on [CC]'s
open-source code (<https://github.com/anthropics/claude-code>). The goal is to bring the same [CC]-style
discipline to [DSH] on DeepSeek: skills, commands, subagents, hooks, routing, verification gates,
and review receipts. The DSH kernel is not modified; every capability arrives through a bundle
seam.

## Plugin index

The repository root contains `index.json` for the DSH **Discover** tab
(**Custom plugin indexes**). Add this Git source to Discover to list Barnacle:

```text
git+https://github.com/solo-code-com/barnacle.git
```

DSH `0.3.0-rc.2` has no official third-party plugin registry; the optional
**Custom plugin indexes** bundle is the supported way to list a third-party
bundle in Discover. No pull request to DSH is required.

On GitHub, the repository carries the [`dsh-plugin`](https://github.com/topics/dsh-plugin)
topic so it appears in the community topic listing. The community
`awesome-dsh-plugin` list is another format-1 index source; a separate entry
there is optional and independent of the DSH Discover index above.

## What it contributes

| Seam | Contribution |
|---|---|
| `ctx.tools.register` | Thirteen `harness_*` tools for status, write checks, verification, review receipts, routing, handoff packs, memory, skills, shared state, gate checks, preflight, restore snapshots, and worker delegation. |
| `tools/pre-execute` | Destructive-command, dependency, network, git-publication, credential-write, secret-scan, executor-mode, optional governance, review-receipt commit gate, and restore-approval checks. |
| `ctx.commands.register` | Eleven user-invokable `harness-*` slash commands that call the same tool implementations as the model tools. |
| `agent/created` | Optional automatic handoff injection: renders `.solocode/context-checkpoint.json` into a new top-level session. |
| `session/event` | Optional automatic checkpoint on `compaction/start`: stamps changed files from `git status --porcelain`. |
| `ctx.skills` | Four built-in `harness-*` guidance skills plus a provider that loads the harness skill, command, agent, and orchestrator markdown files. |
| `ctx.systemPrompt.section` | A compact section showing the workspace tier, executor mode, and available harness tools. |
| `dsh.bundle.patch` | The root `cordis.patch.yml` plus fifteen DSH agent presets (`barnacle-*`). |

## Requirements

- DSH `0.3.0-rc.2` or a compatible `0.3.x` release (declared in `engines.dsh`).
- A Solo-Code Harness checkout with `tools/gov_gate.py`, `tools/router.py`,
  `tools/worker_preflight.py`, `tools/context_pack.py`, and the gate scripts.
- Python 3.10+ for the harness scripts. The plugin prefers a `.venv` in the
  workspace or the harness checkout, then `python`/`python3`.

## Install

The package is a DSH bundle (`dsh.bundle.patch`). Install the package directory
with Plugin Manager, or add it as a local plugin:

1. Open **Plugins** in DSH and choose **Add plugin**.
2. Select this directory (the Barnacle repository root).
3. Confirm the `barnacle` row is enabled.

The plugin finds the harness checkout in this order:

1. `config.harnessRoot`
2. `G_HARNESS_ROOT`
3. the sibling `../g-harness` checkout of this package
4. the process working directory

When the session workspace itself contains `tools/gov_gate.py`, the plugin uses
that workspace's harness tools and state; otherwise it falls back to the
configured checkout.

## Tools

| Tool | Purpose |
|---|---|
| `harness_status` | Tier, executor mode, staged count, review-receipt requirement, and usage meter. |
| `harness_check_write` | Ask `gov_gate check-write` whether paths may be written (control paths, protected state, executor mode, existing tests). |
| `harness_verify` | Run the real governance checklist in `affected` or `full` mode. |
| `harness_review` | `verify`, `record`, `stats`, or `pack` a review receipt / brief for the staged tree. |
| `harness_route` | Route a task with `router.py` or plan a fleet command with `dispatch.py`. |
| `harness_context` | `read`, `render`, or `stamp` the delta-state handoff pack. |
| `harness_memory` | `read`, `search`, or `append` `.kilo/memory/MEMORY.md`. |
| `harness_skills` | Route a prompt to harness skills, list the pack, or read one entry. |
| `harness_state` | Read `.solocode/shared-state.db` views (`show`, `sessions`, `locks`, `validate`) through a read-only SQLite connection. |
| `harness_check` | Run one maintenance gate: `secrets`, `garden`, `schemas`, `lint_budget`, or `checklist`. |
| `harness_preflight` | Report which worker CLIs (OpenCode, Kilo, Antigravity, FreeModel, DSH) are usable right now. |
| `harness_restore` | `list` or `show` a restore snapshot; `apply` requires `confirm: true` and asks for approval. |
| `harness_delegate` | Run an OpenCode, Kilo, DSH, Antigravity, or FreeModel worker with a self-contained brief. |

Every process call is an argv list (no shell), runs with the session workspace
as its working directory, has a bounded timeout, and returns bounded output.
`harness_delegate` never adds write-enabling flags and asks for approval unless
`dry_run` is true. Executor-specific flags (`handoff`, `worktree`,
`enforce_scope`, `restore_on_failure`, `record_receipt`) are validated per
executor and an unsupported flag fails with an explicit error.

## Session hooks

Two optional hooks connect the harness to the DSH session lifecycle:

- **Auto handoff** (`autoHandoff`, default `true`): on `agent/created`, a
  top-level session renders `.solocode/context-checkpoint.json` with
  `context_pack.py --render` and injects it as a source section. Subagent
  sessions are skipped. Errors are swallowed so a missing checkout never blocks
  a session.
- **Auto checkpoint** (`autoCheckpoint`, default `true`): on
  `compaction/start`, the changed files from `git status --porcelain` are
  stamped into the checkpoint pack with `context_pack.py --stamp`.

## Commands

When DSH exposes the commands service, the plugin registers eleven slash
commands: `harness-status`, `harness-verify`, `harness-route`,
`harness-context`, `harness-memory`, `harness-skills`, `harness-state`,
`harness-review`, `harness-check`, `harness-preflight`, and
`harness-restore`. Commands call the same tool implementations and return
bounded JSON text. Deliberately no command exists for `harness_delegate`,
`harness_restore apply`, or `harness_review record`, so those approval-gated or
destructive paths stay tool-only.

## Agent presets

The bundle ships fifteen DSH presets: `barnacle-architect`,
`barnacle-code-reviewer`, `barnacle-code-simplifier`, `barnacle-code-skeptic`,
`barnacle-database-reviewer`, `barnacle-planner`,
`barnacle-python-reviewer`, `barnacle-refactor-cleaner`,
`barnacle-security-auditor`, `barnacle-solo-code-engineer`,
`barnacle-solocode-orchestrator`, `barnacle-tdd-guide`,
`barnacle-test-engineer`, `barnacle-typescript-reviewer`, and
`barnacle-web-performance-auditor`. Each preset enables the `barnacle` plugin
row and the harness tools.

## Skill pack

The provider reads the session workspace's `.kilo/` directory when it has a
`skill` folder; otherwise it reads the configured harness checkout. It projects:

| Source | Invocation | Name |
|---|---|---|
| `.kilo/skill/<name>/SKILL.md` | model and user | the skill's own name |
| `.kilo/command/<name>.md` | user | `cmd-<name>` |
| `.kilo/agents/<name>.md` | user | `agent-<name>` |
| `.kilo/orchestrators/<name>.md` | user | `orchestrator-<name>` |

Set `skillPack: core` to load only the four built-in guidance skills plus the
command/agent/orchestrator templates. Set `includeCommands`, `includeAgents`,
or `includeOrchestrators` to false to omit those groups.

## Configuration

All keys are optional; the defaults are balanced for normal use.

| Key | Default | Meaning |
|---|---|---|
| `harnessRoot` | `''` | Absolute or package-relative harness checkout. Empty means auto-detect. |
| `python` | `auto` | Python executable. `auto` prefers `.venv` and falls back to PATH. |
| `workspaceRoot` | `''` | Workspace used when a tool call has no agent session directory. |
| `writeGate` | `false` | When enabled and executor mode is on, deny direct write/edit calls. |
| `enforceGovernance` | `false` | Run `gov_gate check-write` before every write tool call; control/protected paths are denied. Executor-mode-only blocks are ignored unless `writeGate` is also enabled. |
| `executorModeFile` | `.solocode/executor-mode` | State file, resolved against the session workspace. Missing means ON. |
| `scanSecrets` | `true` | Deny write/edit/apply_patch calls that contain secret-like material. |
| `enforceReviewReceipt` | `true` | With `enforceGovernance`, verify the review receipt before approving `git commit`. |
| `autoHandoff` | `true` | Inject the rendered handoff pack when a top-level session is created. |
| `autoCheckpoint` | `true` | Stamp the checkpoint pack when a session starts compacting. |
| `askOnWrites` | `false` | Ask for approval on every write tool call. |
| `askOnDependencyChanges` | `true` | Ask on package install/add/remove commands. |
| `askOnNetwork` | `true` | Ask on curl, wget, and PowerShell web request commands. |
| `askOnGitPublish` | `true` | Ask on `git commit` and `git push`. |
| `askOnDelegation` | `true` | Ask before `harness_delegate` unless `dry_run` is true. |
| `denyCredentialWrites` | `true` | Deny writes to `.env`, `*.pem`, `*.key`, `*.p12`, and `*.pfx` paths. |
| `skillPack` | `full` | `full` loads the harness pack; `core` keeps only the four built-in skills. |
| `includeCommands` | `true` | Include `.kilo/command` templates in the skill pack. |
| `includeAgents` | `true` | Include `.kilo/agents` templates in the skill pack. |
| `includeOrchestrators` | `true` | Include `.kilo/orchestrators` templates in the skill pack. |
| `injectGuidance` | `true` | Add the compact harness section to the system prompt. |
| `verifyTimeoutMs` | `1800000` | Timeout for `harness_verify` (full checklist). |
| `delegateTimeoutSeconds` | `600` | Default worker timeout; capped at 900 seconds. |
| `maxOutputChars` | `12000` | Maximum characters returned from long process output. |

## Verification

```sh
node --check index.js
node --test test/
```

In a sandboxed shell that blocks Node's test-runner child pipes, run each file
directly (`node test/rules.test.mjs`, `node test/harness.test.mjs`,
`node test/skills.test.mjs`, `node test/plugin.test.mjs`).

The tests do not need a model key or a running DSH host. For a live check, open
a new DSH session after installation and call `harness_status`.

## Limits

- Tools run Python subprocesses on the local host; they are not remote execution
  host aware.
- The shared-state view prefers the workspace database and falls back to the
  configured checkout's state; it opens SQLite read-only and cannot expire or
  write locks.
- `harness_delegate` starts external CLIs; their availability, credentials, and
  provider policy remain the harness wrappers' responsibility.
- The plugin does not copy harness assets. Updating the harness checkout updates
  the skills and tool behavior on the next activation or catalog refresh.
- `harness_review record` and `harness_verify` run the harness scripts, so their
  results depend on the workspace's own `tools/` checkout and Python setup.
- DSH session logs are not written to the harness shared-state database; the
  `harness_state` `sessions` view only shows what the harness itself recorded.
