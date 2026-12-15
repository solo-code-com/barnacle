/**
 * Project the Solo-Code Harness skill, command, agent, and orchestrator
 * markdown files onto the DSH skills seam.
 *
 * The provider is lazy: the catalog is built from the session workspace's
 * `.kilo` directory when it has one, otherwise from the configured harness
 * checkout. Bodies are re-read on `get`, so an edited skill is picked up without
 * restarting the plugin.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** Parse the leading `---` block of a markdown file. */
export function parseFrontmatter(input) {
  const normalized = String(input ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---')) return { fields: {}, body: normalized.trim() }
  const end = normalized.indexOf('\n---', 3)
  if (end === -1) return { fields: {}, body: normalized.trim() }
  const raw = normalized.slice(normalized.indexOf('\n') + 1, end)
  const body = normalized.slice(end + 4).replace(/^[\r\n]+/, '').trim()
  const fields = {}
  const lines = raw.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!match) continue
    let value = match[2].trim()
    if (/^[>|][+-]?$/.test(value)) {
      const folded = value.startsWith('>')
      const block = []
      let next = index + 1
      while (next < lines.length) {
        const candidate = lines[next]
        if (candidate.trim() === '') {
          block.push('')
          next += 1
          continue
        }
        if (!/^[ \t]/.test(candidate)) break
        block.push(candidate.replace(/^[ \t]+/, ''))
        next += 1
      }
      while (block.length > 0 && block[block.length - 1] === '') block.pop()
      fields[match[1]] = folded
        ? block.join(' ').replace(/\s+/g, ' ').trim()
        : block.join('\n').trim()
      index = next - 1
      continue
    }
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    fields[match[1]] = value
  }
  return { fields, body }
}

function readMarkdown(file) {
  return parseFrontmatter(readFileSync(file, 'utf-8'))
}

function skillEntries(assetRoot) {
  const base = join(assetRoot, 'skill')
  if (!existsSync(base)) return []
  return readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const file = join(base, entry.name, 'SKILL.md')
      if (!existsSync(file)) return undefined
      const { fields, body } = readMarkdown(file)
      return {
        kind: 'skill',
        path: file,
        name: typeof fields.name === 'string' && fields.name.length > 0 ? fields.name : entry.name,
        description: fields.description || 'Solo-Code Harness skill',
        whenToUse: fields.whenToUse || fields.when_to_use,
        content: body,
        invocation: { modelInvocable: true, userInvocable: true },
        source: 'custom',
        resourceBase: { kind: 'directory', path: join(base, entry.name) },
      }
    })
    .filter(Boolean)
}

function promptEntries(assetRoot, directory, prefix, kind) {
  const base = join(assetRoot, directory)
  if (!existsSync(base)) return []
  return readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
    .map((entry) => {
      const file = join(base, entry.name)
      const { fields, body } = readMarkdown(file)
      const stem = entry.name.slice(0, -3)
      return {
        kind,
        path: file,
        name: `${prefix}${stem}`,
        description: fields.description || `${prefix}${stem} from Solo-Code Harness`,
        content: body,
        invocation: { modelInvocable: false, userInvocable: true },
        source: 'custom',
        resourceBase: { kind: 'directory', path: base },
      }
    })
}

/**
 * Read the pack from one `.kilo` directory.
 * @param {string} assetRoot
 * @param {{skills?: boolean, commands?: boolean, agents?: boolean, orchestrators?: boolean}} options
 */
export function loadPack(assetRoot, options = {}) {
  if (typeof assetRoot !== 'string' || assetRoot.length === 0) return []
  const entries = []
  if (options.skills !== false) entries.push(...skillEntries(assetRoot))
  if (options.commands !== false) entries.push(...promptEntries(assetRoot, 'command', 'cmd-', 'command'))
  if (options.agents !== false) entries.push(...promptEntries(assetRoot, 'agents', 'agent-', 'agent'))
  if (options.orchestrators !== false) {
    entries.push(...promptEntries(assetRoot, 'orchestrators', 'orchestrator-', 'orchestrator'))
  }
  return entries
}

export function resolveAssetRoot(cwd, harnessRoot) {
  if (typeof cwd === 'string' && cwd.length > 0) {
    const workspaceKilo = join(cwd, '.kilo')
    if (existsSync(join(workspaceKilo, 'skill'))) return workspaceKilo
  }
  if (typeof harnessRoot === 'string' && harnessRoot.length > 0) {
    const harnessKilo = join(harnessRoot, '.kilo')
    if (existsSync(harnessKilo)) return harnessKilo
  }
  return undefined
}

function summaryOf(entry, provider) {
  return {
    path: entry.path,
    name: entry.name,
    description: entry.description,
    ...(entry.whenToUse ? { whenToUse: entry.whenToUse } : {}),
    invocation: entry.invocation,
    source: entry.source,
    provider,
    resourceBase: entry.resourceBase,
    rank: 0,
    locator: entry.path,
  }
}

/**
 * Build a borrowed skills provider over the harness asset directories.
 * @param {{harnessRoot?: string, options?: Record<string, unknown>}} config
 */
export function createSkillProvider({ harnessRoot, options = {} }) {
  const providerName = 'barnacle'
  const cache = new Map()

  const entriesFor = (assetRoot) => {
    if (!assetRoot) return []
    if (cache.has(assetRoot)) return cache.get(assetRoot)
    const entries = loadPack(assetRoot, {
      skills: options.skillPack !== 'core',
      commands: options.includeCommands !== false,
      agents: options.includeAgents !== false,
      orchestrators: options.includeOrchestrators !== false,
    })
    cache.set(assetRoot, entries)
    return entries
  }

  return {
    name: providerName,
    async list(lookup = {}) {
      const assetRoot = resolveAssetRoot(lookup.cwd, harnessRoot)
      return entriesFor(assetRoot).map((entry) => summaryOf(entry, providerName))
    },
    async get(candidate, lookup = {}) {
      if (!candidate || typeof candidate.name !== 'string') return undefined
      const assetRoot = resolveAssetRoot(lookup.cwd, harnessRoot)
      const entry = entriesFor(assetRoot).find((item) => item.name === candidate.name)
      const file = entry?.path ?? candidate.locator
      if (typeof file !== 'string' || !existsSync(file)) return undefined
      const fresh = readMarkdown(file)
      return {
        path: entry?.path ?? candidate.path,
        name: entry?.name ?? candidate.name,
        description: entry?.description ?? candidate.description,
        ...(entry?.whenToUse ?? candidate.whenToUse ? { whenToUse: entry?.whenToUse ?? candidate.whenToUse } : {}),
        invocation: entry?.invocation ?? candidate.invocation,
        source: entry?.source ?? candidate.source,
        provider: providerName,
        resourceBase: entry?.resourceBase ?? candidate.resourceBase,
        content: fresh.body,
      }
    },
  }
}

/** Small built-in guidance skills that work even without a harness checkout. */
export const CORE_SKILLS = Object.freeze([
  {
    name: 'harness-plan',
    description: 'Plan a multi-file change before editing anything.',
    whenToUse: 'A request spans more than one file, or the approach is still unsettled.',
    content: [
      '1. Name the scope: files to touch, files to leave alone, and the observable success check.',
      '2. List risks and the tests that would catch them.',
      '3. Write numbered steps as action -> verify.',
      '4. Get approval for anything destructive or outside the stated scope, then execute.',
    ].join('\n'),
  },
  {
    name: 'harness-debug',
    description: 'Investigate a failure with competing hypotheses instead of a guess.',
    whenToUse: 'A test, build, or runtime behaviour fails and the cause is not yet proven.',
    content: [
      '1. State at least two plausible causes.',
      '2. For each cause, run one command whose output would separate them, and keep the output.',
      '3. Fix the cause the evidence supports with the smallest change.',
      '4. Re-run the failing check and report the command with its exit code.',
    ].join('\n'),
  },
  {
    name: 'harness-review',
    description: 'Review a diff for correctness and security without editing files.',
    whenToUse: 'A diff, patch, or pull request needs review before it is accepted.',
    content: [
      '1. Read the diff, then the surrounding code it depends on.',
      '2. Report findings by severity with file and line evidence; omit style nits.',
      '3. Separate pre-existing defects from regressions introduced by the diff.',
      '4. Do not modify files during a review; state what you verified and how.',
      '5. For a wide staged change, record a receipt with the harness_review tool.',
    ].join('\n'),
  },
  {
    name: 'harness-verify',
    description: 'Verify a change with focused checks and report evidence, not confidence.',
    whenToUse: 'A change is claimed complete and needs its checks run.',
    content: [
      '1. Run the narrowest test that covers the change first.',
      '2. Then run the project gates the change can break.',
      '3. Report exact commands, exit codes, and remaining risk.',
      '4. Never claim a check passed that was not run in this turn.',
    ].join('\n'),
  },
])
