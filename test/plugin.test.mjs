import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { runProcess, runPython } from '../harness.js'
import { TOOL_NAMES } from '../tools.js'

function createFakeCtx() {
  const tools = new Map()
  const hooks = []
  const skills = []
  const providers = []
  const sections = []
  const commands = []
  const services = {
    commands: {
      register(definition) {
        commands.push(definition)
        return () => {}
      },
    },
    skills: {
      register(skill) {
        skills.push(skill)
        return () => {}
      },
      registerProvider(provider) {
        providers.push(provider)
        return () => {}
      },
    },
    systemPrompt: {
      getSectionOrder(name) {
        return name === 'MCP_SERVERS' ? 3100 : 0
      },
      section(section) {
        sections.push(section)
        return () => {}
      },
    },
  }
  return {
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    on(event, listener) {
      hooks.push({ event, listener })
    },
    effect(callback) {
      return callback()
    },
    get(service) {
      return services[service]
    },
    _tools: tools,
    _hooks: hooks,
    _skills: skills,
    _providers: providers,
    _sections: sections,
    _commands: commands,
  }
}

async function fakeHarness(root) {
  await mkdir(join(root, 'tools'), { recursive: true })
  await writeFile(join(root, 'tools', 'gov_gate.py'), [
    'import json, sys',
    'if sys.argv[1] == "status":',
    '    print(json.dumps({"ok": True, "code": 0, "gate": "status", "summary": "tier=public executor_mode=False staged=0", "details": {"tier": "public", "executor_mode": False, "staged": 0}}))',
    'elif sys.argv[1] == "check-write":',
    '    paths = sys.argv[5:]',
    '    blocked = [p for p in paths if p.startswith("tools/") or p.startswith(".kilo/") or p == "AGENTS.md"]',
    '    if blocked:',
    '        print(json.dumps({"ok": False, "code": 4, "gate": "check-write", "summary": "1 control path(s) changed", "details": {"violations": blocked}}))',
    '    else:',
    '        print(json.dumps({"ok": True, "code": 0, "gate": "check-write", "summary": "ok", "details": {"checked": len(paths), "tier": "public", "executor_mode": False}}))',
    'else:',
    '    print(json.dumps({"ok": True, "code": 0, "gate": "verify", "summary": "ok", "details": {}}))',
    '',
  ].join('\n'))
  await writeFile(join(root, 'tools', 'meter.py'), 'import json; print(json.dumps({"runs": 2, "total_tokens": 100, "cost_usd": 0.0}))\n')
  await writeFile(join(root, 'tools', 'router.py'), 'import json; print(json.dumps({"task_type": "review", "worker": "subagent:code-reviewer", "model": "opencode-go/deepseek-v4.1-flash", "reason": "test"}))\n')
  await writeFile(join(root, 'tools', 'dispatch.py'), 'import json; print(json.dumps({"task": "x", "family": "deepseek", "role": "code"}))\n')
  await writeFile(join(root, 'tools', 'context_pack.py'), [
    'import json, sys',
    'if "--render" in sys.argv:',
    '    print("<handoff>barnacle test handoff</handoff>")',
    'elif "--stamp" in sys.argv:',
    '    open("stamped.txt", "w", encoding="utf-8").write("stamped")',
    '    print("stamped")',
    'else:',
    '    print(json.dumps({"schema": 2, "targets": [], "guards": {}, "decisions": [], "verify": []}))',
    '',
  ].join('\n'))
  await writeFile(join(root, 'tools', 'shared_state.py'), 'print("Sessions: 0")\nprint("Active locks: 0")\n')
  await writeFile(join(root, 'tools', 'review_receipt.py'), [
    'import json',
    'from pathlib import Path',
    'POLICY_PATH = Path("tools/config/review-policy.json")',
    'def main(argv, root=None):',
    '    command = argv[0] if argv else "verify"',
    '    if command == "verify":',
    '        if root is not None and (Path(root) / ".require-review").exists():',
    '            print(json.dumps({"required": True, "present": False, "reason": "review required for this tree"}))',
    '            return 1',
    '        print(json.dumps({"required": False, "present": True, "ok": True}))',
    '        return 0',
    '    if command == "record":',
    '        print(json.dumps({"tree_hash": "abc", "reviewer": "test", "model": "test"}))',
    '        return 0',
    '    print("stats ok")',
    '    return 0',
    '',
  ].join('\n'))
  await writeFile(join(root, 'tools', 'review_pack.py'), 'print("brief written")\n')
  await writeFile(join(root, 'tools', 'worker_preflight.py'), 'import json; print(json.dumps({"ok": True, "workers": []}))\n')
  await writeFile(join(root, 'tools', 'restore.py'), 'import json; print(json.dumps({"ok": True, "snapshots": []}))\n')
  await writeFile(join(root, 'tools', 'garden.py'), 'print("garden ok")\n')
  await writeFile(join(root, 'tools', 'validate_schemas.py'), 'print("schemas ok")\n')
  await writeFile(join(root, 'tools', 'check_lint_budget.py'), 'print("lint budget ok")\n')
  await mkdir(join(root, '.github', 'scripts'), { recursive: true })
  await writeFile(join(root, '.github', 'scripts', 'security_scan.py'), 'print("No issues found.")\n')
  await writeFile(join(root, '.github', 'scripts', 'checklist.py'), 'print("checklist ok")\n')
  await writeFile(join(root, 'tools', 'skill_router.py'), [
    'def route(prompt, top=3):',
    '    return {"mode": "top1", "skills": [{"id": "code-review-expert", "score": 3.0}], "reason": "test", "hint": "Skill hint: load code-review-expert"}',
    '',
  ].join('\n'))
}

function hookListener(ctx, event) {
  const hook = ctx._hooks.find((item) => item.event === event)
  assert.ok(hook, `missing hook ${event}`)
  return hook.listener
}

test('apply registers all harness tools, policy hook, skills, and guidance', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g-harness-plugin-'))
  try {
    const harness = join(root, 'harness')
    await fakeHarness(harness)
    const ctx = createFakeCtx()
    apply(ctx, { harnessRoot: harness, workspaceRoot: root })
    assert.deepEqual([...ctx._tools.keys()].sort(), [...TOOL_NAMES].sort())
    assert.deepEqual(ctx._hooks.map((hook) => hook.event).sort(), [
      'agent/created',
      'session/event',
      'tools/pre-execute',
    ])
    assert.equal(ctx._commands.length, 11)
    assert.ok(ctx._commands.some((command) => command.name === 'harness-status'))
    assert.equal(ctx._skills.length, 4)
    assert.equal(ctx._providers.length, 1)
    assert.equal(typeof ctx._providers[0], 'function')
    assert.equal(ctx._providers[0]().name, 'barnacle')
    assert.equal(ctx._sections.length, 1)
    const text = ctx._sections[0].text({ session: { header: { cwd: root } } })
    assert.match(text, /Barnacle \(Solo-Code Harness\) is active/)
    assert.match(text, /harness_status/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('policy hook allows routine work, asks on destructive work, and denies credentials', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g-harness-policy-'))
  try {
    const harness = join(root, 'harness')
    await fakeHarness(harness)
    const ctx = createFakeCtx()
    apply(ctx, { harnessRoot: harness, workspaceRoot: root })
    const listener = hookListener(ctx, 'tools/pre-execute')
    const next = async () => ({ kind: 'next' })
    const signal = new AbortController().signal

    assert.deepEqual(await listener({ name: 'pwsh', arguments: { command: 'node -v' }, signal }, next), { kind: 'next' })
    assert.equal((await listener({ name: 'pwsh', arguments: { command: 'git reset --hard' }, signal }, next)).kind, 'ask')
    assert.equal((await listener({ name: 'write', arguments: { file_path: '.env' }, signal }, next)).kind, 'deny')
    const secret = await listener({
      name: 'write',
      arguments: { file_path: 'src/config.js', content: 'const api_key = "sk' + '-' + '1234567890abcdefghijklmnop"' },
      signal,
    }, next)
    assert.equal(secret.kind, 'deny')
    assert.match(secret.reason, /secret material/)
    assert.equal((await listener({ name: 'harness_delegate', arguments: { executor: 'opencode', prompt: 'x' }, signal }, next)).kind, 'ask')
    assert.deepEqual(
      await listener({ name: 'harness_delegate', arguments: { executor: 'opencode', prompt: 'x', dry_run: true }, signal }, next),
      { kind: 'next' },
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('policy write gate denies direct writes when executor mode is on', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g-harness-writegate-'))
  try {
    const harness = join(root, 'harness')
    await fakeHarness(harness)
    await mkdir(join(root, '.solocode'), { recursive: true })
    await writeFile(join(root, '.solocode', 'executor-mode'), 'on\n')
    const ctx = createFakeCtx()
    apply(ctx, { harnessRoot: harness, workspaceRoot: root, writeGate: true })
    const listener = hookListener(ctx, 'tools/pre-execute')
    const next = async () => ({ kind: 'next' })
    const signal = new AbortController().signal
    const decision = await listener({ name: 'edit', arguments: { file_path: 'src/app.js' }, signal }, next)
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /executor mode/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('enforceGovernance denies writes to control paths and allows ordinary source paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g-harness-governance-'))
  try {
    const harness = join(root, 'harness')
    await fakeHarness(harness)
    const ctx = createFakeCtx()
    apply(ctx, { harnessRoot: harness, workspaceRoot: root, enforceGovernance: true })
    const listener = hookListener(ctx, 'tools/pre-execute')
    const next = async () => ({ kind: 'next' })
    const signal = new AbortController().signal
    const blocked = await listener({ name: 'edit', arguments: { file_path: 'tools/router.py' }, signal }, next)
    assert.equal(blocked.kind, 'deny')
    assert.match(blocked.reason, /control path/)
    assert.deepEqual(
      await listener({ name: 'edit', arguments: { file_path: 'src/app.js' }, signal }, next),
      { kind: 'next' },
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('commit gate denies git commit when a review receipt is required', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g-harness-commitgate-'))
  try {
    const harness = join(root, 'harness')
    await fakeHarness(harness)
    const ctx = createFakeCtx()
    apply(ctx, {
      harnessRoot: harness,
      workspaceRoot: root,
      enforceGovernance: true,
      askOnGitPublish: false,
    })
    const listener = hookListener(ctx, 'tools/pre-execute')
    const next = async () => ({ kind: 'next' })
    const signal = new AbortController().signal
    assert.deepEqual(
      await listener({ name: 'pwsh', arguments: { command: 'git commit -m test' }, signal }, next),
      { kind: 'next' },
    )
    await writeFile(join(root, '.require-review'), '1\n')
    const blocked = await listener({ name: 'pwsh', arguments: { command: 'git commit -m test' }, signal }, next)
    assert.equal(blocked.kind, 'deny')
    assert.match(blocked.reason, /review required/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('agent/created injects the rendered handoff pack', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g-harness-handoff-'))
  try {
    const harness = join(root, 'harness')
    await fakeHarness(harness)
    const ctx = createFakeCtx()
    apply(ctx, { harnessRoot: harness, workspaceRoot: root })
    const created = hookListener(ctx, 'agent/created')
    const injected = []
    const agent = {
      session: { header: { cwd: root } },
      inject(message) {
        injected.push(message)
        return Promise.resolve()
      },
    }
    await created({ agent, signal: new AbortController().signal })
    assert.equal(injected.length, 1)
    assert.match(injected[0].content[0].text, /barnacle test handoff/)
    assert.equal(injected[0].source.kind, 'barnacle')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('compaction/start stamps a checkpoint for changed files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g-harness-checkpoint-'))
  try {
    const harness = join(root, 'harness')
    await fakeHarness(harness)
    await runProcess(['git', 'init'], { cwd: root, timeoutMs: 30_000 })
    await writeFile(join(root, 'changed.txt'), 'changed\n')
    const ctx = createFakeCtx()
    apply(ctx, { harnessRoot: harness, workspaceRoot: root })
    const listener = hookListener(ctx, 'session/event')
    listener({ header: { cwd: root } }, { type: 'compaction/start' })
    const deadline = Date.now() + 5_000
    while (!existsSync(join(root, 'stamped.txt')) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(existsSync(join(root, 'stamped.txt')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('slash commands call the harness tools', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g-harness-commands-'))
  try {
    const harness = join(root, 'harness')
    await fakeHarness(harness)
    const ctx = createFakeCtx()
    apply(ctx, { harnessRoot: harness, workspaceRoot: root })
    const invocation = { rawInput: '', agent: undefined, signal: new AbortController().signal }
    const status = await ctx._commands.find((command) => command.name === 'harness-status').handler(invocation)
    assert.equal(status.kind, 'success')
    assert.match(status.text, /governance/)
    const route = await ctx._commands.find((command) => command.name === 'harness-route').handler({
      ...invocation,
      rawInput: 'review the diff',
    })
    assert.equal(route.kind, 'success')
    assert.match(route.text, /task_type/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('harness_status, harness_check_write, and harness_route execute through Python', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g-harness-exec-'))
  try {
    const harness = join(root, 'harness')
    await fakeHarness(harness)
    await mkdir(join(root, '.solocode'), { recursive: true })
    const seed = await runPython({
      code: [
        'import sqlite3, sys',
        'conn = sqlite3.connect(sys.argv[1])',
        'conn.execute("CREATE TABLE session_log (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT, engine TEXT, model TEXT, session_id TEXT, summary TEXT)")',
        'conn.execute("CREATE TABLE active_locks (path TEXT PRIMARY KEY, engine TEXT, model TEXT, session_id TEXT, locked_at TEXT, expires_at TEXT, reason TEXT)")',
        'conn.execute("INSERT INTO session_log (timestamp, engine, model, session_id, summary) VALUES (?, ?, ?, ?, ?)", ("2026-01-01T00:00:00+00:00", "dsh", "test", "s1", "seed"))',
        'conn.commit()',
        'conn.close()',
        '',
      ].join('\n'),
      args: [join(root, '.solocode', 'shared-state.db')],
      cwd: root,
      harnessRoot: harness,
      config: {},
    })
    assert.equal(seed.ok, true, seed.stderr || seed.error)
    const ctx = createFakeCtx()
    apply(ctx, { harnessRoot: harness, workspaceRoot: root })
    const exec = { signal: new AbortController().signal }

    const status = await ctx._tools.get('harness_status').execute({}, exec)
    assert.equal(status.ok, true)
    assert.equal(status.governance.details.tier, 'public')
    assert.equal(status.usage.runs, 2)

    const check = await ctx._tools.get('harness_check_write').execute({ paths: ['src/app.js'] }, exec)
    assert.equal(check.ok, true)
    assert.deepEqual(check.paths, ['src/app.js'])

    const route = await ctx._tools.get('harness_route').execute({ task: 'review the diff' }, exec)
    assert.equal(route.ok, true)
    assert.equal(route.decision.task_type, 'review')

    const dispatch = await ctx._tools.get('harness_route').execute({ task: 'fix it', mode: 'dispatch' }, exec)
    assert.equal(dispatch.ok, true)
    assert.equal(dispatch.plan.family, 'deepseek')

    const context = await ctx._tools.get('harness_context').execute({ action: 'read' }, exec)
    assert.equal(context.ok, true)
    assert.equal(context.pack.schema, 2)

    const verify = await ctx._tools.get('harness_verify').execute({ mode: 'affected' }, exec)
    assert.equal(verify.ok, true)
    assert.equal(verify.governance.gate, 'verify')

    const reviewVerify = await ctx._tools.get('harness_review').execute({ action: 'verify' }, exec)
    assert.equal(reviewVerify.ok, true)
    assert.equal(reviewVerify.decision.required, false)

    const reviewRecord = await ctx._tools.get('harness_review').execute({
      action: 'record',
      reviewer: 'test',
      model: 'test',
    }, exec)
    assert.equal(reviewRecord.ok, true)
    assert.equal(reviewRecord.receipt.tree_hash, 'abc')

    const reviewPack = await ctx._tools.get('harness_review').execute({ action: 'pack', no_evidence: true }, exec)
    assert.equal(reviewPack.ok, true)
    assert.equal(reviewPack.out, '.solocode/review-brief.md')

    const state = await ctx._tools.get('harness_state').execute({ view: 'show' }, exec)
    assert.equal(state.ok, true, JSON.stringify(state))
    assert.equal(state.sessions, 1)
    assert.equal(state.active_locks, 0)

    const skills = await ctx._tools.get('harness_skills').execute({ action: 'route', prompt: 'review the diff' }, exec)
    assert.equal(skills.ok, true)
    assert.equal(skills.route.skills[0].id, 'code-review-expert')

    const secrets = await ctx._tools.get('harness_check').execute({ gate: 'secrets' }, exec)
    assert.equal(secrets.ok, true)
    assert.match(secrets.stdout, /No issues found/)
    const garden = await ctx._tools.get('harness_check').execute({ gate: 'garden' }, exec)
    assert.equal(garden.ok, true)
    assert.match(garden.stdout, /garden ok/)

    const preflight = await ctx._tools.get('harness_preflight').execute({}, exec)
    assert.equal(preflight.ok, true)
    assert.equal(preflight.preflight.ok, true)

    const restore = await ctx._tools.get('harness_restore').execute({ action: 'list' }, exec)
    assert.equal(restore.ok, true)

    const append = await ctx._tools.get('harness_memory').execute({
      action: 'append',
      text: 'test memory note',
    }, exec)
    assert.equal(append.ok, true)
    const memory = await ctx._tools.get('harness_memory').execute({ action: 'read' }, exec)
    assert.equal(memory.ok, true)
    assert.match(memory.content, /test memory note/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('harness_delegate dry_run returns a command without spawning', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g-harness-dryrun-'))
  try {
    const harness = join(root, 'harness')
    await fakeHarness(harness)
    const ctx = createFakeCtx()
    apply(ctx, { harnessRoot: harness, workspaceRoot: root })
    const result = await ctx._tools.get('harness_delegate').execute({
      executor: 'opencode',
      prompt: 'fix the test',
      dry_run: true,
      handoff: true,
      worktree: true,
      enforce_scope: true,
      restore_on_failure: true,
      record_receipt: true,
    }, { signal: new AbortController().signal })
    assert.equal(result.ok, true)
    assert.equal(result.dryRun, true)
    assert.equal(result.command[0], 'tools/opencode_delegate.py')
    assert.ok(result.command.includes('--directory'))
    assert.ok(!result.command.includes('--write'))
    for (const flag of ['--handoff', '--worktree', '--enforce-scope', '--restore-on-failure', '--record-receipt']) {
      assert.ok(result.command.includes(flag), `missing ${flag}`)
    }
    await assert.rejects(
      ctx._tools.get('harness_delegate').execute({
        executor: 'kilo',
        prompt: 'fix the test',
        dry_run: true,
        enforce_scope: true,
      }, { signal: new AbortController().signal }),
      /does not support enforce_scope/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
