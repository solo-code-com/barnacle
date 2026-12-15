import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CORE_SKILLS,
  createSkillProvider,
  loadPack,
  parseFrontmatter,
  resolveAssetRoot,
} from '../skills.js'

async function makePack(root) {
  await mkdir(join(root, '.kilo', 'skill', 'alpha'), { recursive: true })
  await mkdir(join(root, '.kilo', 'skill', 'beta'), { recursive: true })
  await mkdir(join(root, '.kilo', 'command'), { recursive: true })
  await mkdir(join(root, '.kilo', 'agents'), { recursive: true })
  await mkdir(join(root, '.kilo', 'orchestrators'), { recursive: true })
  await writeFile(join(root, '.kilo', 'skill', 'alpha', 'SKILL.md'), [
    '---',
    'name: alpha',
    'description: "Alpha skill"',
    '---',
    '',
    '# Alpha',
    '',
    'Alpha body',
    '',
  ].join('\n'))
  await writeFile(join(root, '.kilo', 'skill', 'beta', 'SKILL.md'), [
    '---',
    'description: Beta skill',
    '---',
    '',
    'Beta body',
    '',
  ].join('\n'))
  await writeFile(join(root, '.kilo', 'command', 'review.md'), [
    '---',
    'description: Review command',
    '---',
    '',
    'Review command body',
    '',
  ].join('\n'))
  await writeFile(join(root, '.kilo', 'agents', 'reviewer.md'), [
    '---',
    'description: Reviewer agent',
    '---',
    '',
    'Reviewer body',
    '',
  ].join('\n'))
  await writeFile(join(root, '.kilo', 'orchestrators', 'ship.md'), [
    '---',
    'description: Ship flow',
    '---',
    '',
    'Ship body',
    '',
  ].join('\n'))
}

test('parseFrontmatter reads quoted and plain fields and preserves the body', () => {
  const parsed = parseFrontmatter([
    '---',
    'name: sample',
    'description: "Quoted: value"',
    '---',
    '',
    'Body text',
    '',
  ].join('\n'))
  assert.equal(parsed.fields.name, 'sample')
  assert.equal(parsed.fields.description, 'Quoted: value')
  assert.equal(parsed.body, 'Body text')
})

test('parseFrontmatter folds and preserves YAML block scalar descriptions', () => {
  const folded = parseFrontmatter([
    '---',
    'name: sample',
    'description: >-',
    '  First line of the description',
    '  and the second line.',
    'metadata:',
    '  category: test',
    '---',
    '',
    'Body',
    '',
  ].join('\n'))
  assert.equal(folded.fields.description, 'First line of the description and the second line.')
  const literal = parseFrontmatter([
    '---',
    'description: |-',
    '  First line',
    '  Second line',
    '---',
    '',
    'Body',
    '',
  ].join('\n'))
  assert.equal(literal.fields.description, 'First line\nSecond line')
})

test('loadPack maps skills, commands, agents, and orchestrators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g-harness-pack-'))
  try {
    await makePack(root)
    const entries = loadPack(join(root, '.kilo'))
    assert.deepEqual(entries.map((entry) => entry.name).sort(), [
      'agent-reviewer',
      'alpha',
      'beta',
      'cmd-review',
      'orchestrator-ship',
    ])
    const skill = entries.find((entry) => entry.name === 'alpha')
    assert.equal(skill.invocation.modelInvocable, true)
    assert.equal(skill.invocation.userInvocable, true)
    assert.equal(skill.content, '# Alpha\n\nAlpha body')
    const command = entries.find((entry) => entry.name === 'cmd-review')
    assert.equal(command.invocation.modelInvocable, false)
    assert.equal(command.invocation.userInvocable, true)
    assert.equal(command.content, 'Review command body')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('skill provider prefers the workspace .kilo directory and reloads bodies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g-harness-provider-'))
  try {
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    await makePack(workspace)
    const provider = createSkillProvider({ harnessRoot: undefined, options: {} })
    const summaries = await provider.list({ cwd: workspace })
    assert.equal(summaries.length, 5)
    assert.equal(summaries[0].provider, 'barnacle')
    const alpha = summaries.find((entry) => entry.name === 'alpha')
    const loaded = await provider.get(alpha, { cwd: workspace })
    assert.equal(loaded.content, '# Alpha\n\nAlpha body')
    await writeFile(join(workspace, '.kilo', 'skill', 'alpha', 'SKILL.md'), [
      '---',
      'name: alpha',
      'description: "Alpha skill"',
      '---',
      '',
      'Updated body',
      '',
    ].join('\n'))
    const updated = await provider.get(alpha, { cwd: workspace })
    assert.equal(updated.content, 'Updated body')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('resolveAssetRoot falls back from the workspace to the harness checkout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'g-harness-assets-'))
  try {
    const harness = join(root, 'harness')
    const workspace = join(root, 'workspace')
    await mkdir(join(harness, '.kilo', 'skill'), { recursive: true })
    await mkdir(workspace, { recursive: true })
    assert.equal(resolveAssetRoot(workspace, harness), join(harness, '.kilo'))
    await mkdir(join(workspace, '.kilo', 'skill'), { recursive: true })
    assert.equal(resolveAssetRoot(workspace, harness), join(workspace, '.kilo'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('built-in guidance skills are present', () => {
  assert.equal(CORE_SKILLS.length, 4)
  assert.deepEqual(CORE_SKILLS.map((skill) => skill.name), [
    'harness-plan',
    'harness-debug',
    'harness-review',
    'harness-verify',
  ])
})
