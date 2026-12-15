# Barnacle

Barnacle is a barnacle on the DeepSeek whale: a standalone [DSH] bundle that brings the Solo-Code Harness (`g-harness`) into
DeepSeek Harness through native tools, a policy gate, and a skill provider. It
does not modify the DSH kernel and does not require an MCP server. Repository: <https://github.com/solo-code-com/barnacle>

## Plugin index

The repository root contains `index.json` for the DSH **Discover** tab
(**Custom plugin indexes**). Add this Git source to Discover to list Barnacle:

```text
git+https://github.com/solo-code-com/barnacle.git
```

## What it contributes

| Seam | Contribution |
|---|---|
| `ctx.tools.register` | Ten `harness_*` tools for status, write checks, verification, review receipts, routing, handoff packs, memory, skills, shared state, and worker delegation. |
| `tools/pre-execute` | Destructive-command, dependency, network, git-publication, credential-write, executor-mode, and optional governance checks. |
| `ctx.skills` | Four built-in `harness-*` guidance skills plus a provider that loads the harness skill, command, agent, and orchestrator markdown files. |
| `ctx.systemPrompt.section` | A compact section showing the workspace tier, executor mode, and available harness tools. |

## Requirements

- DSH `0.3.0-rc.2` or a compatible `0.3.x` release (declared in `engines.dsh`).
- A Solo-Code Harness checkout with `tools/gov_gate.py` and `tools/router.py`.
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
| `harness_memory` | Read or search `.kilo/memory/MEMORY.md`. |
| `harness_skills` | Route a prompt to harness skills, list the pack, or read one entry. |
| `harness_state` | Read `.solocode/shared-state.db` views (`show`, `sessions`, `locks`, `validate`) through a read-only SQLite connection. |
| `harness_delegate` | Run an OpenCode, Kilo, DSH, Antigravity, or FreeModel worker with a self-contained brief. |

Every process call is an argv list (no shell), runs with the session workspace
as its working directory, has a bounded timeout, and returns bounded output.
`harness_delegate` never adds write-enabling flags and asks for approval unless
`dry_run` is true.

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
