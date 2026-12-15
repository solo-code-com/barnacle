/**
 * Solo-Code Harness for [DSH].
 *
 * One Host plugin mounted at the profile root contributes:
 * - native tools that call the harness governance, routing, review, handoff,
 *   memory, skill, state, and delegation capabilities;
 * - an approval and write-gate policy on `tools/pre-execute`;
 * - the harness skill/command/agent pack as a DSH skill provider;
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
  runHarnessScript,
  toRepoPath,
} from './harness.js'
import {
  classifyToolCall,
  executorModeOn,
  extractWritePaths,
  normalizeOptions,
  WRITE_TOOLS,
} from './rules.js'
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

async function decide(ctx, exec, options, harnessRoot) {
  const policy = classifyToolCall(exec.name, exec.arguments, options)
  if (policy.action === 'deny') return deny(policy.reason || 'denied by Solo-Code policy')
  if (policy.action === 'ask') return ask(policy.reason || 'approval required by Solo-Code policy')

  if (!WRITE_TOOLS.has(exec.name)) return undefined
  const workspace = await workspaceFor(ctx, exec, options)

  if (options.writeGate && await executorModeOn(options.executorModeFile, workspace)) {
    return deny('executor mode is on: delegate the write with harness_delegate instead of editing directly')
  }
  if (options.enforceGovernance) {
    return governanceDecision(ctx, exec, options, harnessRoot, workspace)
  }
  return undefined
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
        'Harness tools: harness_status, harness_check_write, harness_verify, harness_review, harness_route, harness_context, harness_memory, harness_skills, harness_state, harness_delegate.',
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
 * Mount the tools, policy, skill provider, and guidance section.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} config
 */
export function apply(ctx, config) {
  const options = normalizeOptions(config)
  const harness = resolveHarness(options, PACKAGE_ROOT)
  const harnessRoot = harness.root

  for (const tool of createTools({ ctx, options, harnessRoot })) {
    effect(ctx, () => ctx.tools.register(tool))
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await decide(ctx, exec, options, harnessRoot)
    return decision ?? next()
  })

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
