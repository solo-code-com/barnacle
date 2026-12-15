/**
 * Process runner and harness-root discovery for the Solo-Code Harness DSH
 * plugin. Commands are always argv lists: no shell, bounded output, bounded
 * time, and a workspace root that is checked before a path is handed to a
 * harness script.
 */

import { spawn } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_OUTPUT_BYTES = 262_144
const HEAD_BYTES = 16_384
const OFF_VALUES = new Set(['off', '0', 'disabled', 'false', 'no'])

export const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url))

/** Whether a directory looks like a Solo-Code Harness checkout. */
export function isHarnessRoot(root) {
  if (typeof root !== 'string' || root.length === 0) return false
  return existsSync(join(root, 'tools', 'gov_gate.py')) && existsSync(join(root, 'tools', 'router.py'))
}

/**
 * Find the harness checkout. Explicit config and environment win, then the
 * sibling `g-harness` checkout of this plugin project, then the process cwd.
 * @returns {{root: string | undefined, candidates: string[]}}
 */
export function resolveHarness(config = {}, packageRoot = PACKAGE_ROOT, cwd = process.cwd()) {
  const candidates = []
  const push = (value) => {
    if (typeof value !== 'string' || value.trim().length === 0) return
    const candidate = isAbsolute(value) ? resolve(value) : resolve(packageRoot, value)
    if (!candidates.includes(candidate)) candidates.push(candidate)
  }

  push(config.harnessRoot)
  push(process.env.G_HARNESS_ROOT)
  push(resolve(packageRoot, '..', 'g-harness'))
  push(resolve(packageRoot, '..'))
  push(cwd)

  for (const candidate of candidates) {
    if (isHarnessRoot(candidate)) return { root: candidate, candidates }
  }
  return { root: undefined, candidates }
}

/**
 * The workspace uses its own harness tools when it has them; otherwise the
 * plugin falls back to the configured checkout.
 */
export function resolveToolsRoot(workspaceRoot, harnessRoot) {
  if (isHarnessRoot(workspaceRoot)) return workspaceRoot
  return harnessRoot
}

/** Candidate Python executables, most specific first. */
export function pythonCandidates({ workspaceRoot, harnessRoot, config = {} } = {}) {
  const explicit = typeof config.python === 'string' && config.python.trim() && config.python.trim() !== 'auto'
  if (explicit) return [config.python.trim()]
  const fromEnv = typeof process.env.G_HARNESS_PYTHON === 'string' && process.env.G_HARNESS_PYTHON.trim()
  const candidates = []
  const add = (value) => {
    if (value && !candidates.includes(value)) candidates.push(value)
  }
  if (fromEnv) add(process.env.G_HARNESS_PYTHON.trim())
  for (const root of [workspaceRoot, harnessRoot]) {
    if (!root) continue
    for (const relativePath of [
      ['.venv', 'Scripts', 'python.exe'],
      ['.venv', 'bin', 'python'],
      ['venv', 'Scripts', 'python.exe'],
      ['venv', 'bin', 'python'],
    ]) {
      const candidate = join(root, ...relativePath)
      if (existsSync(candidate)) add(candidate)
    }
  }
  if (process.platform === 'win32') add('python')
  else {
    add('python3')
    add('python')
  }
  return candidates
}

function readBoundedFile(file, maxBytes) {
  const limit = Math.max(1024, maxBytes)
  const headLimit = Math.min(HEAD_BYTES, Math.floor(limit / 4))
  let size
  try {
    size = statSync(file).size
  } catch {
    return { text: '', truncated: false }
  }
  if (size <= limit) {
    try {
      return { text: readFileSync(file, 'utf8'), truncated: false }
    } catch {
      return { text: '', truncated: false }
    }
  }
  const tailLimit = limit - headLimit
  const fd = openSync(file, 'r')
  try {
    const headBuffer = Buffer.alloc(headLimit)
    const tailBuffer = Buffer.alloc(tailLimit)
    const headRead = readSync(fd, headBuffer, 0, headLimit, 0)
    const tailRead = readSync(fd, tailBuffer, 0, tailLimit, size - tailLimit)
    return {
      text: `${headBuffer.subarray(0, headRead).toString('utf8')}\n...[truncated ${size - limit} bytes]...\n${tailBuffer.subarray(0, tailRead).toString('utf8')}`,
      truncated: true,
    }
  } finally {
    closeSync(fd)
  }
}

/**
 * Run one argv list and return a bounded, JSON-safe result. A spawn failure is
 * returned as `spawnError` rather than thrown so callers can try another Python
 * candidate or report the exact executable that failed.
 */
export function runProcess(argv, options = {}) {
  const {
    cwd = process.cwd(),
    timeoutMs = 120_000,
    signal,
    input,
    env = process.env,
    maxOutputBytes = MAX_OUTPUT_BYTES,
  } = options

  return new Promise((resolvePromise) => {
    const started = Date.now()
    if (!Array.isArray(argv) || argv.length === 0 || typeof argv[0] !== 'string' || argv[0].length === 0) {
      resolvePromise({ ok: false, error: 'empty command', exitCode: null, stdout: '', stderr: '', durationMs: 0 })
      return
    }
    if (signal?.aborted) {
      resolvePromise({ ok: false, aborted: true, exitCode: null, stdout: '', stderr: '', durationMs: 0 })
      return
    }

    const tempDir = mkdtempSync(join(tmpdir(), 'g-harness-proc-'))
    const stdoutPath = join(tempDir, 'stdout.log')
    const stderrPath = join(tempDir, 'stderr.log')
    const stdinPath = join(tempDir, 'stdin.log')
    let child
    let stdoutFd
    let stderrFd
    let stdinFd = 'ignore'
    try {
      if (input !== undefined) {
        writeFileSync(stdinPath, String(input), 'utf8')
        stdinFd = openSync(stdinPath, 'r')
      }
      stdoutFd = openSync(stdoutPath, 'w')
      stderrFd = openSync(stderrPath, 'w')
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        stdio: [stdinFd, stdoutFd, stderrFd],
        windowsHide: true,
        shell: false,
      })
    } catch (error) {
      for (const fd of [stdinFd, stdoutFd, stderrFd]) {
        if (typeof fd === 'number') {
          try {
            closeSync(fd)
          } catch {
            // Already closed.
          }
        }
      }
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch {
        // A leftover temp directory is harmless; the call result still matters.
      }
      resolvePromise({
        ok: false,
        spawnError: error,
        error: error instanceof Error ? error.message : String(error),
        exitCode: null,
        stdout: '',
        stderr: '',
        durationMs: Date.now() - started,
      })
      return
    }
    for (const fd of [stdinFd, stdoutFd, stderrFd]) {
      if (typeof fd === 'number') {
        try {
          closeSync(fd)
        } catch {
          // Already closed.
        }
      }
    }

    let settled = false
    let timedOut = false
    let aborted = false
    let terminating = false

    const terminate = () => {
      if (terminating || child.exitCode !== null || child.signalCode !== null) return
      terminating = true
      if (process.platform === 'win32' && child.pid !== undefined) {
        try {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          })
          killer.on('error', () => {})
        } catch {
          // The child.kill fallback below still runs.
        }
        try {
          child.kill()
        } catch {
          // Already gone.
        }
        return
      }
      try {
        child.kill('SIGTERM')
      } catch {
        // Already gone.
      }
      const force = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Already gone.
        }
      }, 2_000)
      force.unref?.()
    }

    const onAbort = () => {
      aborted = true
      terminate()
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      terminate()
    }, Math.max(1_000, timeoutMs))
    timer.unref?.()

    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch {
        // A leftover temp directory is harmless; the call result still matters.
      }
      resolvePromise(result)
    }

    child.on('error', (error) => {
      const out = readBoundedFile(stdoutPath, maxOutputBytes)
      const err = readBoundedFile(stderrPath, Math.min(maxOutputBytes, 65_536))
      finish({
        ok: false,
        spawnError: error,
        error: error instanceof Error ? error.message : String(error),
        exitCode: null,
        stdout: out.text,
        stderr: err.text,
        durationMs: Date.now() - started,
        truncated: { stdout: out.truncated, stderr: err.truncated },
      })
    })
    child.on('close', (exitCode, exitSignal) => {
      const out = readBoundedFile(stdoutPath, maxOutputBytes)
      const err = readBoundedFile(stderrPath, Math.min(maxOutputBytes, 65_536))
      finish({
        ok: exitCode === 0 && !timedOut && !aborted,
        exitCode,
        signal: exitSignal,
        stdout: out.text,
        stderr: err.text,
        durationMs: Date.now() - started,
        timedOut,
        aborted,
        truncated: { stdout: out.truncated, stderr: err.truncated },
      })
    })
  })
}

function harnessEnv(harnessRoot, extra = {}) {
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    G_HARNESS_ROOT: harnessRoot ?? '',
    ...extra,
  }
}

/**
 * Run one harness script from the workspace's own tools directory when it has
 * one, else from the configured checkout.
 */
export async function runHarnessScript({
  script,
  args = [],
  cwd,
  harnessRoot,
  config = {},
  timeoutMs = 120_000,
  signal,
  input,
  env,
}) {
  const toolsRoot = resolveToolsRoot(cwd, harnessRoot)
  if (!toolsRoot) {
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      durationMs: 0,
      error: 'no Solo-Code Harness checkout found; set harnessRoot in the plugin config',
    }
  }
  const scriptPath = resolve(toolsRoot, script)
  if (!existsSync(scriptPath)) {
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      durationMs: 0,
      toolsRoot,
      error: `harness script not found: ${scriptPath}`,
    }
  }
  const candidates = pythonCandidates({ workspaceRoot: cwd, harnessRoot, config })
  if (candidates.length === 0) {
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      durationMs: 0,
      toolsRoot,
      error: 'no Python executable found; set python in the plugin config',
    }
  }

  let last
  for (const python of candidates) {
    const result = await runProcess([python, scriptPath, ...args], {
      cwd,
      timeoutMs,
      signal,
      input,
      env: harnessEnv(harnessRoot, env),
    })
    result.python = python
    result.toolsRoot = toolsRoot
    result.script = script
    last = result
    if (result.spawnError?.code === 'ENOENT' && candidates.length > 1) continue
    return result
  }
  return last
}

/** Run an inline Python program with the same interpreter selection as scripts. */
export async function runPython({
  code,
  args = [],
  cwd,
  harnessRoot,
  config = {},
  timeoutMs = 120_000,
  signal,
  input,
  env,
}) {
  const candidates = pythonCandidates({ workspaceRoot: cwd, harnessRoot, config })
  let last
  for (const python of candidates) {
    const result = await runProcess([python, '-c', code, ...args], {
      cwd,
      timeoutMs,
      signal,
      input,
      env: harnessEnv(harnessRoot, env),
    })
    result.python = python
    last = result
    if (result.spawnError?.code === 'ENOENT' && candidates.length > 1) continue
    return result
  }
  return last
}

/** Parse a command's stdout as JSON, or return undefined. */
export function parseJsonOutput(result) {
  if (!result || result.timedOut || result.aborted || result.truncated?.stdout) return undefined
  const text = String(result.stdout ?? '').replace(/^\uFEFF/, '').trim()
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** Resolve a path inside a workspace root and reject anything outside it. */
export function confinePath(root, raw) {
  if (typeof root !== 'string' || root.length === 0) throw new Error('workspace root is not available')
  if (typeof raw !== 'string' || raw.length === 0) throw new Error('path is required')
  const absoluteRoot = resolve(root)
  const target = resolve(absoluteRoot, raw)
  const rel = relative(absoluteRoot, target)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`path escapes the workspace root: ${raw}`)
  }
  return target
}

/** Convert a confined path to the repo-relative slash form harness scripts use. */
export function toRepoPath(root, raw) {
  const target = confinePath(root, raw)
  const rel = relative(resolve(root), target).replaceAll('\\', '/')
  return rel.length === 0 ? '.' : rel
}

/** Read a small UTF-8 file synchronously, returning a fallback on failure. */
export function readTextSync(path, fallback = '') {
  try {
    return readFileSync(path, 'utf-8')
  } catch {
    return fallback
  }
}

/** Resolve the data tier the way `tier_gate.resolve_tier` does. */
export function resolveTier(start) {
  let directory
  try {
    directory = resolve(start || '.')
  } catch {
    return 'client'
  }
  for (let current = directory; ; current = dirname(current)) {
    const marker = join(current, '.harness-tier')
    try {
      if (existsSync(marker) && statSync(marker).isFile()) {
        const value = readTextSync(marker).trim().toLowerCase()
        return ['client', 'personal', 'public'].includes(value) ? value : 'client'
      }
    } catch {
      return 'client'
    }
    const parent = dirname(current)
    if (parent === current) break
  }
  return 'client'
}

/** Resolve executor mode synchronously for prompt guidance. */
export function resolveExecutorModeSync(root, file = '.solocode/executor-mode') {
  const target = isAbsolute(file) ? file : resolve(root, file)
  try {
    return !OFF_VALUES.has(readTextSync(target).trim().toLowerCase())
  } catch {
    return true
  }
}

/** Return the last `maxChars` characters of a string, marking truncation. */
export function tailText(value, maxChars = 4_000) {
  const text = String(value ?? '')
  if (text.length <= maxChars) return text
  return `...[${text.length - maxChars} chars omitted]...\n${text.slice(-maxChars)}`
}

/** Keep both ends of a long string. */
export function headTailText(value, maxChars = 8_000) {
  const text = String(value ?? '')
  if (text.length <= maxChars) return text
  const head = Math.floor(maxChars / 3)
  const tail = maxChars - head
  return `${text.slice(0, head)}\n...[${text.length - maxChars} chars omitted]...\n${text.slice(-tail)}`
}
