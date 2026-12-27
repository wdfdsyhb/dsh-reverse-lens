// dsh-reverse-lens — DeepSeek Harness (DSH) Host plugin entry (ESM, zero runtime deps).
//
// Registers lens_* tools that wrap the reverse-api-engineer CLI (kalil0321/reverse-api-engineer).
// Tool definitions use plain ToolDefinition objects: parameters is a standard JSON Schema
// (required is an array), output requires both schema and render(args, value).
//
// Contract: business / upstream failures are RETURNED as { status: 'error', error_kind, error }
// objects (error_kind: misuse | timeout | aborted | binary_not_found | permission_denied |
// spawn_failed | stream_incomplete | config_invalid | batch_failed | batch_incomplete ...);
// only programming errors throw.

import { statSync } from 'node:fs'
import {
  ALLOWED_CONFIG_KEYS,
  EXPECTED_COMMANDS,
  EXPECTED_RAE_VERSION,
  EXPECTED_SCHEMA_VERSION,
  POLICY_CONFIG_KEYS,
  capSerializedResult,
  clipScriptOutput,
  configTypeIssues,
  errorPayload,
  extractCliError,
  finalizeSingle,
  finalizeStream,
  parseNdjson,
  parseSingleJson,
  readRaeConfig,
  renderJson,
  resolveRaeBinDetailed,
  runRae,
  tail,
  updateRaeConfig,
  validateConfigValue,
} from './lib/rae.js'

export const name = 'reverse-lens'

// Only inject the service we need: Cordis calls apply() after 'tools' is ready.
export const inject = ['tools']

// DSH's tool-call-timeout-policy aborts exec.signal at definition.timeoutMs and replaces the
// returned value with a generic TOOL_TIMEOUT. Keep an internal margin so our own structured
// timeout result (with progress / partial results) wins the race.
const OUTER_TIMEOUT_MS = 7_200_000
const MAX_INTERNAL_TIMEOUT_MS = 7_140_000 // 60s margin: worst grace 22s + force wait 15s still leaves 23s to flush
const MAX_TIMEOUT_S = MAX_INTERNAL_TIMEOUT_MS / 1000
const SHORT_TIMEOUT_MS = 60_000
const PROBE_TIMEOUT_MS = 12_000
const LIST_TIMEOUT_MS = 20_000
const SHOW_TIMEOUT_MS = 20_000
const FORCE_WAIT_MS = 12_000
// Hard caps keep worst-case status probes within 45s (20s list probe + 10s grace +
// 15s force wait = 45s). forceWaitMs must exceed the 10s Windows WMI snapshot
// timeout: cold Get-CimInstance measured ~6s on this host, past the old 5s cutoff.
// batchGraceMs allows upstream batch STOP_GRACE (15s) to flush its summary; the
// worst grace + force wait (22s + 15s = 37s) stays inside the 60s internal margin
// below the 2h outer tool timeout, leaving 23s to flush.
const MAX_GRACE_MS = 10_000
const MAX_BATCH_GRACE_MS = 22_000
const MAX_FORCE_WAIT_MS = 15_000
const DEFAULT_BATCH_GRACE_MS = 20_000
export const TIMEOUT_BUDGET = Object.freeze({
  outerMs: OUTER_TIMEOUT_MS,
  internalMaxMs: MAX_INTERNAL_TIMEOUT_MS,
  timeoutSMax: MAX_TIMEOUT_S,
  graceMaxMs: MAX_GRACE_MS,
  batchGraceDefaultMs: DEFAULT_BATCH_GRACE_MS,
  batchGraceMaxMs: MAX_BATCH_GRACE_MS,
  forceWaitDefaultMs: FORCE_WAIT_MS,
  forceWaitMaxMs: MAX_FORCE_WAIT_MS,
})
const DEFAULT_LIST_LIMIT = 20
const TOOL_COUNT = 9

const NUL_CHAR = String.fromCharCode(0)
const CONTROL_CHAR_RE = /[\s\x00-\x1f\x7f]/
const PROBE_CACHE_LIMIT = 32
const probeCache = new Map()

const OUT = { type: 'object', additionalProperties: true }
const outRender = { schema: OUT, render: renderJson }

export function normalizeConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const positive = (v, fallback) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }
  const nonNegative = (v, fallback) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : fallback
  }
  let raeArgs = []
  if (Array.isArray(raw.raeArgs)) raeArgs = raw.raeArgs.filter((item) => typeof item === 'string')
  else if (typeof raw.raeArgs === 'string' && raw.raeArgs.trim()) raeArgs = raw.raeArgs.trim().split(/\s+/)
  return {
    raeBin: typeof raw.raeBin === 'string' ? raw.raeBin.trim() : '',
    raeArgs,
    cwd: typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : '',
    defaultTimeoutMs: Math.min(Math.round(positive(raw.defaultTimeoutMs, 1_800_000)), MAX_INTERNAL_TIMEOUT_MS),
    maxOutputChars: Math.max(1000, Math.round(positive(raw.maxOutputChars, 20_000))),
    maxResultChars: Math.max(1000, Math.round(positive(raw.maxResultChars, 60_000))),
    graceMs: Math.min(Math.round(nonNegative(raw.graceMs, 3_000)), MAX_GRACE_MS),
    batchGraceMs: Math.min(Math.round(nonNegative(raw.batchGraceMs, DEFAULT_BATCH_GRACE_MS)), MAX_BATCH_GRACE_MS),
    forceWaitMs: Math.min(Math.round(positive(raw.forceWaitMs, FORCE_WAIT_MS)), MAX_FORCE_WAIT_MS),
  }
}

// ---------------------------------------------------------------------------
// Argument validation (DSH does not enforce parameters schema before execute,
// so every constraint is re-checked here and reported as error_kind "misuse").
// ---------------------------------------------------------------------------

const misuse = (command, message) => ({ status: 'error', command, error_kind: 'misuse', error: message })
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function checkFields(command, args, spec) {
  if (!isPlainObject(args)) return misuse(command, command + ': arguments must be a JSON object')
  for (const [field, rule] of Object.entries(spec)) {
    const value = args[field]
    if (value === undefined) continue
    const label = '"' + field + '"'
    if (rule.type === 'string') {
      if (typeof value !== 'string') return misuse(command, command + ': ' + label + ' must be a string')
      if (value.includes(NUL_CHAR)) return misuse(command, command + ': ' + label + ' contains a NUL character')
    } else if (rule.type === 'boolean') {
      if (typeof value !== 'boolean') return misuse(command, command + ': ' + label + ' must be a boolean')
    } else if (rule.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) return misuse(command, command + ': ' + label + ' must be a finite number')
    } else if (rule.type === 'integer') {
      if (!Number.isInteger(value)) return misuse(command, command + ': ' + label + ' must be an integer')
    } else if (rule.type === 'array') {
      if (!Array.isArray(value)) return misuse(command, command + ': ' + label + ' must be an array')
    } else if (rule.type === 'object') {
      if (!isPlainObject(value)) return misuse(command, command + ': ' + label + ' must be an object')
    }
    if (rule.enum && !rule.enum.includes(value)) {
      return misuse(command, command + ': ' + label + ' must be one of: ' + rule.enum.join(', '))
    }
  }
  return null
}

function checkPositiveCosts(command, args, fields) {
  for (const field of fields) {
    if (args[field] === undefined) continue
    const value = args[field]
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      return misuse(command, command + ': "' + field + '" must be a finite USD amount greater than 0 (upstream rejects 0 and negative values)')
    }
  }
  return null
}

function checkNonEmpty(command, args, field, extra) {
  const value = args[field]
  if (typeof value !== 'string' || !value.trim()) {
    return misuse(command, command + ': "' + field + '" is required and must be a non-empty string' + (extra ? ' (' + extra + ')' : ''))
  }
  return null
}

function resolveTimeoutMs(command, args, defaultMs) {
  if (args.timeoutS === undefined) return { ok: true, ms: Math.min(defaultMs, MAX_INTERNAL_TIMEOUT_MS) }
  const value = args.timeoutS
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, payload: misuse(command, command + ': "timeoutS" must be a finite number of seconds between 1 and ' + MAX_TIMEOUT_S) }
  }
  if (value < 1 || value > MAX_TIMEOUT_S) {
    return { ok: false, payload: misuse(command, command + ': "timeoutS" must be between 1 and ' + MAX_TIMEOUT_S + ' seconds (got ' + value + '); values are not silently clamped') }
  }
  return { ok: true, ms: Math.min(Math.round(value * 1000), MAX_INTERNAL_TIMEOUT_MS) }
}

const timeoutSProp = {
  type: 'number',
  minimum: 1,
  maximum: MAX_TIMEOUT_S,
  description: 'Optional timeout in seconds (1..' + MAX_TIMEOUT_S + '; default: plugin config defaultTimeoutMs). Out-of-range or non-finite values are rejected as error_kind "misuse". The internal deadline keeps a 60s margin under the 2h DSH tool timeout so worst-case graceful shutdown, force-kill sweep and structured results are not discarded.',
}

const cwdProp = {
  type: 'string',
  description: 'Optional working directory for this RAE process (relative paths such as outputDir / file / resume resolve against it). Defaults to plugin config cwd, else the DSH host process cwd.',
}

const strProp = (description) => ({ type: 'string', description })

const streamProp = {
  type: 'boolean',
  description: 'Capture RAE --json-stream NDJSON events and return a compact progress summary (default true). Set false for plain --json. dryRun always uses --json.',
}

const STRING_FIELDS = {
  prompt: { type: 'string' },
  url: { type: 'string' },
  model: { type: 'string' },
  outputDir: { type: 'string' },
  cwd: { type: 'string' },
  effort: { type: 'string' },
  runId: { type: 'string' },
  identifier: { type: 'string' },
  file: { type: 'string' },
  search: { type: 'string' },
  resume: { type: 'string' },
  mode: { type: 'string', enum: ['auto', 'manual', 'agent', 'engineer'] },
  action: { type: 'string', enum: ['get', 'set'] },
}
const BOOL_FIELDS = {
  headless: { type: 'boolean' },
  dryRun: { type: 'boolean' },
  fresh: { type: 'boolean' },
  sandbox: { type: 'boolean' },
  isolated: { type: 'boolean' },
  stream: { type: 'boolean' },
  listScripts: { type: 'boolean' },
  autoInstall: { type: 'boolean' },
  accept: { type: 'boolean' },
  full: { type: 'boolean' },
  includeRuns: { type: 'boolean' },
}
const NUMBER_FIELDS = {
  timeoutS: { type: 'number' },
  maxCost: { type: 'number' },
  maxTotalCost: { type: 'number' },
}

function pickFields(names, source) {
  const out = {}
  for (const name of names) out[name] = source[name]
  return out
}

const AGENT_FIELDS = {
  ...pickFields(['prompt', 'url', 'model', 'outputDir', 'cwd', 'effort'], STRING_FIELDS),
  ...pickFields(['headless', 'dryRun', 'sandbox', 'isolated', 'stream'], BOOL_FIELDS),
  ...pickFields(['maxCost', 'timeoutS'], NUMBER_FIELDS),
}
const ENGINEER_FIELDS = {
  ...pickFields(['runId', 'prompt', 'model', 'outputDir', 'cwd', 'effort'], STRING_FIELDS),
  ...pickFields(['fresh', 'dryRun', 'sandbox', 'isolated', 'stream'], BOOL_FIELDS),
  ...pickFields(['maxCost', 'timeoutS'], NUMBER_FIELDS),
}
const RUN_FIELDS = {
  ...pickFields(['identifier', 'file', 'cwd'], STRING_FIELDS),
  ...pickFields(['listScripts', 'autoInstall', 'stream'], BOOL_FIELDS),
  ...pickFields(['timeoutS'], NUMBER_FIELDS),
  args: { type: 'array' },
}
const CHECK_FIELDS = {
  ...pickFields(['identifier', 'file', 'cwd'], STRING_FIELDS),
  ...pickFields(['accept'], BOOL_FIELDS),
  ...pickFields(['timeoutS'], NUMBER_FIELDS),
  args: { type: 'array' },
}
const LIST_FIELDS = {
  ...pickFields(['search', 'model', 'mode', 'cwd'], STRING_FIELDS),
  ...pickFields(['full'], BOOL_FIELDS),
  limit: { type: 'integer' },
}
const SHOW_FIELDS = { ...pickFields(['runId', 'cwd'], STRING_FIELDS) }
const BATCH_FIELDS = {
  ...pickFields(['file', 'prompt', 'resume', 'model', 'outputDir', 'effort', 'cwd'], STRING_FIELDS),
  ...pickFields(['headless', 'sandbox', 'full'], BOOL_FIELDS),
  ...pickFields(['maxCost', 'maxTotalCost', 'timeoutS'], NUMBER_FIELDS),
  sites: { type: 'array' },
  parallel: { type: 'number' },
}
const STATUS_FIELDS = { ...pickFields(['includeRuns'], BOOL_FIELDS), ...pickFields(['cwd'], STRING_FIELDS) }

// ---------------------------------------------------------------------------
// argv builders
// ---------------------------------------------------------------------------

function buildAgentArgv(args) {
  const argv = ['agent', args.stream !== false && !args.dryRun ? '--json-stream' : '--json']
  if (args.dryRun) argv.push('--dry-run')
  argv.push('--prompt=' + args.prompt)
  if (args.url) argv.push('--url=' + args.url)
  if (args.model) argv.push('--model=' + args.model)
  if (args.outputDir) argv.push('--output-dir=' + args.outputDir)
  if (args.maxCost !== undefined) argv.push('--max-cost=' + args.maxCost)
  if (args.effort) argv.push('--effort=' + args.effort)
  if (args.sandbox) argv.push('--sandbox')
  if (args.isolated) argv.push('--isolated')
  if (args.headless !== false) argv.push('--headless')
  return argv
}

function buildEngineerArgv(args) {
  const argv = ['engineer', args.stream !== false && !args.dryRun ? '--json-stream' : '--json']
  if (args.dryRun) argv.push('--dry-run')
  if (args.fresh) argv.push('--fresh')
  if (args.prompt) argv.push('--prompt=' + args.prompt)
  if (args.model) argv.push('--model=' + args.model)
  if (args.outputDir) argv.push('--output-dir=' + args.outputDir)
  if (args.maxCost !== undefined) argv.push('--max-cost=' + args.maxCost)
  if (args.effort) argv.push('--effort=' + args.effort)
  if (args.sandbox) argv.push('--sandbox')
  if (args.isolated) argv.push('--isolated')
  argv.push('--', args.runId.trim())
  return argv
}

function buildRunArgv(args) {
  const argv = ['run', args.stream !== false ? '--json-stream' : '--json']
  if (args.file) argv.push('--file=' + args.file)
  if (args.listScripts) argv.push('--ls')
  if (args.autoInstall) argv.push('--auto-install')
  argv.push('--', args.identifier.trim(), ...(Array.isArray(args.args) ? args.args.map(String) : []))
  return argv
}

function buildCheckArgv(args) {
  const argv = ['check', '--json']
  if (args.file) argv.push('--file=' + args.file)
  if (args.accept) argv.push('--accept')
  argv.push('--', args.identifier.trim(), ...(Array.isArray(args.args) ? args.args.map(String) : []))
  return argv
}

function buildListArgv(args, limit) {
  const argv = ['list', '--json']
  if (args.full) argv.push('--full')
  // Upstream applies runs[:limit]; --limit=0 would return nothing. Omit the flag for unlimited.
  if (limit > 0) argv.push('--limit=' + limit)
  if (args.mode) argv.push('--mode=' + args.mode)
  if (args.model) argv.push('--model=' + args.model)
  if (args.search) argv.push('--search=' + args.search)
  return argv
}

function buildShowArgv(args) {
  const argv = ['show', '--json']
  // '--' so a run id such as "--help" is treated as a positional, never as an option.
  if (args.runId !== undefined) argv.push('--', args.runId.trim())
  return argv
}

function buildBatchArgv(args, fileArg) {
  const argv = ['batch']
  if (args.prompt) argv.push('--prompt=' + args.prompt)
  if (args.parallel !== undefined) argv.push('--parallel=' + args.parallel)
  if (args.maxCost !== undefined) argv.push('--max-cost=' + args.maxCost)
  if (args.maxTotalCost !== undefined) argv.push('--max-total-cost=' + args.maxTotalCost)
  if (args.resume) argv.push('--resume=' + args.resume)
  if (args.effort) argv.push('--effort=' + args.effort)
  if (args.sandbox) argv.push('--sandbox')
  if (args.model) argv.push('--model=' + args.model)
  if (args.outputDir) argv.push('--output-dir=' + args.outputDir)
  argv.push(args.headless === false ? '--headed' : '--headless')
  argv.push(fileArg)
  return argv
}

// ---------------------------------------------------------------------------
// lens_batch helpers
// ---------------------------------------------------------------------------

const isSiteResult = (event) => Boolean(event && typeof event === 'object' && event.event === 'result' && typeof event.index === 'number')

function jsonLength(value) {
  try { return JSON.stringify(value).length } catch { return 0 }
}

function compactBatchResult(result) {
  const out = {}
  for (const key of ['index', 'input', 'url', 'outcome', 'reason', 'status', 'error', 'error_kind', 'run_id', 'script_path', 'har_path', 'cost_usd', 'duration_s', 'model']) {
    if (result[key] !== undefined && result[key] !== null) out[key] = result[key]
  }
  if (typeof result.prompt === 'string') out.prompt = result.prompt.length > 200 ? result.prompt.slice(0, 200) + '...' : result.prompt
  if (Array.isArray(result.warnings) && result.warnings.length) out.warning_count = result.warnings.length
  if (result.report && typeof result.report === 'object') {
    const report = result.report
    const summary = { report_chars: jsonLength(report) }
    if (report.outcome !== undefined) summary.outcome = report.outcome
    if (Array.isArray(report.endpoints)) summary.endpoint_count = report.endpoints.length
    out.report_summary = summary
  }
  if (result.usage && typeof result.usage === 'object') {
    const usage = {}
    for (const key of ['input_tokens', 'output_tokens', 'total_tokens', 'total_cost_usd']) {
      if (typeof result.usage[key] === 'number') usage[key] = result.usage[key]
    }
    if (Object.keys(usage).length) out.usage = usage
  }
  return out
}

function compactBatchResults(results, full) {
  return full ? results : results.map(compactBatchResult)
}

function stripEvent(summary) {
  if (!summary) return null
  const copy = { ...summary }
  delete copy.event
  return copy
}

function validateBatchArgs(args) {
  const command = 'lens_batch'
  const bad = checkFields(command, args, BATCH_FIELDS)
  if (bad) return { payload: bad }
  if (args.file !== undefined && args.sites !== undefined) {
    return { payload: misuse(command, 'lens_batch: provide either sites or file, not both') }
  }
  if (args.file === undefined && args.sites === undefined) {
    return { payload: misuse(command, 'lens_batch: provide sites (array) or file (path)') }
  }
  if (args.parallel !== undefined && (!Number.isInteger(args.parallel) || args.parallel < 1 || args.parallel > 16)) {
    return { payload: misuse(command, 'lens_batch: "parallel" must be an integer between 1 and 16') }
  }
  const costBad = checkPositiveCosts(command, args, ['maxCost', 'maxTotalCost'])
  if (costBad) return { payload: costBad }
  if (args.file !== undefined && !args.file.trim()) {
    return { payload: misuse(command, 'lens_batch: "file" must be a non-empty path') }
  }
  const defaultPrompt = args.prompt === undefined ? '' : args.prompt
  if (defaultPrompt.includes(NUL_CHAR)) {
    return { payload: misuse(command, 'lens_batch: "prompt" contains a NUL character') }
  }
  let stdin
  if (args.sites !== undefined) {
    if (!args.sites.length) return { payload: misuse(command, 'lens_batch: sites is empty') }
    const lines = []
    for (let i = 0; i < args.sites.length; i += 1) {
      const item = args.sites[i]
      const label = 'site #' + (i + 1)
      let entry
      if (typeof item === 'string') {
        entry = { url: item }
      } else if (isPlainObject(item)) {
        if (typeof item.url !== 'string') {
          return { payload: misuse(command, 'lens_batch: ' + label + ' must be a URL string or an object with a string url') }
        }
        if (item.prompt !== undefined && typeof item.prompt !== 'string') {
          return { payload: misuse(command, 'lens_batch: ' + label + ' "prompt" must be a string') }
        }
        if (item.id !== undefined && typeof item.id !== 'string') {
          return { payload: misuse(command, 'lens_batch: ' + label + ' "id" must be a string') }
        }
        entry = item
      } else {
        return { payload: misuse(command, 'lens_batch: ' + label + ' must be a URL string or an object with a string url') }
      }
      const url = entry.url.trim()
      if (!url) return { payload: misuse(command, 'lens_batch: ' + label + ' has an empty url') }
      if (CONTROL_CHAR_RE.test(url)) {
        return { payload: misuse(command, 'lens_batch: ' + label + ' url contains whitespace or control characters') }
      }
      const ownPrompt = typeof entry.prompt === 'string' ? entry.prompt : ''
      const goal = (ownPrompt || defaultPrompt || '').trim()
      if (!goal) {
        return { payload: misuse(command, 'lens_batch: ' + label + ' has no prompt: pass a top-level prompt or a per-site prompt') }
      }
      if (goal.includes(NUL_CHAR)) return { payload: misuse(command, 'lens_batch: ' + label + ' prompt contains a NUL character') }
      // Serialize only validated, normalized fields: never forward raw whitespace, control characters or extra keys.
      const normalized = { url }
      if (entry.prompt !== undefined) normalized.prompt = entry.prompt
      if (entry.id !== undefined) normalized.id = entry.id
      lines.push(JSON.stringify(normalized))
    }
    stdin = lines.join('\n') + '\n'
  }
  return { stdin }
}

function interpretBatchResult(res, args) {
  const { events, errors } = parseNdjson(res.stdout)
  const siteEvents = events.filter(isSiteResult)
  const summary = stripEvent(events.find((event) => event && event.event === 'summary'))
  const stderrTail = res.stderr.trim()
  const base = { command: 'batch', exit_code: res.exitCode }
  if (errors.length) base.parse_errors = errors.slice(0, 10)
  if (res.truncated) base.stdout_truncated = true
  if (stderrTail) base.stderr_tail = tail(stderrTail, 4000)
  const full = args.full === true

  if (summary) {
    const status = summary.status ?? (res.exitCode === 0 ? 'ok' : 'error')
    const out = { ...base, status, count: siteEvents.length, results: compactBatchResults(siteEvents, full), summary }
    if (status !== 'ok' || res.exitCode !== 0) {
      out.error_kind = 'batch_failed'
      out.error = extractCliError(res.stderr) || ('batch finished with failed runs (exit code ' + res.exitCode + ')')
    }
    return out
  }

  // No summary: either upstream refused the whole batch before starting (isolation policy,
  // bad file, budget refusal) and emitted one error "result" without index, or the process
  // died mid-batch.
  const rejection = events.filter((event) => event && event.event === 'result' && !isSiteResult(event)).pop()
  if (res.exitCode !== 0 && rejection) {
    return {
      ...base,
      status: 'error',
      error_kind: rejection.error_kind || 'batch_rejected',
      error: rejection.error || extractCliError(res.stderr) || ('reverse-api-engineer batch failed (exit code ' + res.exitCode + ')'),
      count: 0,
      results: [],
      summary: null,
    }
  }

  const out = {
    ...base,
    status: 'error',
    error_kind: res.exitCode === 2 && !siteEvents.length ? 'misuse' : 'batch_incomplete',
    error: extractCliError(res.stderr) || (events.length
      ? 'batch ended with exit code ' + res.exitCode + ' before emitting a summary'
      : 'batch produced no NDJSON events'),
    count: siteEvents.length,
    results: compactBatchResults(siteEvents, full),
    summary: null,
  }
  if (!events.length && res.stdout.trim()) out.stdout_tail = tail(res.stdout, 8000)
  return out
}

// ---------------------------------------------------------------------------
// plugin entry
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  const pluginConfig = normalizeConfig(config)
  const active = new Set()

  // Dispose / HMR safety: kill any child still running when this plugin unloads.
  ctx.effect(() => () => {
    for (const kill of [...active]) {
      try { kill() } catch { /* ignore */ }
    }
    active.clear()
  })

  const register = (definition) => {
    ctx.effect(
      () => ctx.tools.register(definition),
      'reverse-api-engineer: register tool ' + definition.name,
    )
  }

  let registeredCount = 0
  const wrap = (definition) => {
    try {
      register(definition)
      registeredCount += 1
    } catch (error) {
      ctx.logger?.warn?.('reverse-api-engineer: failed to register %s: %s', definition.name, error?.message ?? error)
    }
  }

  const finish = (command, value) => capSerializedResult(command, value, pluginConfig.maxResultChars)

  const resolveCwd = (args) => (typeof args?.cwd === 'string' && args.cwd.trim()
    ? args.cwd.trim()
    : (pluginConfig.cwd || undefined))

  const runOpts = (exec, timeoutMs, stdin, extra = {}) => ({
    config: pluginConfig,
    signal: exec?.signal,
    timeoutMs,
    stdin,
    cwd: extra.cwd || pluginConfig.cwd || undefined,
    graceMs: extra.command === 'batch' ? pluginConfig.batchGraceMs : pluginConfig.graceMs,
    forceWaitMs: pluginConfig.forceWaitMs,
    track: (kill) => {
      active.add(kill)
      return () => { active.delete(kill) }
    },
  })

  const runSingle = async (command, argv, args, exec, options = {}) => {
    const timeout = resolveTimeoutMs(command, args, pluginConfig.defaultTimeoutMs)
    if (!timeout.ok) return finish(command, timeout.payload)
    const cwd = resolveCwd(args)
    let res
    try {
      res = await runRae(argv, runOpts(exec, timeout.ms, options.stdin, { command, cwd }))
    } catch (error) {
      return finish(command, errorPayload(command, error, { maxOutputChars: pluginConfig.maxOutputChars }))
    }
    const out = argv.includes('--json-stream')
      ? finalizeStream(command, res, pluginConfig.maxOutputChars)
      : finalizeSingle(command, res, pluginConfig.maxOutputChars)
    return finish(command, options.clip ? clipScriptOutput(out, pluginConfig.maxOutputChars) : out)
  }

  // -------------------------------------------------------------------------
  // lens_status
  // -------------------------------------------------------------------------
  wrap({
    name: 'lens_status',
    description:
      'Check the reverse-api-engineer (RAE) CLI installation for this plugin: binary path, how it was resolved, version, ' +
      'JSON schema version, available subcommands, RAE data/config location and a safe config summary. ' +
      'Call this first if other lens_* tools fail to start. Probes run in parallel and are cached per binary mtime.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        includeRuns: { type: 'boolean', description: 'Also run list --json and include run_count.' },
        cwd: cwdProp,
      },
    },
    output: outRender,
    timeoutMs: SHORT_TIMEOUT_MS,
    isConcurrencySafe() { return true },
    async execute(args, exec) {
      const bad = checkFields('lens_status', args ?? {}, STATUS_FIELDS)
      if (bad) return finish('lens_status', bad)
      const resolved = resolveRaeBinDetailed(pluginConfig)
      const result = {
        installed: false,
        binary: resolved.bin,
        binary_source: resolved.source,
        expected_version: EXPECTED_RAE_VERSION,
        expected_schema_version: EXPECTED_SCHEMA_VERSION,
      }
      const cwd = resolveCwd(args)
      let stamp = ''
      try { const st = statSync(resolved.bin); stamp = st.mtimeMs + ':' + st.size } catch { stamp = '' }
      const cacheKey = resolved.bin + '|' + stamp + '|' + JSON.stringify(pluginConfig.raeArgs)
      const cached = stamp ? probeCache.get(cacheKey) : null

      const runProbe = async (argv, timeoutMs) => {
        try {
          const res = await runRae(argv, runOpts(exec, timeoutMs, undefined, { command: 'status', cwd }))
          return { ok: true, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr }
        } catch (error) {
          return { ok: false, errorMessage: error && error.message ? error.message : String(error) }
        }
      }

      const listProbePromise = args?.includeRuns ? runProbe(['list', '--json'], LIST_TIMEOUT_MS) : null
      let probes = cached
      if (probes) {
        result.probe_cached = true
      } else {
        const [ver, schema, help] = await Promise.all([
          runProbe(['--version'], PROBE_TIMEOUT_MS),
          runProbe(['--json-schema-version'], PROBE_TIMEOUT_MS),
          runProbe(['--help'], PROBE_TIMEOUT_MS),
        ])
        probes = { ver, schema, help }
        const allOk = ver.ok && ver.exitCode === 0 && schema.ok && schema.exitCode === 0 && help.ok && help.exitCode === 0
        if (stamp && allOk) {
          if (probeCache.size >= PROBE_CACHE_LIMIT) probeCache.clear()
          probeCache.set(cacheKey, probes)
        }
      }

      if (!probes.ver.ok) {
        result.error = probes.ver.errorMessage
        if (resolved.tried.length) result.searched_dirs = resolved.tried
        return finish('lens_status', result)
      }
      const ver = probes.ver
      const verText = ver.stdout + '\n' + ver.stderr
      const m = verText.match(/version\s+([^\s]+)/i)
      result.version = m ? m[1].trim() : verText.trim()
      result.version_exit_code = ver.exitCode
      result.installed = ver.exitCode === 0
      result.version_matches_expected = result.version === EXPECTED_RAE_VERSION

      if (probes.schema.ok && probes.schema.exitCode === 0) {
        const raw = probes.schema.stdout.trim()
        const n = Number.parseInt(raw.replace(/^[^0-9-]+/, ''), 10)
        result.schema_version = Number.isFinite(n) ? n : raw
      } else {
        result.schema_version_error = probes.schema.ok
          ? (extractCliError(probes.schema.stderr) || ('exit code ' + probes.schema.exitCode))
          : probes.schema.errorMessage
      }

      if (probes.help.ok && probes.help.exitCode === 0) {
        const block = probes.help.stdout.split(/Commands:\s*\r?\n/)[1] ?? ''
        const commands = block
          .split(/\r?\n/)
          .filter((line) => /^\s{2,}[a-z][a-z0-9_-]*\b/.test(line))
          .map((line) => line.trim().split(/\s+/)[0])
        result.commands = commands
        result.missing_commands = EXPECTED_COMMANDS.filter((c) => !commands.includes(c))
      } else {
        result.commands_error = probes.help.ok
          ? (extractCliError(probes.help.stderr) || ('exit code ' + probes.help.exitCode))
          : probes.help.errorMessage
      }

      const cfg = readRaeConfig()
      result.home = cfg.home
      result.config_path = cfg.configPath
      result.config_exists = cfg.exists
      if (cfg.error) result.config_error = cfg.error
      if (cfg.duplicate_keys) result.config_duplicate_keys = cfg.duplicate_keys
      const c = cfg.config || {}
      result.config_summary = {
        sdk: c.sdk ?? null,
        agent_provider: c.agent_provider ?? null,
        output_language: c.output_language ?? null,
        output_dir: c.output_dir ?? null,
        generate_cli: c.generate_cli ?? null,
        generate_mcp: c.generate_mcp ?? null,
        isolated: c.isolated ?? null,
        sandbox: c.sandbox ?? null,
      }
      const configWarnings = configTypeIssues(c)
      if (configWarnings.length) result.config_warnings = configWarnings

      // Strict compatibility: every probe must have succeeded with the expected value.
      result.compatible =
        result.installed === true &&
        result.schema_version === EXPECTED_SCHEMA_VERSION &&
        Array.isArray(result.missing_commands) &&
        result.missing_commands.length === 0

      if (listProbePromise) {
        const list = await listProbePromise
        if (!list.ok) {
          result.run_count_error = list.errorMessage
        } else if (list.exitCode !== 0) {
          result.run_count_error = extractCliError(list.stderr) || ('list exited with code ' + list.exitCode)
        } else {
          const parsed = parseSingleJson(list.stdout)
          if (Array.isArray(parsed.value)) result.run_count = parsed.value.length
          else result.run_count_error = parsed.error ?? 'list did not return a JSON array'
        }
      }
      return finish('lens_status', result)
    },
  })

  // -------------------------------------------------------------------------
  // lens_agent
  // -------------------------------------------------------------------------
  wrap({
    name: 'lens_agent',
    description:
      'Run reverse-api-engineer autonomous agent mode: it drives a browser to capture a site\'s API traffic ' +
      'and generate a working API client (plus a report of endpoints/auth/pagination). Long-running (minutes). ' +
      'Use dryRun=true first to validate prompt/config env without launching a browser. ' +
      'Start URLs should be public pages unless you intentionally pass headless=false to reuse the user\'s Chrome. ' +
      'The result includes status, run_id, script_path, har_path, report, browser, warnings, usage, error_kind.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['prompt'],
      properties: {
        prompt: strProp('Instruction for the agent: what site/API to reverse and what to build. Must be non-empty.'),
        url: strProp('Optional starting URL.'),
        model: strProp('Optional model override for this run (must be valid for the configured SDK; invalid values come back as error_kind "misuse").'),
        outputDir: strProp('Optional output directory for generated artifacts (relative paths resolve against cwd).'),
        cwd: cwdProp,
        headless: { type: 'boolean', description: 'Run the browser headless. Default true (plugin default for DSH); set false to attach to the user\'s Chrome for logged-in sites.' },
        dryRun: { type: 'boolean', description: 'Only validate prompt/url/config/env; do not launch the browser. Emits would_run + checks.' },
        maxCost: { type: 'number', description: 'Optional max USD spend for this run (claude/opencode SDKs). Must be strictly greater than 0.' },
        effort: strProp('Optional reasoning effort level (low..max, model-dependent).'),
        sandbox: { type: 'boolean', description: 'Sandbox agent commands (claude/opencode only; not supported on Windows).' },
        isolated: { type: 'boolean', description: 'Isolated mode: local model only, nothing executed, no raw capture kept. Also locked on by config/RAE_ISOLATED.' },
        timeoutS: timeoutSProp,
        stream: streamProp,
      },
    },
    output: outRender,
    timeoutMs: OUTER_TIMEOUT_MS,
    isConcurrencySafe() { return false },
    async execute(args, exec) {
      const bad = checkFields('lens_agent', args, AGENT_FIELDS)
      if (bad) return finish('lens_agent', bad)
      const missing = checkNonEmpty('lens_agent', args, 'prompt')
      if (missing) return finish('lens_agent', missing)
      const costBad = checkPositiveCosts('lens_agent', args, ['maxCost'])
      if (costBad) return finish('lens_agent', costBad)
      return runSingle('agent', buildAgentArgv(args), args, exec)
    },
  })

  // -------------------------------------------------------------------------
  // lens_engineer
  // -------------------------------------------------------------------------
  wrap({
    name: 'lens_engineer',
    description:
      'Re-engineer or modify the generated client of an existing reverse-api-engineer run (by exact run_id). ' +
      'Without fresh=true the prompt is layered on top of the original goal; with fresh=true it replaces the goal and regenerates from the saved HAR. ' +
      'Requires the run to have a HAR (mode auto/agent-browser/manual); chrome-mcp runs have no HAR and will return error_kind "misuse".',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['runId'],
      properties: {
        runId: strProp('Existing run id to engineer (non-empty).'),
        prompt: strProp('Additional instructions (or replacement goal when fresh=true).'),
        fresh: { type: 'boolean', description: 'Ignore existing scripts and re-engineer from the HAR with prompt as the new goal.' },
        model: strProp('Optional model override.'),
        outputDir: strProp('Optional output directory.'),
        cwd: cwdProp,
        dryRun: { type: 'boolean', description: 'Check that the run can be engineered with this config; does not start a model.' },
        maxCost: { type: 'number', description: 'Optional max USD spend. Must be strictly greater than 0.' },
        effort: strProp('Optional reasoning effort level (low..max).'),
        sandbox: { type: 'boolean', description: 'Sandbox agent commands (claude/opencode only; not on Windows).' },
        isolated: { type: 'boolean', description: 'Isolated mode (local model only, nothing executed).' },
        timeoutS: timeoutSProp,
        stream: streamProp,
      },
    },
    output: outRender,
    timeoutMs: OUTER_TIMEOUT_MS,
    isConcurrencySafe() { return false },
    async execute(args, exec) {
      const bad = checkFields('lens_engineer', args, ENGINEER_FIELDS)
      if (bad) return finish('lens_engineer', bad)
      const missing = checkNonEmpty('lens_engineer', args, 'runId')
      if (missing) return finish('lens_engineer', missing)
      const costBad = checkPositiveCosts('lens_engineer', args, ['maxCost'])
      if (costBad) return finish('lens_engineer', costBad)
      return runSingle('engineer', buildEngineerArgv(args), args, exec)
    },
  })

  // -------------------------------------------------------------------------
  // lens_run
  // -------------------------------------------------------------------------
  wrap({
    name: 'lens_run',
    description:
      'Execute a script generated by reverse-api-engineer for a previous run. identifier is a run id or a prompt search term. ' +
      'Extra script arguments go in args (passed after --). Use listScripts=true to only list scripts without executing. ' +
      'This runs model-generated local code; autoInstall is off by default. Result includes status, run_id, script_path, returncode, stdout, stderr, scripts.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['identifier'],
      properties: {
        identifier: strProp('Run id or search term matching the run prompt.'),
        file: strProp('Script filename to run, e.g. api_client.py.'),
        args: { type: 'array', items: { type: 'string' }, description: 'Arguments passed to the generated script (after --).' },
        listScripts: { type: 'boolean', description: 'Only list available scripts for the run (--ls), do not execute.' },
        autoInstall: { type: 'boolean', description: 'Auto-install missing dependencies when retrying (default false).' },
        timeoutS: timeoutSProp,
        stream: streamProp,
        cwd: cwdProp,
      },
    },
    output: outRender,
    timeoutMs: OUTER_TIMEOUT_MS,
    isConcurrencySafe(args = {}) { return args?.listScripts === true },
    async execute(args, exec) {
      const bad = checkFields('lens_run', args, RUN_FIELDS)
      if (bad) return finish('lens_run', bad)
      const missing = checkNonEmpty('lens_run', args, 'identifier')
      if (missing) return finish('lens_run', missing)
      return runSingle('run', buildRunArgv(args), args, exec, { clip: true })
    },
  })

  // -------------------------------------------------------------------------
  // lens_check
  // -------------------------------------------------------------------------
  wrap({
    name: 'lens_check',
    description:
      'Re-run a generated client for a previous run and compare with the last good answer (baseline). ' +
      'Status: ok | changed | blocked | unreachable | failed. First check only saves a baseline. ' +
      'accept=true stores this answer as the new good baseline. Extra script arguments go in args.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['identifier'],
      properties: {
        identifier: strProp('Run id or search term.'),
        file: strProp('Script filename to check, e.g. api_client.py.'),
        args: { type: 'array', items: { type: 'string' }, description: 'Arguments passed to the generated script.' },
        accept: { type: 'boolean', description: 'Accept this result as the new good baseline.' },
        timeoutS: timeoutSProp,
        cwd: cwdProp,
      },
    },
    output: outRender,
    timeoutMs: OUTER_TIMEOUT_MS,
    isConcurrencySafe() { return false },
    async execute(args, exec) {
      const bad = checkFields('lens_check', args, CHECK_FIELDS)
      if (bad) return finish('lens_check', bad)
      const missing = checkNonEmpty('lens_check', args, 'identifier')
      if (missing) return finish('lens_check', missing)
      return runSingle('check', buildCheckArgv(args), args, exec)
    },
  })

  // -------------------------------------------------------------------------
  // lens_list
  // -------------------------------------------------------------------------
  wrap({
    name: 'lens_list',
    description:
      'List saved reverse-api-engineer runs (newest first unless filtered). Returns runs: [{run_id, prompt, timestamp, model, mode, sdk, cost, script_dir, files, file_count, local_path}], count, limit_applied. ' +
      'When limit is omitted the plugin applies a default limit of 20 and sets limit_defaulted=true; pass limit=0 for upstream unlimited.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        search: strProp('Case-insensitive substring filter on the original prompt.'),
        mode: { type: 'string', enum: ['auto', 'manual', 'agent', 'engineer'], description: 'Filter by run mode.' },
        model: strProp('Filter by model name.'),
        limit: { type: 'integer', minimum: 0, description: 'Maximum number of runs to return (default 20; 0 lets upstream return all).' },
        full: { type: 'boolean', description: 'Show all columns (--full).' },
        cwd: cwdProp,
      },
    },
    output: outRender,
    timeoutMs: SHORT_TIMEOUT_MS,
    isConcurrencySafe() { return true },
    async execute(args, exec) {
      const bad = checkFields('lens_list', args, LIST_FIELDS)
      if (bad) return finish('lens_list', bad)
      if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 0)) {
        return finish('lens_list', misuse('lens_list', 'lens_list: "limit" must be an integer >= 0'))
      }
      const limit = args.limit === undefined ? DEFAULT_LIST_LIMIT : args.limit
      const cwd = resolveCwd(args)
      let res
      try {
        res = await runRae(buildListArgv(args, limit), runOpts(exec, LIST_TIMEOUT_MS, undefined, { command: 'list', cwd }))
      } catch (error) {
        return finish('lens_list', errorPayload('list', error, { maxOutputChars: pluginConfig.maxOutputChars }))
      }
      const parsed = parseSingleJson(res.stdout)
      const meta = { command: 'list', exit_code: res.exitCode }
      const stderrTail = res.stderr.trim()
      if (Array.isArray(parsed.value)) {
        const runs = limit > 0 ? parsed.value.slice(0, limit) : parsed.value
        const out = { ...meta, limit_applied: limit, runs, count: runs.length }
        if (args.limit === undefined) out.limit_defaulted = true
        if (stderrTail) out.stderr_tail = tail(stderrTail, 2000)
        return finish('lens_list', out)
      }
      const failed = finalizeSingle('list', res, pluginConfig.maxOutputChars)
      return finish('lens_list', { ...failed, ...meta })
    },
  })

  // -------------------------------------------------------------------------
  // lens_show
  // -------------------------------------------------------------------------
  wrap({
    name: 'lens_show',
    description:
      'Show detailed information about one reverse-api-engineer run. runId is an EXACT run_id (upstream does not do prefix or fuzzy search); omit it to show the latest run. ' +
      'Adds url, output_mode, token counts, har_dir/har_dir_exists, har_entries, messages_path, script_dir_exists to the list fields.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        runId: strProp('Exact run id. Omit to show the latest run; an empty string is rejected as misuse.'),
        cwd: cwdProp,
      },
    },
    output: outRender,
    timeoutMs: SHORT_TIMEOUT_MS,
    isConcurrencySafe() { return true },
    async execute(args, exec) {
      const bad = checkFields('lens_show', args, SHOW_FIELDS)
      if (bad) return finish('lens_show', bad)
      if (args.runId !== undefined && !args.runId.trim()) {
        return finish('lens_show', misuse('lens_show', 'lens_show: "runId" must be a non-empty string when provided (omit it to show the latest run)'))
      }
      const cwd = resolveCwd(args)
      const showArgs = args.runId !== undefined ? { runId: args.runId } : {}
      let res
      try {
        res = await runRae(buildShowArgv(showArgs), runOpts(exec, SHOW_TIMEOUT_MS, undefined, { command: 'show', cwd }))
      } catch (error) {
        return finish('lens_show', errorPayload('show', error, { maxOutputChars: pluginConfig.maxOutputChars }))
      }
      return finish('lens_show', finalizeSingle('show', res, pluginConfig.maxOutputChars))
    },
  })

  // -------------------------------------------------------------------------
  // lens_batch
  // -------------------------------------------------------------------------
  wrap({
    name: 'lens_batch',
    description:
      'Run the reverse-api-engineer agent over many sites in parallel (NDJSON output parsed into results + summary). ' +
      'Provide sites as an array of URLs or {url, prompt?, id?} objects (sent via stdin), OR file = path to a batch file. ' +
      'prompt supports {url} placeholder. Some runs may take minutes; outcomes: ok|partial|unverified|empty|not_found|blocked|unreachable|budget|error. ' +
      'Returns compact per-site summaries by default (index, url, outcome, status, error, run_id, script_path, cost_usd, duration_s, report_summary) with a top-level status; pass full=true to get complete upstream results (report, usage.raw, ...). ' +
      'A whole-batch refusal from upstream (e.g. isolation policy) is flattened to top-level {status:"error", error_kind, error}. ' +
      'On timeout/cancel completed results and summary are preserved.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sites: {
          type: 'array',
          description: 'Sites to process. Each item is a URL string or {url, prompt?, id?}.',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                additionalProperties: true,
                required: ['url'],
                properties: {
                  url: { type: 'string' },
                  prompt: { type: 'string' },
                  id: { type: 'string' },
                },
              },
            ],
          },
        },
        file: strProp('Path to an existing batch sites file (instead of sites).'),
        prompt: strProp('Default instruction for every site; {url} is replaced by the site URL. Every site needs a prompt here or in its own item.'),
        parallel: { type: 'integer', minimum: 1, maximum: 16, description: 'Concurrent runs (integer 1..16, default 2).' },
        maxCost: { type: 'number', description: 'Max USD per run. Must be strictly greater than 0.' },
        maxTotalCost: { type: 'number', description: 'Max total USD for the batch. Must be strictly greater than 0.' },
        resume: strProp('Path to an earlier batch NDJSON result; sites it succeeded on are skipped.'),
        model: strProp('Optional model override.'),
        outputDir: strProp('Optional output directory.'),
        headless: { type: 'boolean', description: 'Headless browser (default true); false = headed.' },
        effort: strProp('Optional reasoning effort level (low..max).'),
        sandbox: { type: 'boolean', description: 'Sandbox agent commands (not on Windows).' },
        timeoutS: timeoutSProp,
        full: { type: 'boolean', description: 'Return full upstream per-site result objects instead of compact summaries (default false).' },
        cwd: cwdProp,
      },
    },
    output: outRender,
    timeoutMs: OUTER_TIMEOUT_MS,
    isConcurrencySafe() { return false },
    async execute(args, exec) {
      const checked = validateBatchArgs(args)
      if (checked.payload) return finish('lens_batch', checked.payload)
      const timeout = resolveTimeoutMs('lens_batch', args, pluginConfig.defaultTimeoutMs)
      if (!timeout.ok) return finish('lens_batch', timeout.payload)
      const fileArg = args.sites !== undefined ? '-' : args.file.trim()
      const cwd = resolveCwd(args)
      let res
      try {
        res = await runRae(buildBatchArgv(args, fileArg), runOpts(exec, timeout.ms, checked.stdin, { command: 'batch', cwd }))
      } catch (error) {
        const payload = errorPayload('batch', error, { maxOutputChars: pluginConfig.maxOutputChars })
        const partial = error && typeof error.partialStdout === 'string' ? error.partialStdout : ''
        if (partial.trim()) {
          const parsedPartial = parseNdjson(partial)
          const partialResults = parsedPartial.events.filter(isSiteResult)
          const partialSummary = stripEvent(parsedPartial.events.find((event) => event && event.event === 'summary'))
          if (partialResults.length || partialSummary) {
            delete payload.progress
            delete payload.partial_result
            payload.count = partialResults.length
            payload.results = compactBatchResults(partialResults, args.full === true)
            payload.summary = partialSummary
            if (parsedPartial.errors.length) payload.parse_errors = parsedPartial.errors.slice(0, 10)
          }
        }
        return finish('lens_batch', payload)
      }
      return finish('lens_batch', interpretBatchResult(res, args))
    },
  })

  // -------------------------------------------------------------------------
  // lens_config
  // -------------------------------------------------------------------------
  wrap({
    name: 'lens_config',
    description:
      'Read or update the reverse-api-engineer config file (~/.reverse-api/config.json, or $RAE_HOME/config.json). ' +
      'Use action="get" to inspect; action="set" with a patch object merges ONLY those keys into the file on disk (e.g. output_language, generate_mcp, generate_cli, agent_provider). ' +
      'Patch values are type-checked against the upstream schema (wrong types are rejected instead of being silently ignored). ' +
      'Isolation policy keys (' + POLICY_CONFIG_KEYS.join(', ') + ') are READ-ONLY here: lens_config refuses to write them; change them by hand in the config file or with RAE CLI flags. ' +
      'Writes re-read the file inside a lock, refuse unreadable or duplicate-key files, and keep a BOM / existing unrelated keys intact. ' +
      'Note: upstream config has no top-level "mode"/"model"; models are per-SDK keys such as claude_code_model.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['get', 'set'], description: 'get (default) or set.' },
        patch: {
          type: 'object',
          additionalProperties: true,
          description: 'Key/value pairs to merge when action="set". Only known non-policy RAE config keys are accepted.',
        },
      },
    },
    output: outRender,
    timeoutMs: SHORT_TIMEOUT_MS,
    isConcurrencySafe(args = {}) { return (args?.action ?? 'get') === 'get' },
    async execute(args) {
      const command = 'lens_config'
      const bad = checkFields(command, args ?? {}, { action: { type: 'string', enum: ['get', 'set'] }, patch: { type: 'object' } })
      if (bad) return finish(command, bad)
      const action = args.action ?? 'get'
      if (action === 'get') {
        const current = readRaeConfig()
        const out = {
          action: 'get',
          config_path: current.configPath,
          home: current.home,
          exists: current.exists,
          config: current.config,
          policy_keys_readonly: [...POLICY_CONFIG_KEYS],
        }
        if (current.duplicate_keys) out.duplicate_keys = current.duplicate_keys
        if (current.error) out.error = current.error
        return finish(command, out)
      }
      const patch = args.patch
      if (!isPlainObject(patch)) {
        return finish(command, misuse(command, 'lens_config: action="set" requires a patch object with at least one key'))
      }
      const keys = Object.keys(patch)
      if (!keys.length) return finish(command, misuse(command, 'lens_config: patch is empty'))
      const policyKeys = keys.filter((key) => POLICY_CONFIG_KEYS.includes(key))
      if (policyKeys.length) {
        return finish(command, misuse(
          command,
          'lens_config: isolation policy key(s) are read-only through this tool: ' + policyKeys.join(', ') +
          '. They can only be changed by editing the RAE config file by hand (or with RAE CLI flags such as --isolated).',
        ))
      }
      const unknown = keys.filter((key) => !ALLOWED_CONFIG_KEYS.has(key))
      if (unknown.length) {
        return finish(command, misuse(command, 'lens_config: unknown keys: ' + unknown.join(', ') + '. Allowed: ' + [...ALLOWED_CONFIG_KEYS].join(', ')))
      }
      const badTypes = keys
        .map((key) => ({ key, error: validateConfigValue(key, patch[key]) }))
        .filter((item) => item.error)
      if (badTypes.length) {
        return finish(command, misuse(command, 'lens_config: invalid value types: ' + badTypes.map((item) => item.key + ' (' + item.error + ')').join('; ')))
      }
      try {
        const saved = await updateRaeConfig(patch)
        const out = {
          action: 'set',
          config_path: saved.configPath,
          written: saved.written,
          config: saved.config,
        }
        if (saved.symlink) out.resolved_path = saved.targetPath
        return finish(command, out)
      } catch (error) {
        const kind = error && error.code === 'CONFIG_LOCK_TIMEOUT' ? 'timeout' : 'config_invalid'
        return finish(command, { status: 'error', command, error_kind: kind, error: error && error.message ? error.message : String(error) })
      }
    },
  })

  const resolvedBin = resolveRaeBinDetailed(pluginConfig)
  ctx.logger?.info?.(
    'reverse-api-engineer: %d/%d lens_* tools registered (raeBin=%s [%s], defaultTimeoutMs=%d)',
    registeredCount,
    TOOL_COUNT,
    resolvedBin.bin,
    resolvedBin.source,
    pluginConfig.defaultTimeoutMs,
  )
}
