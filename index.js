/**
 * Barnacle: Solo-Code Harness for [DSH].
 *
 * One Host plugin mounted at the profile root contributes:
 * - native tools that call the harness governance, routing, review, handoff,
 *   memory, skill, state, check, preflight, restore, and delegation capabilities;
 * - an approval, secret-scan, write-gate, and commit-receipt policy on
 *   `tools/pre-execute`;
 * - session-start handoff injection and a pre-compaction checkpoint;
 * - the harness skill/command/agent pack as a DSH skill provider;
 * - human slash commands over the read/check/verify surfaces;
 * - a compact system-prompt section with the current tier and executor mode.
 *
 * Every registration is a Cordis effect. The DSH kernel is untouched.
 */

import { resolve } from 'node:path'
import {
  PACKAGE_ROOT,
  parseJsonOutput,
  resolveExecutorModeSync,
  resolveHarness,
  resolveTier,
  resolveToolsRoot,
  runHarnessScript,
  runProcess,
  toRepoPath,
} from './harness.js'
import {
  classifyToolCall,
  executorModeOn,
  extractWritePaths,
  findSecretInWrite,
  isGitCommitCommand,
  normalizeOptions,
  shellText,
  SHELL_TOOLS,
  WRITE_TOOLS,
} from './rules.js'
import { runReviewReceipt } from './review.js'
import { CORE_SKILLS, createSkillProvider } from './skills.js'
import { createTools } from './tools.js'

export const name = 'barnacle'
export const inject = ['tools']

export { classifyShellCommand, classifyToolCall, DESTRUCTIVE_PATTERNS, executorModeOn, normalizeOptions } from './rules.js'
export { resolveHarness, resolveToolsRoot, resolveTier } from './harness.js'

const ASK_DISPLAY = { en: 'Solo-Code requires approval for this action.', vi: 'Solo-Code cần bạn duyệt thao tác này.' }

async function workspaceFor(ctx, exec, options) {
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

function sessionWorkspace(ctx, session, options) {
  try {
    const wd = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
    const directory = wd && typeof wd.get === 'function' ? wd.get(session) : session?.header?.cwd
    if (typeof directory === 'string' && directory.length > 0) return directory
  } catch {
    // Fall through.
  }
  if (options.workspaceRoot) return resolve(options.workspaceRoot)
  return process.cwd()
}

function ask(reason) {
  return { kind: 'ask', reason, displayReason: ASK_DISPLAY }
}

function deny(reason) {
  return { kind: 'deny', reason }
}

async function governanceDecision(ctx, exec, options, harnessRoot, workspace) {
  const paths = extractWritePaths(exec.name, exec.arguments)
  if (paths.length === 0) return undefined
  let normalized
  try {
    normalized = paths.map((path) => toRepoPath(workspace, path))
  } catch (error) {
    return deny(error instanceof Error ? error.message : String(error))
  }
  const result = await runHarnessScript({
    script: 'tools/gov_gate.py',
    args: ['check-write', '--json', '--root', workspace, ...normalized],
    cwd: workspace,
    harnessRoot,
    config: options,
    timeoutMs: 30_000,
    signal: exec.signal,
  })
  if (result.timedOut || result.aborted) {
    return deny('Solo-Code governance check did not finish; write refused')
  }
  const envelope = parseJsonOutput(result)
  if (envelope === undefined) {
    return deny(`Solo-Code governance check returned no decision: ${result.error || result.stderr || 'unknown error'}`)
  }
  if (envelope.code === 0) return undefined
  if (envelope.code === 4 && envelope.details?.executor_mode === true && options.writeGate !== true) {
    return undefined
  }
  return deny(envelope.summary || 'write refused by Solo-Code governance')
}

async function commitGate(ctx, exec, options, harnessRoot, workspace) {
  const toolsRoot = resolveToolsRoot(workspace, harnessRoot)
  if (!toolsRoot) return deny('no Solo-Code Harness checkout found; commit refused')
  const { result, json } = await runReviewReceipt({
    toolsRoot,
    workspace,
    argv: ['verify', '--json'],
    harnessRoot,
    config: options,
    signal: exec.signal,
  })
  if (result.ok) return undefined
  if (result.timedOut || result.aborted) {
    return deny('review receipt check did not finish; commit refused')
  }
  if (result.exitCode === 1) {
    return deny(json?.reason || 'review receipt required for this staged tree')
  }
  return deny(`review receipt check failed: ${json?.reason || result.error || result.stderr || 'unknown error'}`)
}

async function decide(ctx, exec, options, harnessRoot) {
  const policy = classifyToolCall(exec.name, exec.arguments, options)
  if (policy.action === 'deny') return deny(policy.reason || 'denied by Solo-Code policy')

  if (options.enforceGovernance && options.enforceReviewReceipt && SHELL_TOOLS.has(exec.name)) {
    const command = shellText(exec.arguments)
    if (isGitCommitCommand(command)) {
      const workspace = await workspaceFor(ctx, exec, options)
      const gate = await commitGate(ctx, exec, options, harnessRoot, workspace)
      if (gate !== undefined) return gate
    }
  }

  if (policy.action === 'ask') return ask(policy.reason || 'approval required by Solo-Code policy')

  if (options.scanSecrets && WRITE_TOOLS.has(exec.name)) {
    const secret = findSecretInWrite(exec.name, exec.arguments)
    if (secret !== undefined) {
      return deny(`secret material detected in ${exec.name} (${secret}); write refused`)
    }
  }

  if (!WRITE_TOOLS.has(exec.name)) {
    return undefined
  }

  const workspace = await workspaceFor(ctx, exec, options)
  if (options.writeGate && await executorModeOn(options.executorModeFile, workspace)) {
    return deny('executor mode is on: delegate the write with harness_delegate instead of editing directly')
  }
  if (options.enforceGovernance) {
    return governanceDecision(ctx, exec, options, harnessRoot, workspace)
  }
  return undefined
}

function parsePorcelainPaths(stdout) {
  const paths = []
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (line.length < 4) continue
    let path = line.slice(3).trim()
    if (path.includes(' -> ')) path = path.split(' -> ').pop()
    if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1)
    if (path.length > 0) paths.push(path)
  }
  return [...new Set(paths)].slice(0, 20)
}

async function changedFiles(workspace) {
  const result = await runProcess(['git', '-C', workspace, 'status', '--porcelain'], {
    cwd: workspace,
    timeoutMs: 10_000,
  })
  if (!result.ok) return []
  return parsePorcelainPaths(result.stdout)
}

async function stampCheckpoint(ctx, session, options, harnessRoot) {
  const workspace = sessionWorkspace(ctx, session, options)
  const targets = await changedFiles(workspace)
  if (targets.length === 0) return
  const argv = ['--stamp', '--root', workspace]
  for (const target of targets) argv.push('--targets', target)
  await runHarnessScript({
    script: 'tools/context_pack.py',
    args: argv,
    cwd: workspace,
    harnessRoot,
    config: options,
    timeoutMs: 30_000,
  })
}

async function injectHandoff(ctx, agent, signal, options, harnessRoot) {
  if (agent?.session?.header?.origin === 'subagent') return
  const workspace = await workspaceFor(ctx, { agent, signal }, options)
  const result = await runHarnessScript({
    script: 'tools/context_pack.py',
    args: ['--render', '--root', workspace],
    cwd: workspace,
    harnessRoot,
    config: options,
    timeoutMs: 15_000,
    signal,
  })
  const text = String(result.stdout ?? '').trim()
  if (!result.ok || text.length === 0 || typeof agent?.inject !== 'function') return
  const content = [{ type: 'text', text }]
  try {
    await Promise.resolve(agent.inject({ content, source: { kind: 'barnacle' } }))
  } catch {
    await Promise.resolve(agent.inject({ content, source: { kind: 'user' } }))
  }
}

function textResult(value) {
  const text = JSON.stringify(value, null, 2)
  return text.length > 12_000 ? `${text.slice(0, 12_000)}\n...[truncated]` : text
}

function createCommands(toolMap) {
  const runTool = async (toolName, args, invocation) => {
    const tool = toolMap.get(toolName)
    if (tool === undefined) return { kind: 'error', text: `unknown Barnacle tool: ${toolName}` }
    try {
      const signal = invocation.signal ?? new AbortController().signal
      const result = await tool.execute(args, { agent: invocation.agent, signal })
      return { kind: 'success', text: textResult(result) }
    } catch (error) {
      return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
    }
  }

  return [
    {
      name: 'harness-status',
      description: 'Show Solo-Code Harness governance and usage status',
      handler: (invocation) => runTool('harness_status', { include_usage: true }, invocation),
    },
    {
      name: 'harness-verify',
      description: 'Run the Solo-Code governance verification gate',
      input: { hint: '[affected|full]' },
      handler: (invocation) => {
        const mode = invocation.rawInput.trim().toLowerCase() === 'full' ? 'full' : 'affected'
        return runTool('harness_verify', { mode }, invocation)
      },
    },
    {
      name: 'harness-route',
      description: 'Route a task with the Solo-Code router or fleet planner',
      input: { hint: '<task>' },
      handler: (invocation) => {
        const task = invocation.rawInput.trim()
        if (task.length === 0) return { kind: 'error', text: 'Usage: /harness-route <task>' }
        return runTool('harness_route', { task }, invocation)
      },
    },
    {
      name: 'harness-context',
      description: 'Read, render, or stamp the Solo-Code handoff pack',
      input: { hint: '[read|render|stamp <paths...>]' },
      handler: (invocation) => {
        const raw = invocation.rawInput.trim()
        if (raw.length === 0 || raw === 'read') return runTool('harness_context', { action: 'read' }, invocation)
        if (raw === 'render') return runTool('harness_context', { action: 'render' }, invocation)
        if (raw.startsWith('stamp ')) {
          const targets = raw.slice(6).trim().split(/\s+/).filter(Boolean)
          if (targets.length === 0) return { kind: 'error', text: 'Usage: /harness-context stamp <paths...>' }
          return runTool('harness_context', { action: 'stamp', targets }, invocation)
        }
        return { kind: 'error', text: 'Usage: /harness-context [read|render|stamp <paths...>]' }
      },
    },
    {
      name: 'harness-memory',
      description: 'Read, search, or append the Solo-Code persistent memory',
      input: { hint: '[read|search <query>|append <text>]' },
      handler: (invocation) => {
        const raw = invocation.rawInput.trim()
        if (raw.length === 0 || raw === 'read') return runTool('harness_memory', { action: 'read' }, invocation)
        if (raw.startsWith('search ')) return runTool('harness_memory', { action: 'search', query: raw.slice(7).trim() }, invocation)
        if (raw.startsWith('append ')) return runTool('harness_memory', { action: 'append', text: raw.slice(7).trim() }, invocation)
        return { kind: 'error', text: 'Usage: /harness-memory [read|search <query>|append <text>]' }
      },
    },
    {
      name: 'harness-skills',
      description: 'List, load, or route the Solo-Code skill pack',
      input: { hint: '[list|get <name>|route <prompt>]' },
      handler: (invocation) => {
        const raw = invocation.rawInput.trim()
        if (raw.length === 0 || raw === 'list') return runTool('harness_skills', { action: 'list' }, invocation)
        if (raw.startsWith('get ')) return runTool('harness_skills', { action: 'get', name: raw.slice(4).trim() }, invocation)
        if (raw.startsWith('route ')) return runTool('harness_skills', { action: 'route', prompt: raw.slice(6).trim() }, invocation)
        return { kind: 'error', text: 'Usage: /harness-skills [list|get <name>|route <prompt>]' }
      },
    },
    {
      name: 'harness-state',
      description: 'Read the Solo-Code shared state database',
      input: { hint: '[show|sessions|locks|validate]' },
      handler: (invocation) => {
        const view = invocation.rawInput.trim().toLowerCase()
        const allowed = ['show', 'sessions', 'locks', 'validate']
        return runTool('harness_state', { view: allowed.includes(view) ? view : 'show' }, invocation)
      },
    },
    {
      name: 'harness-review',
      description: 'Verify, inspect, or build the Solo-Code review receipt and brief',
      input: { hint: '[verify|stats|pack]' },
      handler: (invocation) => {
        const action = invocation.rawInput.trim().toLowerCase()
        const allowed = ['verify', 'stats', 'pack']
        if (!allowed.includes(action || 'verify')) {
          return { kind: 'error', text: 'Usage: /harness-review [verify|stats|pack]' }
        }
        return runTool('harness_review', { action: action || 'verify' }, invocation)
      },
    },
    {
      name: 'harness-check',
      description: 'Run one Solo-Code maintenance gate',
      input: { hint: '<secrets|garden|schemas|lint_budget|checklist> [path]' },
      handler: (invocation) => {
        const raw = invocation.rawInput.trim()
        if (raw.length === 0) return { kind: 'error', text: 'Usage: /harness-check <secrets|garden|schemas|lint_budget|checklist> [path]' }
        const [gate, ...rest] = raw.split(/\s+/)
        const path = rest.join(' ').trim()
        return runTool('harness_check', path.length > 0 ? { gate, path } : { gate }, invocation)
      },
    },
    {
      name: 'harness-preflight',
      description: 'Report which Solo-Code worker CLIs are usable',
      handler: (invocation) => runTool('harness_preflight', {}, invocation),
    },
    {
      name: 'harness-restore',
      description: 'List or show Solo-Code restore snapshots',
      input: { hint: '[list|show <run_id>]' },
      handler: (invocation) => {
        const raw = invocation.rawInput.trim()
        if (raw.length === 0 || raw === 'list') return runTool('harness_restore', { action: 'list' }, invocation)
        if (raw.startsWith('show ')) return runTool('harness_restore', { action: 'show', run_id: raw.slice(5).trim() }, invocation)
        return { kind: 'error', text: 'Usage: /harness-restore [list|show <run_id>]' }
      },
    },
  ]
}

function guidanceText(ctx, options, harnessRoot) {
  return (context) => {
    let workspace = options.workspaceRoot ? resolve(options.workspaceRoot) : process.cwd()
    try {
      const session = context?.session
      if (session !== undefined) {
        const wd = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
        const directory = wd && typeof wd.get === 'function' ? wd.get(session) : session.header?.cwd
        if (typeof directory === 'string' && directory.length > 0) workspace = directory
      }
    } catch {
      // Keep the process cwd fallback.
    }
    const tier = resolveTier(workspace)
    const executor = resolveExecutorModeSync(workspace, options.executorModeFile)
    const lines = [
      `Barnacle (Solo-Code Harness) is active for this workspace (tier=${tier}, executor mode=${executor ? 'on' : 'off'}).`,
    ]
    if (harnessRoot) {
      lines.push(
        'Harness tools: harness_status, harness_check_write, harness_verify, harness_review, harness_route, harness_context, harness_memory, harness_skills, harness_state, harness_check, harness_preflight, harness_restore, harness_delegate.',
      )
      lines.push(
        'Before editing a harness control path or relying on a staged review, call harness_check_write or harness_review. When executor mode is on, delegate writes with harness_delegate instead of editing directly.',
      )
    } else {
      lines.push('No Solo-Code Harness checkout was found; set harnessRoot in the plugin config to enable the harness tools.')
    }
    return lines.join('\n')
  }
}

function effect(ctx, callback) {
  return typeof ctx.effect === 'function' ? ctx.effect(callback) : callback()
}

/**
 * Mount the tools, policy, session hooks, commands, skill provider, and guidance.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} config
 */
export function apply(ctx, config) {
  const options = normalizeOptions(config)
  const harness = resolveHarness(options, PACKAGE_ROOT)
  const harnessRoot = harness.root

  const tools = createTools({ ctx, options, harnessRoot })
  const toolMap = new Map(tools.map((tool) => [tool.name, tool]))
  for (const tool of tools) {
    effect(ctx, () => ctx.tools.register(tool))
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await decide(ctx, exec, options, harnessRoot)
    return decision ?? next()
  })

  if (options.autoHandoff) {
    ctx.on('agent/created', async ({ agent, signal }) => {
      try {
        await injectHandoff(ctx, agent, signal, options, harnessRoot)
      } catch {
        // A handoff must never break session creation.
      }
    })
  }

  if (options.autoCheckpoint) {
    ctx.on('session/event', (session, event) => {
      if (event?.type !== 'compaction/start') return
      void stampCheckpoint(ctx, session, options, harnessRoot).catch(() => {})
    })
  }

  const commands = typeof ctx.get === 'function' ? ctx.get('commands') : undefined
  if (commands !== undefined && typeof commands.register === 'function') {
    for (const definition of createCommands(toolMap)) {
      effect(ctx, () => commands.register(definition))
    }
  }

  const skills = typeof ctx.get === 'function' ? ctx.get('skills') : undefined
  if (skills !== undefined) {
    for (const skill of CORE_SKILLS) {
      effect(ctx, () => skills.register({ ...skill, source: 'bundled' }))
    }
    if (typeof skills.registerProvider === 'function') {
      effect(ctx, () => skills.registerProvider(() => createSkillProvider({ harnessRoot, options })))
    }
  }

  const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
  if (systemPrompt !== undefined && options.injectGuidance && typeof systemPrompt.section === 'function') {
    const order = typeof systemPrompt.getSectionOrder === 'function'
      ? systemPrompt.getSectionOrder('MCP_SERVERS')
      : 3100
    effect(ctx, () => systemPrompt.section({
      name: 'barnacle',
      order,
      text: guidanceText(ctx, options, harnessRoot),
    }))
  }
}
