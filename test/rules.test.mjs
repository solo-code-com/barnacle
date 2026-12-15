import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  classifyToolCall,
  executorModeOn,
  extractWritePaths,
  normalizeOptions,
} from '../rules.js'

test('destructive shell commands ask for approval', () => {
  assert.equal(classifyToolCall('pwsh', { command: 'git reset --hard HEAD~1' }).action, 'ask')
  assert.equal(classifyToolCall('pwsh', { command: 'Remove-Item -Recurse -Force .' }).action, 'ask')
  assert.equal(classifyToolCall('bash', { command: 'rm -rf /' }).action, 'ask')
})

test('dependency, network, and git publication ask for approval', () => {
  assert.equal(classifyToolCall('pwsh', { command: 'pnpm add left-pad' }).action, 'ask')
  assert.equal(classifyToolCall('pwsh', { command: 'curl https://example.com' }).action, 'ask')
  assert.equal(classifyToolCall('pwsh', { command: 'git push origin main' }).action, 'ask')
})

test('routine commands and edits are allowed', () => {
  assert.equal(classifyToolCall('pwsh', { command: 'node -v' }).action, 'allow')
  assert.equal(classifyToolCall('edit', { file_path: 'src/index.ts' }).action, 'allow')
})

test('credential files cannot be written', () => {
  assert.equal(classifyToolCall('write', { file_path: 'F:/proj/.env' }).action, 'deny')
  assert.equal(classifyToolCall('edit', { file_path: 'certs/server.pem' }).action, 'deny')
  assert.equal(classifyToolCall('write', { file_path: 'src/config.json' }).action, 'allow')
})

test('apply_patch paths are extracted and credential writes are denied', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: .env',
    '+SECRET=1',
    '*** Update File: src/app.js',
    '@@',
    '-old',
    '+new',
    '*** Move to: src/renamed.js',
    '*** Delete File: src/old.js',
    '*** End Patch',
  ].join('\n')
  assert.deepEqual(extractWritePaths('apply_patch', { input: patch }), [
    '.env',
    'src/app.js',
    'src/renamed.js',
    'src/old.js',
  ])
  assert.equal(classifyToolCall('apply_patch', { input: patch }).action, 'deny')
})

test('write gate fails closed and opens only on explicit off values', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'g-harness-rules-'))
  try {
    const missing = join(dir, 'missing')
    assert.equal(await executorModeOn(missing), true)
    const file = join(dir, 'executor-mode')
    await writeFile(file, 'off\n')
    assert.equal(await executorModeOn(file), false)
    await writeFile(file, 'on\n')
    assert.equal(await executorModeOn(file), true)
    await writeFile(file, 'garbage\n')
    assert.equal(await executorModeOn(file), true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('delegation asks for approval unless it is a dry run', () => {
  assert.equal(classifyToolCall('harness_delegate', { executor: 'opencode', prompt: 'fix it' }).action, 'ask')
  assert.equal(classifyToolCall('harness_delegate', { executor: 'opencode', prompt: 'fix it', dry_run: true }).action, 'allow')
  assert.equal(classifyToolCall('harness_route', { task: 'fix it' }).action, 'allow')
  assert.equal(classifyToolCall('harness_check_write', { paths: ['src/a.js'] }).action, 'allow')
})

test('config defaults are balanced', () => {
  const options = normalizeOptions({})
  assert.equal(options.writeGate, false)
  assert.equal(options.enforceGovernance, false)
  assert.equal(options.askOnWrites, false)
  assert.equal(options.denyCredentialWrites, true)
  assert.equal(normalizeOptions({ writeGate: 'true' }).writeGate, true)
  assert.equal(normalizeOptions({ skillPack: 'core' }).skillPack, 'core')
})
