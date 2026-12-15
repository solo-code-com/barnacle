/**
 * Native DSH tools that expose the Solo-Code Harness without an MCP hop.
 *
 * Every tool is a plain `ToolDefinition`: the plugin does not import any DSH
 * package, so the bundle keeps working from a linked local directory. Outputs
 * are bounded JSON values; long process output is reduced to a marked tail.
 */

import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  confinePath,
  parseJsonOutput,
  resolveToolsRoot,
  runHarnessScript,
  runPython,
  tailText,
  toRepoPath,
} from './harness.js'
import { loadPack, resolveAssetRoot } from './skills.js'
import { readSharedState, resolveStateDb } from './state.js'
import { runReviewReceipt } from './review.js'

const OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

const stringList = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [])

function argsObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function requireString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${name} is required`)
  return value
}

function clampInteger(value, fallback, minimum, maximum) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isSafeInteger(parsed)) return fallback
  return Math.min(Math.max(parsed, minimum), maximum)
}

function processSummary(result, maxChars = 4_000) {
  return {
    ok: result?.ok === true,
    exitCode: result?.exitCode ?? null,
    durationMs: result?.durationMs ?? 0,
    ...(result?.timedOut ? { timedOut: true } : {}),
    ...(result?.aborted ? { aborted: true } : {}),
    ...(result?.error ? { error: result.error } : {}),
    ...(result?.python ? { python: result.python } : {}),
    ...(result?.toolsRoot ? { toolsRoot: result.toolsRoot } : {}),
    ...(result?.stderr ? { stderr: tailText(result.stderr, 2_000) } : {}),
    ...(result?.stdout ? { stdout: tailText(result.stdout, maxChars) } : {}),
  }
}

function jsonEnvelope(result) {
  const parsed = parseJsonOutput(result)
  if (parsed !== undefined) return parsed
  return {
    ok: false,
    code: result?.exitCode ?? null,
    gate: 'unparsed',
    summary: result?.error || 'the harness command did not return JSON',
    details: {},
    raw: processSummary(result),
  }
}

/**
 * Build the tool definitions for one plugin activation.
 * @param {{ctx: any, options: Record<string, any>, harnessRoot?: string, packageRoot: string}} input
 */
export function createTools({ ctx, options, harnessRoot }) {
  const workspaceFor = async (exec) => {
    const agent = exec?.agent
    const wd = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
    if (wd !== undefined && agent !== undefined) {
      try {
        if (typeof wd.ensure === 'function') return await wd.ensure(agent, exec.signal)
      } catch {
        // Fall through to the session header or configured workspace.
      }
      try {
        const session = agent.session
        if (session !== undefined && typeof wd.get === 'function') {
          const directory = wd.get(session)
          if (typeof directory === 'string' && directory.length > 0) return directory
        }
      } catch {
        // Fall through.
      }
    }
    if (options.workspaceRoot) return resolve(options.workspaceRoot)
    return process.cwd()
  }

  const runInWorkspace = async (exec, script, args, runOptions = {}) => {
    const workspace = runOptions.cwd ?? await workspaceFor(exec)
    const result = await runHarnessScript({
      script,
      args,
      cwd: workspace,
      harnessRoot,
      config: options,
      timeoutMs: runOptions.timeoutMs ?? 120_000,
      signal: exec.signal,
      input: runOptions.input,
    })
    return { workspace, result }
  }

  return [
    {
      name: 'harness_status',
      host: 'independent',
      description:
        'Report Solo-Code Harness governance state for this workspace: data tier, executor mode, review-receipt requirement, staged file count, and optionally the usage meter summary.',
      parameters: {
        type: 'object',
        properties: {
          include_usage: {
            type: 'boolean',
            description: 'Include the usage meter summary (runs, tokens, cache share, estimated cost). Defaults to true.',
          },
          window_hours: {
            type: 'integer',
            description: 'Usage lookback window in hours; 0 or less means all rows. Defaults to 24.',
          },
        },
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(rawArgs, exec) {
        const args = argsObject(rawArgs)
        const workspace = await workspaceFor(exec)
        const { result } = await runInWorkspace(exec, 'tools/gov_gate.py', [
          'status',
          '--deep',
          '--root',
          workspace,
          '--json',
        ], { timeoutMs: 60_000, cwd: workspace })
        const governance = jsonEnvelope(result)
        const payload = {
          ok: governance.ok === true,
          workspace,
          harnessRoot: harnessRoot ?? null,
          governance,
        }
        if (args.include_usage !== false) {
          const windowHours = Number.isSafeInteger(args.window_hours) ? args.window_hours : 24
          const usageRun = await runHarnessScript({
            script: 'tools/meter.py',
            args: ['--root', workspace, '--json', '--window-hours', String(windowHours)],
            cwd: workspace,
            harnessRoot,
            config: options,
            timeoutMs: 60_000,
            signal: exec.signal,
          })
          payload.usage = parseJsonOutput(usageRun) ?? processSummary(usageRun)
        }
        return payload
      },
    },
    {
      name: 'harness_check_write',
      host: 'independent',
      description:
        'Check whether repo-relative paths may be written under Solo-Code governance: control paths, protected state, executor mode, and optionally existing test files. Call before editing a harness file or when a write is uncertain.',
      parameters: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Paths to check, relative to the session workspace (absolute paths inside it are also accepted).',
          },
          protect_existing_tests: {
            type: 'boolean',
            description: 'Also refuse paths that are already tests on HEAD. Defaults to false.',
          },
        },
        required: ['paths'],
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(rawArgs, exec) {
        const args = argsObject(rawArgs)
        const workspace = await workspaceFor(exec)
        const paths = stringList(args.paths)
        if (paths.length === 0) throw new Error('paths must contain at least one path')
        let normalized
        try {
          normalized = paths.map((path) => toRepoPath(workspace, path))
        } catch (error) {
          return { ok: false, workspace, error: error instanceof Error ? error.message : String(error) }
        }
        const argv = ['check-write', '--json', '--root', workspace]
        if (args.protect_existing_tests === true) argv.push('--protect-existing-tests')
        argv.push(...normalized)
        const { result } = await runInWorkspace(exec, 'tools/gov_gate.py', argv, { timeoutMs: 60_000 })
        const governance = jsonEnvelope(result)
        return {
          ok: governance.ok === true,
          workspace,
          paths: normalized,
          governance,
        }
      },
    },
    {
      name: 'harness_verify',
      host: 'independent',
      description:
        'Run the Solo-Code governance verification gate: affected tests or the full checklist. Returns the five-key governance envelope; the full mode can take minutes.',
      parameters: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            enum: ['affected', 'full'],
            description: 'affected runs only the tests selected from the change set; full runs the complete checklist. Defaults to affected.',
          },
        },
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(rawArgs, exec) {
        const args = argsObject(rawArgs)
        const mode = args.mode === 'full' ? 'full' : 'affected'
        const workspace = await workspaceFor(exec)
        const { result } = await runInWorkspace(exec, 'tools/gov_gate.py', [
          'verify',
          mode === 'full' ? '--full' : '--affected',
          '--root',
          workspace,
          '--json',
        ], { timeoutMs: options.verifyTimeoutMs })
        const governance = jsonEnvelope(result)
        return { ok: governance.ok === true, mode, workspace, governance }
      },
    },
    {
      name: 'harness_review',
      host: 'independent',
      description:
        'Verify or record a Solo-Code review receipt for the staged tree, read advisory review statistics, or build a review brief. `record` writes a receipt for the exact staged tree after a review; `verify` reports whether one is required and present.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['verify', 'record', 'stats', 'pack'],
            description: 'verify checks the receipt; record writes one; stats summarizes advisory measurements; pack builds a review brief.',
          },
          reviewer: { type: 'string', description: 'Reviewer label recorded on the receipt. Required for record.' },
          model: { type: 'string', description: 'Model label recorded on the receipt. Required for record.' },
          rationale: { type: 'string', description: 'Why the staged tree was approved. Optional for record.' },
          findings: { type: 'string', description: 'Path to a findings report verified before recording. Optional for record.' },
          out: { type: 'string', description: 'Output path for the review brief, inside the workspace. Defaults to .solocode/review-brief.md.' },
          since: { type: 'string', description: 'Only review the delta since this revision. Optional for pack.' },
          no_evidence: { type: 'boolean', description: 'Skip running the gates for the brief. Optional for pack.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(rawArgs, exec) {
        const args = argsObject(rawArgs)
        const workspace = await workspaceFor(exec)
        const toolsRoot = resolveToolsRoot(workspace, harnessRoot)
        if (!toolsRoot) {
          return { ok: false, action: args.action, workspace, error: 'no Solo-Code Harness checkout found' }
        }
        if (args.action === 'verify') {
          const { result, json } = await runReviewReceipt({
            toolsRoot,
            workspace,
            argv: ['verify', '--json'],
            harnessRoot,
            config: options,
            signal: exec.signal,
          })
          return {
            ok: result.ok === true,
            action: 'verify',
            workspace,
            decision: json ?? processSummary(result),
          }
        }
        if (args.action === 'stats') {
          const { result } = await runReviewReceipt({
            toolsRoot,
            workspace,
            argv: ['stats'],
            harnessRoot,
            config: options,
            signal: exec.signal,
          })
          return {
            ok: result.ok === true,
            action: 'stats',
            workspace,
            stdout: tailText(result.stdout, options.maxOutputChars),
            stderr: tailText(result.stderr, 2_000),
          }
        }
        if (args.action === 'record') {
          const reviewer = requireString(args.reviewer, 'reviewer')
          const model = requireString(args.model, 'model')
          const argv = ['record', '--reviewer', reviewer, '--model', model, '--json']
          if (typeof args.rationale === 'string' && args.rationale.trim().length > 0) {
            argv.push('--rationale', args.rationale)
          }
          if (typeof args.findings === 'string' && args.findings.trim().length > 0) {
            argv.push('--findings', toRepoPath(workspace, args.findings))
          }
          const { result, json } = await runReviewReceipt({
            toolsRoot,
            workspace,
            argv,
            harnessRoot,
            config: options,
            signal: exec.signal,
          })
          return {
            ok: result.ok === true,
            action: 'record',
            workspace,
            receipt: json ?? processSummary(result),
          }
        }
        if (args.action === 'pack') {
          const outRelative = typeof args.out === 'string' && args.out.trim().length > 0
            ? toRepoPath(workspace, args.out)
            : '.solocode/review-brief.md'
          const outAbsolute = confinePath(workspace, outRelative)
          await mkdir(dirname(outAbsolute), { recursive: true })
          const argv = ['--out', outAbsolute]
          if (typeof args.since === 'string' && args.since.trim().length > 0) argv.push('--since', args.since)
          if (args.no_evidence === true) argv.push('--no-evidence')
          const { result } = await runInWorkspace(exec, 'tools/review_pack.py', argv, { timeoutMs: 600_000 })
          return {
            ok: result.ok === true,
            action: 'pack',
            workspace,
            out: outRelative,
            stdout: tailText(result.stdout, options.maxOutputChars),
            stderr: tailText(result.stderr, 2_000),
          }
        }
        throw new Error('action must be verify, record, stats, or pack')
      },
    },
    {
      name: 'harness_route',
      host: 'independent',
      description:
        'Ask the Solo-Code router which worker, model, and budget fit a task, or ask the fleet planner for a concrete command. Does not spawn a worker; use harness_delegate to run one.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'The task text to classify.' },
          mode: {
            type: 'string',
            enum: ['router', 'dispatch'],
            description: 'router returns task type, worker, model, budget, and reason; dispatch returns a family/model command plan. Defaults to router.',
          },
          record: {
            type: 'boolean',
            description: 'Also record the decision in the harness ledger. Defaults to false.',
          },
        },
        required: ['task'],
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(rawArgs, exec) {
        const args = argsObject(rawArgs)
        const task = requireString(args.task, 'task')
        const workspace = await workspaceFor(exec)
        if (args.mode === 'dispatch') {
          const argv = [task, '--json', '--directory', workspace]
          if (args.record === true) argv.push('--record')
          const { result } = await runInWorkspace(exec, 'tools/dispatch.py', argv, { timeoutMs: 60_000 })
          const plan = parseJsonOutput(result)
          return {
            ok: result.ok === true && plan !== undefined,
            mode: 'dispatch',
            workspace,
            recorded: args.record === true,
            plan: plan ?? processSummary(result),
          }
        }
        const argv = [task]
        if (args.record === true) argv.push('--dry-run')
        const { result } = await runInWorkspace(exec, 'tools/router.py', argv, { timeoutMs: 60_000 })
        const decision = parseJsonOutput(result)
        return {
          ok: result.ok === true && decision !== undefined,
          mode: 'router',
          workspace,
          recorded: args.record === true,
          decision: decision ?? processSummary(result),
        }
      },
    },
    {
      name: 'harness_context',
      host: 'independent',
      description:
        'Read, render, or stamp the Solo-Code delta-state handoff pack for this workspace. Use it before compaction or when handing work to another agent.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['read', 'render', 'stamp'],
            description: 'read returns the pack JSON; render returns the handoff text; stamp writes a pack for the given changed files.',
          },
          path: { type: 'string', description: 'Pack path inside the workspace. Defaults to .solocode/context-checkpoint.json.' },
          targets: {
            type: 'array',
            items: { type: 'string' },
            description: 'Changed files to include when action is stamp.',
          },
          decisions: { type: 'integer', description: 'Decision cap for stamp. Defaults to the harness default (3).' },
          max_chars: { type: 'integer', description: 'Serialized size cap for stamp. Defaults to the harness default (1200).' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(rawArgs, exec) {
        const args = argsObject(rawArgs)
        const workspace = await workspaceFor(exec)
        const argv = []
        if (args.action === 'read') argv.push('--read')
        else if (args.action === 'render') argv.push('--render')
        else if (args.action === 'stamp') argv.push('--stamp')
        else throw new Error('action must be read, render, or stamp')
        argv.push('--root', workspace)
        if (typeof args.path === 'string' && args.path.trim().length > 0) {
          argv.push(toRepoPath(workspace, args.path))
        }
        if (args.action === 'stamp') {
          const targets = stringList(args.targets)
          if (targets.length === 0) throw new Error('targets is required when action is stamp')
          for (const target of targets) argv.push('--targets', toRepoPath(workspace, target))
          if (Number.isSafeInteger(args.decisions)) argv.push('--decisions', String(args.decisions))
          if (Number.isSafeInteger(args.max_chars)) argv.push('--max-chars', String(args.max_chars))
        }
        const { result } = await runInWorkspace(exec, 'tools/context_pack.py', argv, { timeoutMs: 60_000 })
        if (args.action === 'read') {
          const pack = parseJsonOutput(result)
          return {
            ok: result.ok === true,
            action: 'read',
            workspace,
            pack: pack ?? processSummary(result),
          }
        }
        if (args.action === 'render') {
          return {
            ok: result.ok === true,
            action: 'render',
            workspace,
            text: tailText(result.stdout, options.maxOutputChars),
            stderr: tailText(result.stderr, 2_000),
          }
        }
        return {
          ok: result.ok === true,
          action: 'stamp',
          workspace,
          stdout: tailText(result.stdout, options.maxOutputChars),
          stderr: tailText(result.stderr, 2_000),
        }
      },
    },
    {
      name: 'harness_memory',
      host: 'independent',
      description:
        'Read, search, or append to the Solo-Code persistent memory file (.kilo/memory/MEMORY.md). Use it to recover or record conventions, gotchas, and settled decisions from earlier sessions.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['read', 'search', 'append'],
            description: 'read returns the memory file; search returns matching lines; append adds one dated bullet.',
          },
          query: { type: 'string', description: 'Case-insensitive text to find. Required for search.' },
          text: { type: 'string', description: 'Memory note to append. Required for append; keep it short.' },
          max_chars: { type: 'integer', description: 'Maximum characters returned by read. Defaults to 8000.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(rawArgs, exec) {
        const args = argsObject(rawArgs)
        const workspace = await workspaceFor(exec)
        const workspaceMemory = join(workspace, '.kilo', 'memory', 'MEMORY.md')
        const harnessMemory = harnessRoot ? join(harnessRoot, '.kilo', 'memory', 'MEMORY.md') : undefined
        const workspaceKilo = existsSync(join(workspace, '.kilo'))
        const path = args.action === 'append' && workspaceKilo
          ? workspaceMemory
          : existsSync(workspaceMemory) ? workspaceMemory : harnessMemory
        if (!path || !existsSync(path)) {
          if (args.action === 'append') {
            const text = requireString(args.text, 'text').replace(/\s+/g, ' ').trim().slice(0, 1_000)
            const date = new Date().toISOString().slice(0, 10)
            await mkdir(dirname(path ?? workspaceMemory), { recursive: true })
            const initial = path && existsSync(path)
              ? await readFile(path, 'utf-8')
              : '# Memory Index\n\n## Session Notes\n\n'
            const separator = initial.endsWith('\n') ? '' : '\n'
            await writeFile(path ?? workspaceMemory, `${initial}${separator}- [${date}] ${text}\n`, 'utf-8')
            return { ok: true, action: 'append', path: path ?? workspaceMemory, text }
          }
          return { ok: false, workspace, error: 'MEMORY.md was not found in the workspace or harness checkout' }
        }
        const content = await readFile(path, 'utf-8')
        if (args.action === 'append') {
          const text = requireString(args.text, 'text').replace(/\s+/g, ' ').trim().slice(0, 1_000)
          const date = new Date().toISOString().slice(0, 10)
          const separator = content.endsWith('\n') ? '' : '\n'
          await appendFile(path, `${separator}- [${date}] ${text}\n`, 'utf-8')
          return { ok: true, action: 'append', path, text }
        }
        if (args.action === 'search') {
          const query = requireString(args.query, 'query')
          const needle = query.toLowerCase()
          const matches = []
          let total = 0
          for (const [index, line] of content.split(/\r?\n/).entries()) {
            if (!line.toLowerCase().includes(needle)) continue
            total += 1
            if (matches.length < 100) matches.push({ line: index + 1, text: line })
          }
          return {
            ok: true,
            action: 'search',
            path,
            query,
            total,
            matches,
            ...(total > matches.length ? { truncated: true } : {}),
          }
        }
        if (args.action !== 'read') throw new Error('action must be read, search, or append')
        const maxChars = clampInteger(args.max_chars, 8_000, 500, 20_000)
        return {
          ok: true,
          action: 'read',
          path,
          chars: content.length,
          content: content.length > maxChars ? `${content.slice(0, maxChars)}\n...[truncated]` : content,
        }
      },
    },
    {
      name: 'harness_skills',
      host: 'independent',
      description:
        'Route a task prompt to the most relevant Solo-Code skills, list the harness skill/command/agent pack, or read one entry. The same pack is also registered in the DSH skill catalog.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['route', 'list', 'get'],
            description: 'route scores a prompt; list returns summaries; get returns one entry body.',
          },
          prompt: { type: 'string', description: 'Prompt to score. Required for route.' },
          name: { type: 'string', description: 'Exact entry name. Required for get.' },
          limit: { type: 'integer', description: 'Maximum skills to return for route. Defaults to 3.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(rawArgs, exec) {
        const args = argsObject(rawArgs)
        const workspace = await workspaceFor(exec)
        if (args.action === 'route') {
          const prompt = requireString(args.prompt, 'prompt')
          const toolsRoot = resolveToolsRoot(workspace, harnessRoot)
          if (!toolsRoot) return { ok: false, workspace, error: 'no Solo-Code Harness checkout found' }
          const limit = clampInteger(args.limit, 3, 1, 10)
          const code = [
            'import json, sys',
            'sys.path.insert(0, sys.argv[1])',
            'import skill_router',
            'print(json.dumps(skill_router.route(sys.stdin.read(), top=int(sys.argv[2])), ensure_ascii=False))',
          ].join('\n')
          const result = await runPython({
            code,
            args: [join(toolsRoot, 'tools'), String(limit)],
            cwd: workspace,
            harnessRoot,
            config: options,
            timeoutMs: 30_000,
            signal: exec.signal,
            input: prompt,
          })
          const route = parseJsonOutput(result)
          return {
            ok: result.ok === true && route !== undefined,
            action: 'route',
            workspace,
            route: route ?? processSummary(result),
          }
        }
        const assetRoot = resolveAssetRoot(workspace, harnessRoot)
        if (!assetRoot) return { ok: false, workspace, error: 'no .kilo skill directory was found' }
        const entries = loadPack(assetRoot, {
          skills: options.skillPack !== 'core',
          commands: options.includeCommands !== false,
          agents: options.includeAgents !== false,
          orchestrators: options.includeOrchestrators !== false,
        })
        if (args.action === 'list') {
          return {
            ok: true,
            action: 'list',
            assetRoot,
            total: entries.length,
            entries: entries.map((entry) => ({
              name: entry.name,
              kind: entry.kind,
              description: entry.description,
              path: entry.path,
            })),
          }
        }
        if (args.action === 'get') {
          const name = requireString(args.name, 'name')
          const entry = entries.find((item) => item.name === name)
          if (!entry) return { ok: false, action: 'get', assetRoot, error: `entry not found: ${name}` }
          const fresh = parseFrontmatter(await readFile(entry.path, 'utf-8')).body
          return {
            ok: true,
            action: 'get',
            assetRoot,
            name: entry.name,
            kind: entry.kind,
            description: entry.description,
            path: entry.path,
            content: fresh.length > 20_000 ? `${fresh.slice(0, 20_000)}\n...[truncated]` : fresh,
          }
        }
        throw new Error('action must be route, list, or get')
      },
    },
    {
      name: 'harness_state',
      host: 'independent',
      description:
        'Read the Solo-Code shared state database: summary, recent sessions, active locks, or an integrity check. Reads the workspace database when the workspace carries the harness tools; otherwise the configured checkout.',
      parameters: {
        type: 'object',
        properties: {
          view: {
            type: 'string',
            enum: ['show', 'sessions', 'locks', 'validate'],
            description: 'Which view to read. Defaults to show.',
          },
          limit: { type: 'integer', description: 'Maximum sessions to list. Defaults to 10.' },
        },
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(rawArgs, exec) {
        const args = argsObject(rawArgs)
        const workspace = await workspaceFor(exec)
        const toolsRoot = resolveToolsRoot(workspace, harnessRoot)
        if (!toolsRoot) return { ok: false, workspace, error: 'no Solo-Code Harness checkout found' }
        const view = ['show', 'sessions', 'locks', 'validate'].includes(args.view) ? args.view : 'show'
        const limit = clampInteger(args.limit, 10, 1, 100)
        const dbPath = resolveStateDb(workspace, toolsRoot)
        if (!dbPath) {
          return { ok: false, view, workspace, stateRoot: toolsRoot, error: 'shared-state.db was not found' }
        }
        const payload = await readSharedState({
          dbPath,
          view,
          limit,
          cwd: workspace,
          harnessRoot,
          config: options,
          signal: exec.signal,
        })
        return {
          ...payload,
          workspace,
          stateRoot: toolsRoot,
        }
      },
    },
    {
      name: 'harness_check',
      host: 'independent',
      description:
        'Run one Solo-Code maintenance gate from the harness checkout: secret scan, garden drift, schema validation, lint budget, or the fast checklist.',
      parameters: {
        type: 'object',
        properties: {
          gate: {
            type: 'string',
            enum: ['secrets', 'garden', 'schemas', 'lint_budget', 'checklist'],
            description: 'Which gate to run. secrets scans a path; the others run the harness maintenance scripts.',
          },
          path: {
            type: 'string',
            description: 'Path to scan for secrets, inside the workspace. Defaults to the workspace root.',
          },
          timeout: {
            type: 'integer',
            description: 'Seconds before the gate is abandoned. Defaults to 300, or 900 for checklist.',
          },
        },
        required: ['gate'],
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(rawArgs, exec) {
        const args = argsObject(rawArgs)
        const workspace = await workspaceFor(exec)
        const toolsRoot = resolveToolsRoot(workspace, harnessRoot)
        if (!toolsRoot) return { ok: false, workspace, error: 'no Solo-Code Harness checkout found' }
        const gate = requireString(args.gate, 'gate')
        const timeout = clampInteger(args.timeout, gate === 'checklist' ? 900 : 300, 1, 1_800)
        let script
        let argv
        if (gate === 'secrets') {
          script = '.github/scripts/security_scan.py'
          const target = typeof args.path === 'string' && args.path.trim().length > 0 ? args.path : '.'
          argv = [toRepoPath(workspace, target)]
        } else if (gate === 'garden') {
          script = 'tools/garden.py'
          argv = []
        } else if (gate === 'schemas') {
          script = 'tools/validate_schemas.py'
          argv = []
        } else if (gate === 'lint_budget') {
          script = 'tools/check_lint_budget.py'
          argv = []
        } else if (gate === 'checklist') {
          script = '.github/scripts/checklist.py'
          argv = [workspace, '--fast']
        } else {
          throw new Error('gate must be secrets, garden, schemas, lint_budget, or checklist')
        }
        const result = await runHarnessScript({
          script,
          args: argv,
          cwd: workspace,
          harnessRoot,
          config: options,
          timeoutMs: timeout * 1_000,
          signal: exec.signal,
        })
        return {
          ok: result.ok === true,
          gate,
          workspace,
          ...processSummary(result, 6_000),
        }
      },
    },
    {
      name: 'harness_preflight',
      host: 'independent',
      description:
        'Report which Solo-Code worker CLIs (OpenCode, Kilo, Antigravity, FreeModel, DSH) are usable right now.',
      parameters: {
        type: 'object',
        properties: {
          strict: {
            type: 'boolean',
            description: 'Exit nonzero when any worker is unusable. Defaults to false.',
          },
        },
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(rawArgs, exec) {
        const args = argsObject(rawArgs)
        const workspace = await workspaceFor(exec)
        const argv = ['--json']
        if (args.strict === true) argv.push('--strict')
        const { result } = await runInWorkspace(exec, 'tools/worker_preflight.py', argv, { timeoutMs: 60_000 })
        return {
          ok: result.ok === true,
          workspace,
          preflight: parseJsonOutput(result) ?? processSummary(result),
        }
      },
    },
    {
      name: 'harness_restore',
      host: 'independent',
      description:
        'List or show Solo-Code workspace restore snapshots, or apply one. Applying overwrites workspace files and requires confirm: true plus approval.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'show', 'apply'],
            description: 'list snapshots, show one snapshot, or apply one snapshot.',
          },
          run_id: { type: 'string', description: 'Snapshot run id. Required for show and apply.' },
          confirm: { type: 'boolean', description: 'Must be true to apply a snapshot.' },
          delete_new: { type: 'boolean', description: 'Also delete files created after capture. Optional for apply.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(rawArgs, exec) {
        const args = argsObject(rawArgs)
        const workspace = await workspaceFor(exec)
        const argv = []
        if (args.action === 'list') {
          argv.push('list', '--root', workspace)
        } else if (args.action === 'show') {
          const runId = requireString(args.run_id, 'run_id')
          argv.push('show', runId, '--root', workspace)
        } else if (args.action === 'apply') {
          if (args.confirm !== true) throw new Error('apply requires confirm: true')
          const runId = requireString(args.run_id, 'run_id')
          argv.push('apply', runId, '--root', workspace, '--yes')
          if (args.delete_new === true) argv.push('--delete-new')
        } else {
          throw new Error('action must be list, show, or apply')
        }
        const { result } = await runInWorkspace(exec, 'tools/restore.py', argv, { timeoutMs: 300_000 })
        return {
          ok: result.ok === true,
          action: args.action,
          workspace,
          ...processSummary(result, 6_000),
        }
      },
    },
    {
      name: 'harness_delegate',
      host: 'independent',
      description:
        'Delegate a self-contained task to a Solo-Code worker engine and return its exit evidence. Workers target this workspace and are started without write-enabling flags. Requires approval unless dry_run is true.',
      parameters: {
        type: 'object',
        properties: {
          executor: {
            type: 'string',
            enum: ['opencode', 'kilo', 'dsh', 'antigravity', 'free'],
            description: 'Worker engine to run.',
          },
          prompt: {
            type: 'string',
            description: 'Self-contained brief; inline every path and rule the worker needs.',
          },
          model: { type: 'string', description: 'Optional provider/model override where the executor supports one.' },
          platform: {
            type: 'string',
            enum: ['claude', 'chatgpt'],
            description: 'FreeModel platform. Required when executor is free.',
          },
          timeout: {
            type: 'integer',
            description: 'Seconds before the worker is abandoned. Defaults to the plugin config (600); capped at 900.',
          },
          dry_run: {
            type: 'boolean',
            description: 'Return the planned command without spawning a worker.',
          },
          handoff: {
            type: 'boolean',
            description: 'Prepend the fresh context handoff checkpoint to the worker brief. Supported by opencode, kilo, antigravity, and free.',
          },
          worktree: {
            type: 'boolean',
            description: 'Run the worker in a fresh Git worktree from HEAD. Supported by opencode, kilo, and antigravity.',
          },
          enforce_scope: {
            type: 'boolean',
            description: 'Fail when the worker changes a path outside the workspace. Supported by opencode and free.',
          },
          restore_on_failure: {
            type: 'boolean',
            description: 'Restore the pre-run snapshot when the worker fails. Supported by opencode, antigravity, and free.',
          },
          record_receipt: {
            type: 'boolean',
            description: 'Record a task receipt for the run. Supported by opencode.',
          },
        },
        required: ['executor', 'prompt'],
        additionalProperties: false,
      },
      output: OUTPUT,
      async execute(rawArgs, exec) {
        const args = argsObject(rawArgs)
        const workspace = await workspaceFor(exec)
        const executor = requireString(args.executor, 'executor')
        const prompt = requireString(args.prompt, 'prompt')
        if (prompt.length > 30_000) {
          throw new Error('prompt is too long; keep it at or under 30000 characters')
        }
        const timeout = clampInteger(args.timeout, options.delegateTimeoutSeconds, 1, 900)
        const model = typeof args.model === 'string' && args.model.trim().length > 0 ? args.model.trim() : undefined
        const flags = {
          handoff: args.handoff === true,
          worktree: args.worktree === true,
          enforce_scope: args.enforce_scope === true,
          restore_on_failure: args.restore_on_failure === true,
          record_receipt: args.record_receipt === true,
        }
        const supportedFlags = {
          opencode: new Set(['handoff', 'worktree', 'enforce_scope', 'restore_on_failure', 'record_receipt']),
          kilo: new Set(['handoff', 'worktree']),
          dsh: new Set(),
          antigravity: new Set(['handoff', 'worktree', 'restore_on_failure']),
          free: new Set(['handoff', 'enforce_scope', 'restore_on_failure']),
        }
        if (!(executor in supportedFlags)) {
          throw new Error('executor must be opencode, kilo, dsh, antigravity, or free')
        }
        for (const [flag, enabled] of Object.entries(flags)) {
          if (enabled && !supportedFlags[executor].has(flag)) {
            throw new Error(`${executor} does not support ${flag}`)
          }
        }
        let script
        let argv
        if (executor === 'opencode' || executor === 'kilo') {
          script = executor === 'opencode' ? 'tools/opencode_delegate.py' : 'tools/kilo_cli_delegate.py'
          argv = [prompt, '--directory', workspace, '--timeout', String(timeout)]
          if (model) argv.push('--model', model)
        } else if (executor === 'dsh') {
          if (model) throw new Error('the dsh executor does not accept a model override')
          script = 'tools/dsh_delegate.py'
          argv = [prompt, '--timeout', String(timeout)]
        } else if (executor === 'antigravity') {
          script = 'tools/antigravity_delegate.py'
          argv = [prompt, '--target-dir', workspace, '--timeout', String(timeout)]
          if (model) argv.push('--model', model)
        } else if (executor === 'free') {
          const platform = requireString(args.platform, 'platform')
          if (!['claude', 'chatgpt'].includes(platform)) throw new Error('platform must be claude or chatgpt')
          const freeModel = requireString(model, 'model')
          script = 'tools/free_delegate.py'
          argv = [prompt, '--platform', platform, '--model', freeModel, '--directory', workspace, '--timeout', String(timeout)]
        } else {
          throw new Error('executor must be opencode, kilo, dsh, antigravity, or free')
        }
        if (flags.handoff) argv.push('--handoff')
        if (flags.worktree) argv.push('--worktree')
        if (flags.enforce_scope) argv.push('--enforce-scope')
        if (flags.restore_on_failure) argv.push('--restore-on-failure')
        if (flags.record_receipt) argv.push('--record-receipt')
        if (args.dry_run === true) {
          return {
            ok: true,
            dryRun: true,
            executor,
            workspace,
            timeoutSeconds: timeout,
            command: [script, ...argv],
          }
        }
        const { result } = await runInWorkspace(exec, script, argv, {
          timeoutMs: (timeout + 60) * 1_000,
        })
        return {
          ok: result.ok === true,
          executor,
          workspace,
          timeoutSeconds: timeout,
          ...processSummary(result, 6_000),
        }
      },
    },
  ]
}

export const TOOL_NAMES = Object.freeze([
  'harness_status',
  'harness_check_write',
  'harness_verify',
  'harness_review',
  'harness_route',
  'harness_context',
  'harness_memory',
  'harness_skills',
  'harness_state',
  'harness_check',
  'harness_preflight',
  'harness_restore',
  'harness_delegate',
])
