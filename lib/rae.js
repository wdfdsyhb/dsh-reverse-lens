// reverse-api-engineer (RAE) CLI adapter for the DSH plugin.
// Zero runtime dependencies: only Node built-ins.
import { spawn } from 'node:child_process'
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { createTerminator } from './terminator.js'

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

function makeAbortError(signal, fallbackMessage) {
  const reason = signal && signal.reason
  const message = reason instanceof Error && reason.message
    ? reason.message
    : (typeof reason === 'string' && reason ? reason : (fallbackMessage || 'ABORTED'))
  const error = new Error(message)
  error.name = 'AbortError'
  error.code = 'ABORTED'
  if (reason && typeof reason === 'object' && reason.code) error.reason_code = reason.code
  return error
}

/**
 * Copy the parent environment for a child process, dropping DSH-internal
 * variables (DSH_*). Model credentials such as ANTHROPIC_API_KEY are kept.
 */
export function scrubChildEnv(source = process.env) {
  const out = {}
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined) continue
    if (/^DSH_/i.test(key)) continue
    out[key] = value
  }
  return out
}

function windowsTaskkillPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  return path.join(root, 'System32', 'taskkill.exe')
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
 *
 * Timeout / abort do NOT settle the promise immediately. The child first gets a
 * graceful signal (SIGINT to its process group on POSIX, taskkill /T on Windows)
 * and graceMs to flush trailing output (for RAE that is the final result and
 * the batch summary). If it is still alive after the grace period the whole
 * tree is force-killed (process group SIGKILL, or taskkill.exe /T /F by absolute
 * path on Windows, started in parallel with the descendant snapshot); only
 * after the child closes and the sweep finishes (or forceWaitMs elapses) is the promise
 * rejected with error.code = ETIMEDOUT / ABORTED and the full partial output.
 *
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
    graceMs = 3_000,
    forceWaitMs = 12_000,
    track,
  } = opts

  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(makeAbortError(signal))
      return
    }

    const posix = process.platform !== 'win32'
    // Scrub AFTER merging: runRae passes process.env by default, so spreading it
    // after scrubChildEnv would re-introduce DSH_* variables.
    const spawnEnv = scrubChildEnv(env ? { ...process.env, ...env } : process.env)
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env: spawnEnv,
        shell: false,
        windowsHide: true,
        detached: posix,
        stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(error)
      return
    }

    const stdoutBuffer = createOutputBuffer(maxOutputChars)
    const stderrBuffer = createOutputBuffer(maxOutputChars)
    const terminal = createTerminator({ child, posix, graceMs, forceWaitMs })
    let settled = false
    let pendingError = null
    let terminating = false
    let spawned = false
    let untrack = null
    let timer = null

    const finalize = (error, exitCode) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      terminal.dispose()
      if (signal) signal.removeEventListener('abort', onAbort)
      if (typeof untrack === 'function') { try { untrack() } catch { /* ignore */ } }
      try { child.stdout?.removeAllListeners('data') } catch { /* ignore */ }
      try { child.stderr?.removeAllListeners('data') } catch { /* ignore */ }
      const stdout = stdoutBuffer.text()
      const stderr = stderrBuffer.text()
      try { child.stdout?.destroy() } catch { /* ignore */ }
      try { child.stderr?.destroy() } catch { /* ignore */ }
      try { child.stdin?.destroy() } catch { /* ignore */ }
      if (error) {
        error.partialStdout = stdout
        error.partialStderr = stderr
        const info = terminal.diagnostics()
        if (Object.keys(info).length) error.termination = info
        reject(error)
        return
      }
      resolve({ exitCode, stdout, stderr, truncated: stdoutBuffer.truncated, stderrTruncated: stderrBuffer.truncated })
    }

    const requestTermination = (error) => {
      if (settled || terminating) return
      terminating = true
      pendingError = error
      if (timer) { clearTimeout(timer); timer = null }
      if (signal) signal.removeEventListener('abort', onAbort)
      terminal.start()
    }

    // Immediate, grace-less kill used when the plugin is disposed / reloaded.
    const killNow = () => {
      if (settled) return
      if (!terminating) {
        terminating = true
        pendingError = makeAbortError(null, 'plugin disposed while command was running')
        if (timer) { clearTimeout(timer); timer = null }
        if (signal) signal.removeEventListener('abort', onAbort)
      }
      terminal.force()
    }

    if (typeof track === 'function') untrack = track(killNow)

    timer = setTimeout(() => {
      const error = new Error('command timed out after ' + timeoutMs + ' ms')
      error.code = 'ETIMEDOUT'
      error.timeoutMs = timeoutMs
      requestTermination(error)
    }, timeoutMs)

    const onAbort = () => { requestTermination(makeAbortError(signal)) }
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

    child.on('spawn', () => { spawned = true })
    child.on('error', (error) => {
      terminal.note('child_error', error.message)
      // After a successful spawn an 'error' event does not mean the process is gone;
      // wait for 'close' or the force-kill fallback so trailing output and descendants are handled.
      if (!spawned) {
        if (!pendingError) pendingError = error
        finalize(pendingError)
      }
    })
    child.on('close', (code, sig) => {
      terminal.note('exit_code', code)
      if (sig) terminal.note('signal', sig)
      if (!pendingError) {
        finalize(null, code ?? -1)
        return
      }
      // Root may have exited during grace while detached descendants survive.
      // Wait for the force sweep (bounded by forceWaitMs) before reporting diagnostics.
      Promise.resolve(terminal.force()).then(
        () => finalize(pendingError, code ?? -1),
        (error) => {
          terminal.note('force_internal_error', error?.message ?? String(error))
          finalize(pendingError, code ?? -1)
        },
      )
    })
    // Emitted by the terminator when the child never closed within forceWaitMs after a force kill.
    child.on('__rl_force_timeout__', () => {
      finalize(pendingError || new Error('child process did not close after it was force-killed'), -1)
    })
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

// Decode the escape sequences JSON permits inside a string key; identity for anything else.
function decodeJsonStringEscape(next) {
  if (next === undefined) return ''
  switch (next) {
    case '"': return '"'
    case '\\': return '\\'
    case '/': return '/'
    case 'b': return '\b'
    case 'f': return '\f'
    case 'n': return '\n'
    case 'r': return '\r'
    case 't': return '\t'
    default: return next
  }
}

/**
 * Scan JSON text and return key names that appear more than once in ANY JSON
 * object, at any depth. JSON.parse silently keeps the last duplicate; upstream
 * RAE (Python object_pairs_hook) refuses duplicate keys in every nested object.
 * This is a small iterative tokenizer with an explicit container stack (no
 * recursion, so deeply nested documents cannot overflow the call stack) and
 * assumes the text is valid JSON. The exported name is kept for compatibility.
 */
export function findDuplicateTopLevelKeys(raw) {
  if (typeof raw !== 'string') return []
  const text = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw
  const n = text.length
  let i = 0
  const dups = []
  const dupSet = new Set()
  const isWs = (ch) => ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\uFEFF'
  const skipWs = () => { while (i < n && isWs(text[i])) i += 1 }
  const readString = () => {
    // text[i] is the opening quote
    i += 1
    let out = ''
    while (i < n) {
      const ch = text[i]
      if (ch === '\\') {
        const next = text[i + 1]
        if (next === 'u') {
          const code = Number.parseInt(text.slice(i + 2, i + 6), 16)
          if (Number.isFinite(code)) out += String.fromCharCode(code)
          i += 6
        } else {
          out += decodeJsonStringEscape(next)
          i += 2
        }
        continue
      }
      if (ch === '"') { i += 1; return out }
      out += ch
      i += 1
    }
    return out
  }
  // Frames: { type: 'object', seen: Set, state: 'keyOrEnd'|'colon'|'value'|'commaOrEnd' }
  //      or { type: 'array', state: 'valueOrEnd'|'value'|'commaOrEnd' }.
  const stack = []
  let rootDone = false
  const afterValue = () => {
    if (stack.length === 0) { rootDone = true; return }
    stack[stack.length - 1].state = 'commaOrEnd'
  }
  const parseValue = () => {
    skipWs()
    if (i >= n) { rootDone = true; return }
    const ch = text[i]
    if (ch === '"') { readString(); afterValue(); return }
    if (ch === '{') {
      i += 1
      stack.push({ type: 'object', seen: new Set(), state: 'keyOrEnd' })
      skipWs()
      if (text[i] === '}') { i += 1; stack.pop(); afterValue() }
      return
    }
    if (ch === '[') {
      i += 1
      stack.push({ type: 'array', state: 'valueOrEnd' })
      skipWs()
      if (text[i] === ']') { i += 1; stack.pop(); afterValue() }
      return
    }
    // number / true / false / null
    const start = i
    while (i < n) {
      const c = text[i]
      if (c === ',' || c === '}' || c === ']' || isWs(c)) break
      i += 1
    }
    if (i === start) i += 1
    afterValue()
  }
  while (i < n && !rootDone) {
    skipWs()
    if (i >= n) break
    if (stack.length === 0) { parseValue(); continue }
    const frame = stack[stack.length - 1]
    const ch = text[i]
    if (frame.type === 'object') {
      if (frame.state === 'keyOrEnd') {
        if (ch === '}') { i += 1; stack.pop(); afterValue(); continue }
        if (ch !== '"') break
        const key = readString()
        if (frame.seen.has(key)) {
          if (!dupSet.has(key)) { dupSet.add(key); dups.push(key) }
        } else {
          frame.seen.add(key)
        }
        frame.state = 'colon'
        continue
      }
      if (frame.state === 'colon') {
        if (ch !== ':') break
        i += 1
        frame.state = 'value'
        continue
      }
      if (frame.state === 'value') { parseValue(); continue }
      if (ch === ',') { i += 1; frame.state = 'keyOrEnd'; continue }
      if (ch === '}') { i += 1; stack.pop(); afterValue(); continue }
      break
    }
    if (frame.state === 'valueOrEnd') {
      if (ch === ']') { i += 1; stack.pop(); afterValue(); continue }
      frame.state = 'value'
      continue
    }
    if (frame.state === 'value') { parseValue(); continue }
    if (ch === ',') { i += 1; frame.state = 'value'; continue }
    if (ch === ']') { i += 1; stack.pop(); afterValue(); continue }
    break
  }
  return dups
}

/**
 * Read the RAE config. Decodes raw bytes as strict UTF-8 (invalid or overlong
 * sequences are refused instead of silently replaced), strips a UTF-8 BOM,
 * refuses duplicate keys in ANY JSON object (which JSON.parse would silently
 * collapse) and reports unreadable files as current.error so callers can fail
 * closed before writing. options.configPath lets updateRaeConfig re-read the
 * already-resolved target inside the lock.
 */
export function readRaeConfig(env = process.env, options = {}) {
  const { home, configPath } = raePaths(env)
  const readPath = options && typeof options.configPath === 'string' && options.configPath
    ? options.configPath
    : configPath
  if (!existsSync(readPath)) {
    return { home, configPath: readPath, exists: false, config: {}, error: null }
  }
  try {
    // Upstream reads config.json with utf-8-sig and rejects malformed bytes;
    // decode strictly from raw bytes so 0xFF / overlong C0 AF fail closed.
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(readPath))
    const text = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw
    if (!text.trim()) return { home, configPath: readPath, exists: true, config: {}, error: null }
    const duplicates = findDuplicateTopLevelKeys(text)
    if (duplicates.length) {
      return {
        home,
        configPath: readPath,
        exists: true,
        config: {},
        duplicate_keys: duplicates,
        error: 'config.json sets JSON object key(s) twice: ' + duplicates.join(', ') + '; refusing to trust or overwrite it',
      }
    }
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { home, configPath: readPath, exists: true, config: {}, error: 'config.json is not a JSON object' }
    }
    return { home, configPath: readPath, exists: true, config: parsed, error: null }
  } catch (error) {
    return { home, configPath: readPath, exists: true, config: {}, error: 'cannot parse config.json: ' + error.message }
  }
}

let configWriteChain = Promise.resolve()

function withConfigWriteLock(fn) {
  const run = configWriteChain.then(fn, fn)
  configWriteChain = run.then(() => undefined, () => undefined)
  return run
}

async function acquireConfigFileLock(lockPath, options = {}) {
  const timeoutMs = options.timeoutMs ?? 5000
  const staleMs = options.staleMs ?? 10_000
  const start = Date.now()
  let delay = 10
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
      } finally {
        closeSync(fd)
      }
      return () => { try { unlinkSync(lockPath) } catch { /* already released */ } }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      try {
        const st = statSync(lockPath)
        if (Date.now() - st.mtimeMs > staleMs) {
          try { unlinkSync(lockPath) } catch { /* raced */ }
          continue
        }
      } catch { /* lock vanished, retry immediately */ continue }
      if (Date.now() - start > timeoutMs) {
        const timeoutError = new Error('timed out waiting for the config.json write lock (' + lockPath + ')')
        timeoutError.code = 'CONFIG_LOCK_TIMEOUT'
        throw timeoutError
      }
      await new Promise((resolve) => setTimeout(resolve, delay))
      delay = Math.min(delay * 2, 100)
    }
  }
}

/**
 * Merge patch keys into the RAE config safely.
 * Inside an in-process queue AND a cross-process lock file it re-reads the
 * file from disk, merges ONLY the patch keys, writes a temp file in the same
 * directory (preserving the existing file mode), fsyncs it and renames it over
 * the real target (symlinks are followed, never replaced). Temp files are
 * removed in finally on any failure.
 */
export function updateRaeConfig(patch, env = process.env) {
  return withConfigWriteLock(async () => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('config patch must be a plain object')
    }
    const { home, configPath } = raePaths(env)
    mkdirSync(home, { recursive: true })

    let target = configPath
    let symlink = false
    try {
      const st = lstatSync(configPath)
      if (st.isSymbolicLink()) {
        symlink = true
        try {
          target = realpathSync(configPath)
        } catch (error) {
          const linkError = new Error('config.json is a symlink whose target cannot be resolved: ' + error.message)
          linkError.code = 'CONFIG_UNREADABLE'
          throw linkError
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }

    mkdirSync(path.dirname(target), { recursive: true })
    const lockPath = target + '.lock'
    const release = await acquireConfigFileLock(lockPath)
    let tmp = null
    try {
      // Re-read INSIDE the lock: never write back a stale pre-execution snapshot.
      const current = readRaeConfig(env, { configPath: target })
      if (current.error) {
        const unreadable = new Error('existing config is unreadable, refusing to overwrite: ' + current.error)
        unreadable.code = 'CONFIG_UNREADABLE'
        throw unreadable
      }
      const merged = { ...current.config, ...patch }
      let mode = null
      let hadBom = false
      try {
        mode = statSync(target).mode & 0o777
        // Upstream reads config.json with utf-8-sig; keep an existing BOM so the
        // rewritten file stays byte-compatible with what the user had.
        const existing = readFileSync(target)
        hadBom = existing.length >= 3 && existing[0] === 0xEF && existing[1] === 0xBB && existing[2] === 0xBF
      } catch (error) { if (error.code !== 'ENOENT') throw error }
      tmp = path.join(path.dirname(target), '.' + path.basename(configPath) + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp')
      const data = (hadBom ? '\uFEFF' : '') + JSON.stringify(merged, null, 2) + '\n'
      const fd = openSync(tmp, 'wx', mode === null ? 0o666 : mode)
      try {
        writeSync(fd, data, null, 'utf8')
        try { fsyncSync(fd) } catch { /* best effort */ }
      } finally {
        closeSync(fd)
      }
      if (mode !== null) { try { chmodSync(tmp, mode) } catch { /* best effort */ } }
      renameSync(tmp, target)
      tmp = null
      return { home, configPath, targetPath: target, symlink, config: merged, written: Object.keys(patch) }
    } finally {
      if (tmp) { try { unlinkSync(tmp) } catch { /* ignore */ } }
      release()
    }
  })
}

/** Alias kept for callers that used the old name: writeRaeConfig(patch) merges patch keys. */
export function writeRaeConfig(patch, env = process.env) {
  return updateRaeConfig(patch, env)
}

// Isolation policy keys are owned by the RAE config file / CLI flags, never by lens_config.
// Upstream: config.py _POLICY_KEYS = {"isolated", "allowed_origins", "isolated_model", "sandbox"}.
export const POLICY_CONFIG_KEYS = Object.freeze(['isolated', 'allowed_origins', 'isolated_model', 'sandbox'])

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
  'generate_mcp',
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

/** True when p is a regular file that the current process may execute. */
export function isExecutableFile(p) {
  try {
    const st = statSync(p)
    if (!st.isFile()) return false
    if (process.platform !== 'win32') accessSync(p, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

const resolutionCache = new Map()
const RESOLUTION_CACHE_LIMIT = 32

export function clearRaeBinCache() {
  resolutionCache.clear()
}

function envFingerprint(config, env) {
  const keys = ['RAE_BIN', 'RAE_VENV', 'UV_TOOL_DIR', 'UV_TOOL_BIN_DIR', 'PIPX_BIN_DIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATH', 'Path', 'path']
  const parts = [typeof config.raeBin === 'string' ? config.raeBin.trim() : '']
  for (const key of keys) parts.push(env && typeof env[key] === 'string' ? env[key] : '')
  return parts.join('\u0000')
}

/**
 * Resolve the executable and report where it came from.
 * Order: explicit raeBin config -> RAE_BIN env -> PATH -> common tool dirs -> bare name.
 * The shipped default raeBin value "reverse-api-engineer" is a placeholder, so it
 * never shadows RAE_BIN or auto-discovery. Directory scans are cached until
 * clearRaeBinCache() (runRae invalidates on ENOENT and re-probes once).
 * @returns {{bin:string, source:'config'|'env'|'path'|'auto'|'fallback', tried:string[]}}
 */
export function resolveRaeBinDetailed(config = {}, env = process.env, options = {}) {
  const fromConfig = typeof config.raeBin === 'string' ? config.raeBin.trim() : ''
  if (fromConfig && fromConfig !== DEFAULT_RAE_BIN) {
    return { bin: expandHome(fromConfig), source: 'config', tried: [] }
  }
  const fromEnv = typeof env?.RAE_BIN === 'string' ? env.RAE_BIN.trim() : ''
  if (fromEnv) return { bin: expandHome(fromEnv), source: 'env', tried: [] }

  const customCheck = typeof options.isExecutable === 'function'
  const isExecutable = customCheck ? options.isExecutable : isExecutableFile
  const cacheKey = customCheck ? null : envFingerprint(config, env)
  if (cacheKey && resolutionCache.has(cacheKey)) {
    const hit = resolutionCache.get(cacheKey)
    return { ...hit, tried: hit.tried.slice() }
  }

  const tried = []
  const names = raeExecutableNames()
  let found = null
  for (const entry of raeBinSearchDirs(env)) {
    tried.push(entry.dir)
    if (found) continue
    for (const name of names) {
      const candidate = path.join(entry.dir, name)
      if (isExecutable(candidate)) {
        found = { bin: candidate, source: entry.source === 'path' ? 'path' : 'auto', tried: [] }
        break
      }
    }
  }
  const result = found ? { ...found, tried } : { bin: DEFAULT_RAE_BIN, source: 'fallback', tried }
  if (cacheKey) {
    if (resolutionCache.size >= RESOLUTION_CACHE_LIMIT) {
      const oldest = resolutionCache.keys().next().value
      resolutionCache.delete(oldest)
    }
    resolutionCache.set(cacheKey, { ...result, tried: tried.slice() })
  }
  return result
}

/** Resolve the executable: explicit raeBin, else RAE_BIN env, else auto-discovery. */
export function resolveRaeBin(config = {}, env = process.env, options = {}) {
  return resolveRaeBinDetailed(config, env, options).bin
}

function installHint(bin, env) {
  return (
    'reverse-api-engineer binary not found or not runnable (' + bin + '). ' +
    'Install the pinned compatible revision (without --no-deps) with ' +
    '"uv tool install git+https://github.com/kalil0321/reverse-api-engineer.git@8bbf63a4d7fa24bae0ed2ef6c4643ab63e93b98d" ' +
    'or the equivalent "pip install git+https://github.com/kalil0321/reverse-api-engineer.git@8bbf63a4d7fa24bae0ed2ef6c4643ab63e93b98d". ' +
    'PyPI reverse-api-engineer 0.19.0 lacks batch and check. ' +
    'Make sure it is on PATH, or set raeBin in the plugin config / RAE_BIN in the environment. ' +
    (env && env.RAE_HOME ? 'RAE_HOME=' + env.RAE_HOME + '.' : '')
  )
}
function wrapperHint(bin) {
  const error = new Error(
    'raeBin points at a ' + path.extname(bin) + ' wrapper script (' + bin + '), which cannot be spawned without a shell. ' +
    'Point raeBin at reverse-api-engineer.exe, or set raeBin to python.exe and raeArgs to ["-m", "reverse_api.cli"].',
  )
  error.code = 'RAE_WRAPPER_UNSUPPORTED'
  return error
}

function isWrapperScript(bin) {
  return typeof bin === 'string' && /\.(cmd|bat)$/i.test(bin)
}

/**
 * Run the RAE CLI with the given argv (without the binary).
 * config.raeArgs (e.g. ["-m", "reverse_api.cli"] for a python.exe raeBin) is prepended.
 * @returns {Promise<{exitCode:number, stdout:string, stderr:string, truncated:boolean}>}
 */
export async function runRae(argv, options = {}) {
  const { config = {}, signal, timeoutMs, stdin, env = process.env, cwd, graceMs, forceWaitMs, track } = options
  const prefix = Array.isArray(config.raeArgs) ? config.raeArgs.filter((a) => typeof a === 'string') : []
  const fullArgv = [...prefix, ...argv]
  let detail = resolveRaeBinDetailed(config, env)
  const attempt = (bin) => runProcess(bin, fullArgv, { signal, timeoutMs, stdin, env, cwd, graceMs, forceWaitMs, track })

  try {
    return await attempt(detail.bin)
  } catch (firstError) {
    if (isWrapperScript(detail.bin)) throw wrapperHint(detail.bin)

    if (firstError && (firstError.code === 'ENOENT' || firstError.code === 'EACCES')
      && detail.source !== 'config' && detail.source !== 'env') {
      clearRaeBinCache()
      const again = resolveRaeBinDetailed(config, env)
      if (again.bin !== detail.bin) {
        detail = again
        try {
          return await attempt(detail.bin)
        } catch (retryError) {
          if (retryError && (retryError.code === 'ENOENT' || retryError.code === 'EACCES')) {
            const err = new Error(installHint(detail.bin, env))
            err.code = retryError.code
            throw err
          }
          throw retryError
        }
      }
    }

    if (firstError && (firstError.code === 'ENOENT' || firstError.code === 'EACCES')) {
      const err = new Error(installHint(detail.bin, env))
      err.code = firstError.code
      throw err
    }
    throw firstError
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
 * Extract the human-readable error from a CLI stderr. Click prints
 * "Error: ..." lines; RAE prints lowercase "error: ...".
 */
export function extractCliError(stderr) {
  const lines = String(stderr ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = lines[i].match(/^(?:error|Error|ERROR):\s*(.+)$/)
    if (match) return match[1].slice(0, 600)
  }
  const last = lines[lines.length - 1]
  return last ? last.slice(0, 600) : ''
}

/**
 * Build a canonical tool value from a RAE single-JSON invocation.
 * On a successful parse the payload is spread; meta fields are added.
 * Exit code 2 with unparseable stdout is CLI misuse (Click rejected an option);
 * the stderr message is surfaced as error instead of a bare parse failure.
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
  const out = {
    status: 'error',
    ...meta,
    parse_error: error ?? 'stdout was not a JSON object',
    stdout_tail: tail(result.stdout, Math.min(8000, maxOutputChars)),
    ...(stderrTail ? { stderr_tail: meta.stderr_tail } : {}),
  }
  if (result.exitCode === 2 && command !== 'run') {
    out.error_kind = 'misuse'
    out.error = extractCliError(result.stderr) || 'reverse-api-engineer rejected the arguments (exit code 2)'
  }
  return out
}

/**
 * Build the tool value from a RAE --json-stream invocation: the final result
 * object plus a compact progress summary. If the stream ended without a final
 * result (crash, truncation, upstream change) return a structured error instead;
 * exit code 2 (Click option validation) maps to error_kind "misuse".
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

  const misuse = result.exitCode === 2 && command !== 'run'
  const out = {
    status: 'error',
    command,
    exit_code: result.exitCode,
    error_kind: misuse ? 'misuse' : 'stream_incomplete',
    error: misuse
      ? (extractCliError(result.stderr) || 'reverse-api-engineer rejected the arguments (exit code 2)')
      : (errors.length
        ? 'could not parse ' + errors.length + ' NDJSON line(s) and no final result event was found'
        : 'no final result event in stream output'),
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
  else if (error && error.code === 'RAE_WRAPPER_UNSUPPORTED') kind = 'misuse'

  const out = {
    status: 'error',
    command,
    error_kind: kind,
    error: error && error.message ? String(error.message) : String(error),
  }
  if (error && error.code) out.error_code = String(error.code)
  if (error && error.timeoutMs !== undefined) out.timeout_ms = error.timeoutMs
  if (error && error.termination) out.termination = error.termination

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

/**
 * Final size guard for any tool value: when its compact JSON serialization
 * exceeds maxChars, return a small envelope carrying status metadata and the
 * tail of the serialized payload, flagged with result_truncated.
 */
export function capSerializedResult(command, value, maxChars) {
  if (!value || typeof value !== 'object') return value
  const limit = Number(maxChars)
  if (!Number.isFinite(limit) || limit <= 0) return value
  let serialized
  try { serialized = JSON.stringify(value) } catch { return value }
  if (serialized.length <= limit) return value
  const make = (keep, errorText) => {
    const out = {
      status: value.status ?? 'ok',
      command: value.command ?? command,
      result_truncated: true,
      original_chars: serialized.length,
      max_result_chars: limit,
      result_tail: keep > 0 ? tail(serialized, keep) : '',
    }
    if (value.exit_code !== undefined) out.exit_code = value.exit_code
    if (value.error_kind) out.error_kind = value.error_kind
    if (errorText !== undefined) out.error = errorText
    return out
  }
  const fits = (candidate) => {
    try { return JSON.stringify(candidate).length <= limit } catch { return false }
  }
  // The final envelope must fit too: share the byte budget between error and tail,
  // measuring JSON-escaped lengths rather than raw character counts.
  let errorText = value.error ? String(value.error).slice(0, 300) : undefined
  if (errorText !== undefined && !fits(make(0, errorText))) {
    let lo = 0
    let hi = errorText.length
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (fits(make(0, errorText.slice(0, mid)))) lo = mid
      else hi = mid - 1
    }
    errorText = lo >= 20 ? errorText.slice(0, lo) : undefined
  }
  if (!fits(make(0, errorText))) {
    const metadataOnly = {
      status: value.status ?? 'ok',
      command: value.command ?? command,
      result_truncated: true,
      original_chars: serialized.length,
      max_result_chars: limit,
      result_tail: '',
    }
    if (fits(metadataOnly)) return metadataOnly
    const minimal = { result_truncated: true, original_chars: serialized.length }
    return fits(minimal) ? minimal : { result_truncated: true }
  }
  let lo = 0
  let hi = Math.min(serialized.length - 1, limit)
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (fits(make(mid, errorText))) lo = mid
    else hi = mid - 1
  }
  return make(lo, errorText)
}

/** Compact JSON text for output.render (matches maxResultChars compact serialization). */
export function renderJson(_args, value) {
  let text
  try {
    text = JSON.stringify(value)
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
