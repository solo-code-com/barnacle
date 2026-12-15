import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  confinePath,
  parseJsonOutput,
  resolveExecutorModeSync,
  resolveHarness,
  resolveTier,
  resolveToolsRoot,
  runHarnessScript,
  runProcess,
  toRepoPath,
} from '../harness.js'

async function tempRoot(prefix) {
  return mkdtemp(join(tmpdir(), prefix))
}

async function fakeHarness(root) {
  await mkdir(join(root, 'tools'), { recursive: true })
  await writeFile(join(root, 'tools', 'gov_gate.py'), 'print("{}")\n')
  await writeFile(join(root, 'tools', 'router.py'), 'print("{}")\n')
}

test('resolveHarness uses explicit config, sibling checkout, and cwd', async () => {
  const base = await tempRoot('g-harness-root-')
  try {
    const configured = join(base, 'configured')
    const sibling = join(base, 'g-harness')
    const packageRoot = join(base, 'g-harness_plugin_dhs')
    const cwd = join(base, 'cwd')
    await fakeHarness(configured)
    await fakeHarness(sibling)
    await mkdir(packageRoot, { recursive: true })
    await mkdir(cwd, { recursive: true })
    await fakeHarness(cwd)

    assert.equal(resolveHarness({ harnessRoot: configured }, packageRoot, cwd).root, configured)
    assert.equal(resolveHarness({}, packageRoot, cwd).root, sibling)

    const otherBase = await tempRoot('g-harness-cwd-')
    try {
      const otherPackageRoot = join(otherBase, 'plugin')
      const otherCwd = join(otherBase, 'cwd')
      await mkdir(otherPackageRoot, { recursive: true })
      await fakeHarness(otherCwd)
      assert.equal(resolveHarness({}, otherPackageRoot, otherCwd).root, otherCwd)
    } finally {
      await rm(otherBase, { recursive: true, force: true })
    }
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('resolveToolsRoot prefers the workspace when it carries the harness tools', async () => {
  const base = await tempRoot('g-harness-tools-')
  try {
    const workspace = join(base, 'workspace')
    const harness = join(base, 'harness')
    await mkdir(workspace, { recursive: true })
    await fakeHarness(harness)
    assert.equal(resolveToolsRoot(workspace, harness), harness)
    await fakeHarness(workspace)
    assert.equal(resolveToolsRoot(workspace, harness), workspace)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('confinePath rejects escapes and toRepoPath returns slash paths', async () => {
  const root = await tempRoot('g-harness-confine-')
  try {
    assert.equal(confinePath(root, 'src/app.js'), join(root, 'src', 'app.js'))
    assert.equal(confinePath(root, join(root, 'src', 'app.js')), join(root, 'src', 'app.js'))
    assert.throws(() => confinePath(root, '../outside.txt'), /escapes the workspace root/)
    assert.throws(() => confinePath(root, join(root, '..', 'outside.txt')), /escapes the workspace root/)
    assert.equal(toRepoPath(root, 'src\\app.js'), 'src/app.js')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('tier resolution walks upward and defaults to client', async () => {
  const root = await tempRoot('g-harness-tier-')
  try {
    const nested = join(root, 'a', 'b')
    await mkdir(nested, { recursive: true })
    assert.equal(resolveTier(nested), 'client')
    await writeFile(join(root, '.harness-tier'), 'public\n')
    assert.equal(resolveTier(nested), 'public')
    await writeFile(join(root, '.harness-tier'), 'nonsense\n')
    assert.equal(resolveTier(nested), 'client')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('executor mode resolves exact workspace state and fails closed', async () => {
  const root = await tempRoot('g-harness-executor-')
  try {
    assert.equal(resolveExecutorModeSync(root), true)
    await mkdir(join(root, '.solocode'), { recursive: true })
    await writeFile(join(root, '.solocode', 'executor-mode'), 'off\n')
    assert.equal(resolveExecutorModeSync(root), false)
    await writeFile(join(root, '.solocode', 'executor-mode'), 'on\n')
    assert.equal(resolveExecutorModeSync(root), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runProcess captures output and parseJsonOutput handles valid JSON only', async () => {
  const result = await runProcess([process.execPath, '-e', 'process.stdout.write(JSON.stringify({ok:true}))'])
  assert.equal(result.ok, true)
  assert.deepEqual(parseJsonOutput(result), { ok: true })
  const invalid = await runProcess([process.execPath, '-e', 'process.stdout.write("not json")'])
  assert.equal(parseJsonOutput(invalid), undefined)
})

test('runHarnessScript runs a Python script from a fake harness checkout', async () => {
  const root = await tempRoot('g-harness-script-')
  try {
    const harness = join(root, 'harness')
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    await fakeHarness(harness)
    await writeFile(join(harness, 'tools', 'echo_args.py'), [
      'import json, sys',
      'print(json.dumps({"args": sys.argv[1:], "cwd": __import__("os").getcwd()}))',
      '',
    ].join('\n'))
    const result = await runHarnessScript({
      script: 'tools/echo_args.py',
      args: ['one', 'two'],
      cwd: workspace,
      harnessRoot: harness,
      config: {},
    })
    assert.equal(result.ok, true, result.stderr || result.error)
    const payload = parseJsonOutput(result)
    assert.deepEqual(payload.args, ['one', 'two'])
    assert.equal(payload.cwd, workspace)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
