// reverse-api-engineer (RAE) CLI adapter for the DSH plugin.
// Zero runtime dependencies: only Node built-ins.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const EXPECTED_RAE_VERSION = '0.19.0'
export const EXPECTED_SCHEMA_VERSION = 1
export const DEFAULT_RAE_BIN = 'reverse-api-engineer'

/** Expand a leading ~ in a path. */
export function expandHome(p) {
  if (typeof p !== 'string' || p.length === 0) return p
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homedir(), p.slice(2))
  return p
}

function makeAbortError(signal) {
  const reason = signal && signal.reason
  const message = reason instanceof Error && reason.message ? reason.message : 'ABORTED'
  const error = new Error(message)
  error.name = 'AbortError'
  error.code = 'ABORTED'
  if (reason && typeof reason === 'object' && reason.code) error.reason_code = reason.code
  return error
}

/** Kill a child and, on Windows, its whole process tree (RAE may spawn agents/browsers). */
function killProcessTree(child) {
  if (!child || typeof child.pid !== 'number') return
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      killer.on('error', () => {})
      killer.unref()
    } catch { /* fall back to child.kill below */ }
  }
  try { child.kill('SIGKILL') } catch { /* already gone */ }
}

/**
 * Bounded collector for child stdout/stderr. Keeps the first quarter and the
 * last three quarters of the cap, so long NDJSON streams retain both early
 * lifecycle events and the terminal result at the end.
 */
function createOutputBuffer(maxChars) {
  const limit = Math.max(1, Math.floor(Number(maxChars) || 1))
  const headLimit = Math.max(1, Math.floor(limit / 4))
  const tailLimit = Math.max(0, limit - headLimit)
  let head = ''
  let tail = ''
  let total = 0
  return {
    push(chunk) {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      total += text.length
      if (head.length < headLimit) {
        const room = headLimit - head.length
        head += text.slice(0, room)
        const rest = text.slice(room)
        if (rest && tailLimit > 0) {
          tail += rest
          if (tail.length > tailLimit) tail = tail.slice(-tailLimit)
        }
      } else if (tailLimit > 0) {
        tail += text
        if (tail.length > tailLimit) tail = tail.slice(-tailLimit)
      }
    },
    get truncated() { return total > limit },
    text() {
      if (total <= limit) return head + tail
      // Long streams (agent/batch NDJSON) put the final result at the very end.
      // Keep the first quarter and the last three quarters, trimming both joins
      // to line boundaries when possible so NDJSON stays parseable.
      let h = head
      const lastNewline = h.lastIndexOf('\n')
      if (lastNewline >= 0) h = h.slice(0, lastNewline + 1)
      let t = tail
      const firstNewline = t.indexOf('\n')
      if (firstNewline >= 0 && firstNewline < 4096) t = t.slice(firstNewline + 1)
      return h + t
    },
  }
}

/**
 * Run a child process and collect UTF-8 stdout/stderr with a cap.
 * Never uses a shell; arguments are passed as an array.
 * Rejects with error.code = ETIMEDOUT / ABORTED (or the spawn errno) and attaches
 * error.partialStdout / error.partialStderr so callers can salvage progress.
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
    if (signal && signal.aborted) {
      reject(makeAbortError(signal))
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

    const stdoutBuffer = createOutputBuffer(maxOutputChars)
    const stderrBuffer = createOutputBuffer(maxOutputChars)
    let settled = false

    const finish = (error, exitCode) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      const stdout = stdoutBuffer.text()
      const stderr = stderrBuffer.text()
      if (error) {
        error.partialStdout = stdout
        error.partialStderr = stderr
        killProcessTree(child)
        reject(error)
        return
      }
      resolve({ exitCode, stdout, stderr, truncated: stdoutBuffer.truncated })
    }

    const timer = setTimeout(() => {
      const error = new Error('command timed out after ' + timeoutMs + ' ms')
      error.code = 'ETIMEDOUT'
      error.timeoutMs = timeoutMs
      finish(error)
    }, timeoutMs)

    const onAbort = () => { finish(makeAbortError(signal)) }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    // Decode as a stream so multi-byte UTF-8 characters split across chunks stay intact.
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdoutBuffer.push(chunk) })
    child.stderr.on('data', (chunk) => { stderrBuffer.push(chunk) })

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
  return '...[' + (text.length - maxChars) + ' chars omitted]...\n' + text.slice(-maxChars)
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
    return { home, configPath, exists: true, config: {}, error: 'cannot parse config.json: ' + error.message }
  }
}

export function writeRaeConfig(mergedConfig, env = process.env) {
  const { home, configPath } = raePaths(env)
  mkdirSync(home, { recursive: true })
  const tmp = configPath + '.tmp-' + process.pid + '-' + Date.now()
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

// JSON value types accepted by upstream RAE for each config key (config.py _CONFIG_TYPES
// plus the isolation/policy keys that upstream validates strictly where they are read).
const CONFIG_TYPE_RULES = new Map()
const defineConfigTypes = (keys, kind) => {
  for (const key of keys) CONFIG_TYPE_RULES.set(key, kind)
}
defineConfigTypes([
  'agent_provider', 'agent_browser_notes', 'agent_browser_npx_package',
  'antigravity_model', 'claude_code_model', 'copilot_model', 'cursor_model',
  'opencode_base_url', 'opencode_model', 'opencode_npx_package', 'opencode_provider',
  'ollama_base_url', 'output_language', 'sdk',
], 'string')
defineConfigTypes([
  'cursor_web_search', 'ollama_auto_start', 'opencode_auto_start', 'real_time_sync',
  'generate_cli', 'generate_mcp', 'sandbox', 'isolated',
], 'boolean')
defineConfigTypes([
  'antigravity_thinking_level', 'chrome_browser_url', 'claude_effort', 'codex_effort',
  'codex_home', 'codex_model', 'agy_model', 'hermes_model', 'hermes_provider',
  'manual_browser', 'output_dir', 'isolated_model',
], 'nullable-string')
defineConfigTypes(['claude_setting_sources', 'allowed_origins'], 'array')
defineConfigTypes(['cursor_setting_sources'], 'nullable-array')
defineConfigTypes(['copilot_silence_limit', 'opencode_silence_limit'], 'nullable-number')
defineConfigTypes(['hermes_max_turns'], 'nullable-integer')

/**
 * Validate one RAE config value against the JSON type upstream reads for that key.
 * Returns null when valid or when the key is not in the typed schema.
 */
export function validateConfigValue(key, value) {
  const kind = CONFIG_TYPE_RULES.get(key)
  if (!kind) return null
  const ok = {
    'string': () => typeof value === 'string',
    'boolean': () => typeof value === 'boolean',
    'nullable-string': () => value === null || typeof value === 'string',
    'array': () => Array.isArray(value),
    'nullable-array': () => value === null || Array.isArray(value),
    'nullable-number': () => value === null || (typeof value === 'number' && Number.isFinite(value)),
    'nullable-integer': () => value === null || Number.isInteger(value),
  }[kind]()
  if (ok) return null
  const expected = {
    'string': 'a string',
    'boolean': 'a boolean',
    'nullable-string': 'a string or null',
    'array': 'an array',
    'nullable-array': 'an array or null',
    'nullable-number': 'a finite number or null',
    'nullable-integer': 'an integer or null',
  }[kind]
  return 'expected ' + expected
}

/** List wrong-typed keys in an existing config (upstream would silently ignore them). */
export function configTypeIssues(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return []
  const issues = []
  for (const key of Object.keys(config)) {
    const error = validateConfigValue(key, config[key])
    if (error) issues.push({ key, error })
  }
  return issues
}

export const EXPECTED_COMMANDS = ['agent', 'batch', 'check', 'engineer', 'list', 'run', 'show']

function envValue(env, names) {
  if (!env) return ''
  for (const name of names) {
    const value = env[name]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function envHome(env) {
  const fromEnv = process.platform === 'win32'
    ? envValue(env, ['USERPROFILE', 'HOME'])
    : envValue(env, ['HOME', 'USERPROFILE'])
  return fromEnv ? expandHome(fromEnv) : homedir()
}

function raeExecutableNames() {
  return process.platform === 'win32' ? ['reverse-api-engineer.exe'] : ['reverse-api-engineer']
}

function pathDirs(env) {
  const raw = envValue(env, ['PATH', 'Path', 'path'])
  if (!raw) return []
  return raw.split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
}

/**
 * Directories that commonly hold a reverse-api-engineer executable.
 * PATH comes first (honours the user's shell order), then the standard tool
 * manager locations for uv tool, pipx and a dedicated RAE venv. No machine-specific paths.
 * @returns {{dir:string, source:'path'|'auto'}[]}
 */
export function raeBinSearchDirs(env = process.env) {
  const home = envHome(env)
  const appData = envValue(env, ['APPDATA']) || path.join(home, 'AppData', 'Roaming')
  const localAppData = envValue(env, ['LOCALAPPDATA']) || path.join(home, 'AppData', 'Local')
  const dirs = []
  for (const dir of pathDirs(env)) dirs.push({ dir, source: 'path' })

  const add = (dir, source) => { if (dir) dirs.push({ dir: expandHome(dir), source: source || 'auto' }) }

  const uvBin = envValue(env, ['UV_TOOL_BIN_DIR'])
  if (uvBin) add(uvBin, 'auto')
  const pipxBin = envValue(env, ['PIPX_BIN_DIR'])
  if (pipxBin) add(pipxBin, 'auto')
  const raeVenv = envValue(env, ['RAE_VENV'])
  if (raeVenv) {
    add(path.join(expandHome(raeVenv), 'bin'), 'auto')
    add(path.join(expandHome(raeVenv), 'Scripts'), 'auto')
  }
  const uvTool = envValue(env, ['UV_TOOL_DIR'])
  if (uvTool) {
    add(path.join(expandHome(uvTool), 'reverse-api-engineer', 'bin'), 'auto')
    add(path.join(expandHome(uvTool), 'reverse-api-engineer', 'Scripts'), 'auto')
  }
  add(path.join(home, '.local', 'bin'), 'auto')
  add(path.join(home, '.local', 'share', 'uv', 'tools', 'reverse-api-engineer', 'bin'), 'auto')
  add(path.join(appData, 'uv', 'tools', 'reverse-api-engineer', 'Scripts'), 'auto')
  add(path.join(localAppData, 'uv', 'tools', 'reverse-api-engineer', 'Scripts'), 'auto')
  add(path.join(home, '.local', 'pipx', 'venvs', 'reverse-api-engineer', 'bin'), 'auto')
  add(path.join(home, '.local', 'pipx', 'venvs', 'reverse-api-engineer', 'Scripts'), 'auto')
  add(path.join(home, 'pipx', 'venvs', 'reverse-api-engineer', 'bin'), 'auto')
  add(path.join(home, '.local', 'share', 'pipx', 'venvs', 'reverse-api-engineer', 'bin'), 'auto')
  add(path.join(home, '.reverse-api', 'venv', 'bin'), 'auto')
  add(path.join(home, '.reverse-api', 'venv', 'Scripts'), 'auto')

  const seen = new Set()
  const out = []
  for (const entry of dirs) {
    const resolved = path.resolve(entry.dir)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ dir: resolved, source: entry.source })
  }
  return out
}

/**
 * Resolve the executable and report where it came from.
 * Order: explicit raeBin config -> RAE_BIN env -> PATH -> common tool dirs -> bare name.
 * The shipped default raeBin value "reverse-api-engineer" is a placeholder, so it
 * never shadows RAE_BIN or auto-discovery.
 * @returns {{bin:string, source:'config'|'env'|'path'|'auto'|'fallback', tried:string[]}}
 */
export function resolveRaeBinDetailed(config = {}, env = process.env, options = {}) {
  const isExecutable = typeof options.isExecutable === 'function' ? options.isExecutable : (p) => existsSync(p)
  const fromConfig = typeof config.raeBin === 'string' ? config.raeBin.trim() : ''
  if (fromConfig && fromConfig !== DEFAULT_RAE_BIN) {
    return { bin: expandHome(fromConfig), source: 'config', tried: [] }
  }
  const fromEnv = typeof env.RAE_BIN === 'string' ? env.RAE_BIN.trim() : ''
  if (fromEnv) return { bin: expandHome(fromEnv), source: 'env', tried: [] }

  const tried = []
  const names = raeExecutableNames()
  for (const entry of raeBinSearchDirs(env)) {
    tried.push(entry.dir)
    for (const name of names) {
      const candidate = path.join(entry.dir, name)
      if (isExecutable(candidate)) {
        return { bin: candidate, source: entry.source === 'path' ? 'path' : 'auto', tried }
      }
    }
  }
  return { bin: DEFAULT_RAE_BIN, source: 'fallback', tried }
}

/** Resolve the executable: explicit raeBin, else RAE_BIN env, else auto-discovery. */
export function resolveRaeBin(config = {}, env = process.env, options = {}) {
  return resolveRaeBinDetailed(config, env, options).bin
}

function installHint(bin, env) {
  return (
    'reverse-api-engineer binary not found or not runnable (' + bin + '). ' +
    'Install it with "uv tool install reverse-api-engineer" (or from source: ' +
    '"uv pip install --python <venv-python> reverse-api-engineer"), make sure it is on PATH, ' +
    'or set raeBin in the plugin config / RAE_BIN in the environment. ' +
    (env && env.RAE_HOME ? 'RAE_HOME=' + env.RAE_HOME + '.' : '')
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
    return { value: undefined, error: 'stdout is not valid JSON: ' + error.message }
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
 * Split a --json-stream stdout into lifecycle events and the final result.
 * Accepts the terminal {"event":"result",...} line, or a single plain JSON object
 * (RAE prints that for --dry-run even when --json-stream is passed).
 */
export function parseStream(stdout) {
  const { events, errors } = parseNdjson(stdout)
  let final = null
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event && typeof event === 'object' && !Array.isArray(event) && event.event === 'result') {
      final = event
      break
    }
  }
  if (!final && events.length === 1) {
    const only = events[0]
    if (only && typeof only === 'object' && !Array.isArray(only) && typeof only.event !== 'string') {
      final = only
    }
  }
  const progress = events.filter((event) => event !== final && event && typeof event === 'object' && !Array.isArray(event))
  return { events, errors, final, progress }
}

function clipEvent(event, maxChars) {
  const out = {}
  for (const key of Object.keys(event)) {
    const value = event[key]
    if (typeof value === 'string') {
      out[key] = value.length > maxChars ? tail(value, maxChars) : value
    } else if (value && typeof value === 'object') {
      let serialized = ''
      try { serialized = JSON.stringify(value) } catch { serialized = String(value) }
      out[key] = serialized.length > maxChars ? tail(serialized, maxChars) : value
    } else {
      out[key] = value
    }
  }
  return out
}

/** Compact, size-bounded summary of lifecycle events (for progress after success or timeout). */
export function summarizeProgress(events, options = {}) {
  const { maxEvents = 8, maxEventChars = 400 } = options
  const list = Array.isArray(events)
    ? events.filter((event) => event && typeof event === 'object' && !Array.isArray(event))
    : []
  if (!list.length) return null
  const counts = {}
  for (const event of list) {
    const key = typeof event.event === 'string' ? event.event : 'unknown'
    counts[key] = (counts[key] || 0) + 1
  }
  return {
    event_count: list.length,
    counts,
    recent_events: list.slice(-maxEvents).map((event) => clipEvent(event, maxEventChars)),
  }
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

/**
 * Build the tool value from a RAE --json-stream invocation: the final result
 * object plus a compact progress summary. If the stream ended without a final
 * result (crash, truncation, upstream change) return a structured error instead.
 */
export function finalizeStream(command, result, maxOutputChars) {
  const { final, progress, errors } = parseStream(result.stdout)
  const progressSummary = summarizeProgress(progress)
  const stderrTail = result.stderr.trim()

  if (final) {
    const payload = { ...final }
    delete payload.event
    const out = { ...payload, command, exit_code: result.exitCode }
    if (progressSummary) out.progress = progressSummary
    if (errors.length) out.stream_parse_errors = errors.slice(0, 5)
    if (result.truncated) out.stdout_truncated = true
    if (stderrTail) out.stderr_tail = tail(stderrTail, Math.min(4000, maxOutputChars))
    return out
  }

  const out = {
    status: 'error',
    command,
    exit_code: result.exitCode,
    error_kind: 'stream_incomplete',
    error: errors.length
      ? 'could not parse ' + errors.length + ' NDJSON line(s) and no final result event was found'
      : 'no final result event in stream output',
    stdout_tail: tail(result.stdout, Math.min(8000, maxOutputChars)),
  }
  if (progressSummary) out.progress = progressSummary
  if (errors.length) out.stream_parse_errors = errors.slice(0, 5)
  if (result.truncated) out.stdout_truncated = true
  if (stderrTail) out.stderr_tail = tail(stderrTail, Math.min(4000, maxOutputChars))
  return out
}

/**
 * Structured error value for a failed spawn/timeout/abort, preserving any
 * partial stdout as a progress summary (important for long agent runs).
 */
export function errorPayload(command, error, options = {}) {
  const { maxOutputChars = 20_000 } = options
  let kind = 'spawn_failed'
  if (error && error.code === 'ETIMEDOUT') kind = 'timeout'
  else if (error && (error.code === 'ABORTED' || error.name === 'AbortError')) kind = 'aborted'
  else if (error && error.code === 'ENOENT') kind = 'binary_not_found'
  else if (error && (error.code === 'EACCES' || error.code === 'EPERM')) kind = 'permission_denied'

  const out = {
    status: 'error',
    command,
    error_kind: kind,
    error: error && error.message ? String(error.message) : String(error),
  }
  if (error && error.code) out.error_code = String(error.code)

  const stdout = error && typeof error.partialStdout === 'string' ? error.partialStdout : ''
  const stderr = error && typeof error.partialStderr === 'string' ? error.partialStderr : ''
  if (stdout.trim()) {
    const { final, progress } = parseStream(stdout)
    const summary = summarizeProgress(progress)
    if (summary) out.progress = summary
    if (final) {
      const partial = { ...final }
      delete partial.event
      out.partial_result = partial
    } else if (!summary) {
      out.stdout_tail = tail(stdout, Math.min(4000, maxOutputChars))
    }
  }
  if (stderr.trim()) out.stderr_tail = tail(stderr.trim(), Math.min(4000, maxOutputChars))
  return out
}

/** Clip a long script stdout/stderr for model-facing output. */
export function clipScriptOutput(value, maxChars) {
  if (!value || typeof value !== 'object') return value
  const out = { ...value }
  for (const key of ['stdout', 'stderr']) {
    if (typeof out[key] === 'string' && out[key].length > maxChars) {
      const original = out[key].length
      out[key] = tail(out[key], maxChars)
      out[key + '_chars'] = original
      out[key + '_truncated'] = true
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
    text = '[unserializable result: ' + error.message + ']'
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
