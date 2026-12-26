// reverse-api-engineer (RAE) CLI adapter for the DSH plugin.
// Zero runtime dependencies: only Node built-ins.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const EXPECTED_RAE_VERSION = '0.19.0'
export const EXPECTED_SCHEMA_VERSION = 1

/** Expand a leading ~ in a path. */
export function expandHome(p) {
  if (typeof p !== 'string' || p.length === 0) return p
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homedir(), p.slice(2))
  return p
}

/**
 * Run a child process and collect UTF-8 stdout/stderr with a cap.
 * Never uses a shell; arguments are passed as an array.
 * @returns {Promise<{exitCode:number, stdout:string, stderr:string, truncated:boolean}>}
 */
export function runProcess(command, args, opts = {}) {
  const {
    cwd,
    env,
    timeoutMs = 30_000,
    signal,
    stdin,
    maxOutputChars = 4_000_000,
  } = opts

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('ABORTED'))
      return
    }

    let child
    try {
      child = spawn(command, args, {
        cwd,
        env: env ? { ...process.env, ...env } : process.env,
        shell: false,
        windowsHide: true,
        stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(error)
      return
    }

    let stdout = ''
    let stderr = ''
    let truncated = false
    let settled = false

    const append = (current, chunk) => {
      const text = chunk.toString('utf8')
      if (current.length >= maxOutputChars) {
        truncated = true
        return current
      }
      const room = maxOutputChars - current.length
      if (text.length > room) {
        truncated = true
        return current + text.slice(0, room)
      }
      return current + text
    }

    const finish = (error, exitCode) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) {
        try { child.kill() } catch { /* already gone */ }
        reject(error)
        return
      }
      resolve({ exitCode, stdout, stderr, truncated })
    }

    const timer = setTimeout(() => {
      finish(new Error(`command timed out after ${timeoutMs} ms`))
    }, timeoutMs)

    const onAbort = () => {
      finish(signal?.reason instanceof Error ? signal.reason : new Error('ABORTED'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk) })
    child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk) })

    if (stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* EPIPE: child exited before reading stdin */ })
      child.stdin.end(stdin, 'utf8')
    }

    child.on('error', (error) => finish(error))
    child.on('close', (code) => finish(null, code ?? -1))
  })
}

/** Keep the tail of a string (most recent output matters). */
export function tail(text, maxChars) {
  if (typeof text !== 'string') return ''
  if (text.length <= maxChars) return text
  return `...[${text.length - maxChars} chars omitted]...\n` + text.slice(-maxChars)
}

/** Read RAE home and config path (honours RAE_HOME). */
export function raePaths(env = process.env) {
  const home = env.RAE_HOME && env.RAE_HOME.trim()
    ? expandHome(env.RAE_HOME.trim())
    : path.join(homedir(), '.reverse-api')
  return { home, configPath: path.join(home, 'config.json') }
}

export function readRaeConfig(env = process.env) {
  const { home, configPath } = raePaths(env)
  if (!existsSync(configPath)) {
    return { home, configPath, exists: false, config: {}, error: null }
  }
  try {
    const raw = readFileSync(configPath, 'utf8')
    const parsed = raw.trim() ? JSON.parse(raw) : {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { home, configPath, exists: true, config: {}, error: 'config.json is not a JSON object' }
    }
    return { home, configPath, exists: true, config: parsed, error: null }
  } catch (error) {
    return { home, configPath, exists: true, config: {}, error: `cannot parse config.json: ${error.message}` }
  }
}

export function writeRaeConfig(mergedConfig, env = process.env) {
  const { home, configPath } = raePaths(env)
  mkdirSync(home, { recursive: true })
  const tmp = `${configPath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, JSON.stringify(mergedConfig, null, 2) + '\n', 'utf8')
  renameSync(tmp, configPath)
  return { home, configPath }
}

export const ALLOWED_CONFIG_KEYS = new Set([
  'sdk', 'agent_provider', 'chrome_browser_url', 'manual_browser',
  'agent_browser_notes', 'agent_browser_npx_package',
  'claude_code_model', 'claude_setting_sources', 'claude_effort',
  'codex_model', 'codex_effort', 'codex_home',
  'copilot_model', 'copilot_silence_limit',
  'cursor_model', 'cursor_web_search', 'cursor_setting_sources',
  'opencode_model', 'opencode_provider', 'opencode_auto_start',
  'opencode_base_url', 'opencode_npx_package', 'opencode_silence_limit',
  'hermes_model', 'hermes_provider', 'hermes_max_turns',
  'agy_model', 'antigravity_model', 'antigravity_thinking_level',
  'ollama_auto_start', 'ollama_base_url',
  'output_dir', 'output_language', 'real_time_sync', 'generate_cli',
  'generate_mcp', 'sandbox', 'isolated', 'allowed_origins', 'isolated_model',
])

export const EXPECTED_COMMANDS = ['agent', 'batch', 'check', 'engineer', 'list', 'run', 'show']

/** Resolve the executable: explicit raeBin, else RAE_BIN env, else PATH lookup name. */
export function resolveRaeBin(config = {}, env = process.env) {
  const fromConfig = typeof config.raeBin === 'string' ? config.raeBin.trim() : ''
  if (fromConfig) return expandHome(fromConfig)
  const fromEnv = typeof env.RAE_BIN === 'string' ? env.RAE_BIN.trim() : ''
  if (fromEnv) return expandHome(fromEnv)
  return 'reverse-api-engineer'
}

function installHint(bin, env) {
  return (
    `reverse-api-engineer binary not found or not runnable (${bin}). ` +
    `Install it with "uv tool install reverse-api-engineer" (or from source: ` +
    `"uv pip install --python <venv-python> reverse-api-engineer"), make sure it is on PATH, ` +
    `or set raeBin in the plugin config / RAE_BIN in the environment. ` +
    (env.RAE_HOME ? `RAE_HOME=${env.RAE_HOME}.` : '')
  )
}

/**
 * Run the RAE CLI with the given argv (without the binary).
 * @returns {Promise<{exitCode:number, stdout:string, stderr:string, truncated:boolean}>}
 */
export async function runRae(argv, options = {}) {
  const { config = {}, signal, timeoutMs, stdin, env = process.env, cwd } = options
  const bin = resolveRaeBin(config, env)
  try {
    return await runProcess(bin, argv, { signal, timeoutMs, stdin, env, cwd })
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'EACCES')) {
      const err = new Error(installHint(bin, env))
      err.code = error.code
      throw err
    }
    throw error
  }
}

/** Parse stdout that must contain a single JSON value. */
export function parseSingleJson(stdout) {
  const text = (stdout ?? '').trim()
  if (!text) return { value: undefined, error: 'stdout was empty' }
  try {
    return { value: JSON.parse(text), error: null }
  } catch (error) {
    return { value: undefined, error: `stdout is not valid JSON: ${error.message}` }
  }
}

/** Parse NDJSON (batch output); returns parsed objects and per-line errors. */
export function parseNdjson(stdout) {
  const events = []
  const errors = []
  const lines = (stdout ?? '').split(/\r?\n/)
  lines.forEach((line, index) => {
    const text = line.trim()
    if (!text) return
    try {
      events.push(JSON.parse(text))
    } catch (error) {
      errors.push({ line: index + 1, error: error.message, sample: text.slice(0, 200) })
    }
  })
  return { events, errors }
}

/**
 * Build a canonical tool value from a RAE single-JSON invocation.
 * On a successful parse the payload is spread; meta fields are added.
 */
export function finalizeSingle(command, result, maxOutputChars) {
  const { value, error } = parseSingleJson(result.stdout)
  const meta = { command, exit_code: result.exitCode }
  const stderrTail = result.stderr.trim()
  if (stderrTail) meta.stderr_tail = tail(stderrTail, Math.min(4000, maxOutputChars))
  if (result.truncated) meta.stdout_truncated = true

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { ...value, ...meta }
  }
  if (Array.isArray(value)) {
    return { command, exit_code: result.exitCode, items: value, count: value.length, ...meta }
  }
  return {
    status: 'error',
    ...meta,
    parse_error: error ?? 'stdout was not a JSON object',
    stdout_tail: tail(result.stdout, Math.min(8000, maxOutputChars)),
    ...(stderrTail ? { stderr_tail: meta.stderr_tail } : {}),
  }
}

/** Clip a long script stdout/stderr for model-facing output. */
export function clipScriptOutput(value, maxChars) {
  if (!value || typeof value !== 'object') return value
  const out = { ...value }
  for (const key of ['stdout', 'stderr']) {
    if (typeof out[key] === 'string' && out[key].length > maxChars) {
      const original = out[key].length
      out[key] = tail(out[key], maxChars)
      out[`${key}_chars`] = original
      out[`${key}_truncated`] = true
    }
  }
  return out
}

/** Pretty JSON text for output.render. */
export function renderJson(_args, value) {
  let text
  try {
    text = JSON.stringify(value, null, 2)
  } catch (error) {
    text = `[unserializable result: ${error.message}]`
  }
  return [{ type: 'text', text: text ?? 'null' }]
}

/** Positive finite integer helper for timeouts. */
export function clampTimeoutMs(requestedSeconds, defaultMs, maxMs) {
  const secs = Number(requestedSeconds)
  let ms = defaultMs
  if (Number.isFinite(secs) && secs > 0) ms = Math.round(secs * 1000)
  if (!Number.isFinite(ms) || ms <= 0) ms = defaultMs
  return Math.min(Math.max(ms, 1000), maxMs)
}
