// dsh-reverse-lens — DeepSeek Harness (DSH) Host plugin entry (ESM, zero runtime deps).
//
// Registers lens_* tools that wrap the reverse-api-engineer CLI (kalil0321/reverse-api-engineer).
// Tool definitions use plain ToolDefinition objects: parameters is a standard JSON Schema
// (required is an array), output requires both schema and render(args, value).

import {
  ALLOWED_CONFIG_KEYS,
  EXPECTED_COMMANDS,
  EXPECTED_RAE_VERSION,
  EXPECTED_SCHEMA_VERSION,
  clampTimeoutMs,
  clipScriptOutput,
  configTypeIssues,
  errorPayload,
  finalizeSingle,
  finalizeStream,
  parseNdjson,
  parseSingleJson,
  readRaeConfig,
  renderJson,
  resolveRaeBinDetailed,
  runRae,
  tail,
  validateConfigValue,
  writeRaeConfig,
} from './lib/rae.js'

export const name = 'reverse-lens'

// Only inject the service we need: Cordis calls apply() after 'tools' is ready.
export const inject = ['tools']

const MAX_TIMEOUT_MS = 7_200_000 // 2h ceiling for long agent/batch runs
const SHORT_TIMEOUT_MS = 60_000

const OUT = { type: 'object', additionalProperties: true }
const outRender = { schema: OUT, render: renderJson }

function normalizeConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const pos = (v, fallback) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }
  return {
    raeBin: typeof raw.raeBin === 'string' ? raw.raeBin.trim() : '',
    defaultTimeoutMs: Math.min(pos(raw.defaultTimeoutMs, 1_800_000), MAX_TIMEOUT_MS),
    maxOutputChars: Math.max(1000, Math.round(pos(raw.maxOutputChars, 20_000))),
  }
}

const promptProp = (desc) => ({ type: 'string', description: desc })
const optionalString = (description) => ({ type: 'string', description })

const strProp = optionalString

const streamProp = {
  type: 'boolean',
  description: 'Capture RAE --json-stream NDJSON events and return a compact progress summary (default true). Set false for plain --json. dryRun always uses --json.',
}

function buildAgentArgv(args) {
  const argv = ['agent', args.stream !== false && !args.dryRun ? '--json-stream' : '--json']
  if (args.dryRun) argv.push('--dry-run')
  argv.push(`--prompt=${args.prompt}`)
  if (args.url) argv.push(`--url=${args.url}`)
  if (args.model) argv.push(`--model=${args.model}`)
  if (args.outputDir) argv.push(`--output-dir=${args.outputDir}`)
  if (args.maxCost !== undefined) argv.push(`--max-cost=${args.maxCost}`)
  if (args.effort) argv.push(`--effort=${args.effort}`)
  if (args.sandbox) argv.push('--sandbox')
  if (args.isolated) argv.push('--isolated')
  if (args.headless !== false) argv.push('--headless')
  return argv
}

function buildEngineerArgv(args) {
  const argv = ['engineer', args.stream !== false && !args.dryRun ? '--json-stream' : '--json']
  if (args.dryRun) argv.push('--dry-run')
  if (args.fresh) argv.push('--fresh')
  if (args.prompt) argv.push(`--prompt=${args.prompt}`)
  if (args.model) argv.push(`--model=${args.model}`)
  if (args.outputDir) argv.push(`--output-dir=${args.outputDir}`)
  if (args.maxCost !== undefined) argv.push(`--max-cost=${args.maxCost}`)
  if (args.effort) argv.push(`--effort=${args.effort}`)
  if (args.sandbox) argv.push('--sandbox')
  if (args.isolated) argv.push('--isolated')
  argv.push('--', args.runId)
  return argv
}

function buildRunArgv(args) {
  const argv = ['run', args.stream !== false ? '--json-stream' : '--json']
  if (args.file) argv.push(`--file=${args.file}`)
  if (args.listScripts) argv.push('--ls')
  if (args.autoInstall) argv.push('--auto-install')
  argv.push('--', args.identifier, ...(Array.isArray(args.args) ? args.args.map(String) : []))
  return argv
}

function buildCheckArgv(args) {
  const argv = ['check', '--json']
  if (args.file) argv.push(`--file=${args.file}`)
  if (args.accept) argv.push('--accept')
  argv.push('--', args.identifier, ...(Array.isArray(args.args) ? args.args.map(String) : []))
  return argv
}

function buildListArgv(args) {
  const argv = ['list', '--json']
  if (args.full) argv.push('--full')
  if (args.limit !== undefined) argv.push(`--limit=${args.limit}`)
  if (args.mode) argv.push(`--mode=${args.mode}`)
  if (args.model) argv.push(`--model=${args.model}`)
  if (args.search) argv.push(`--search=${args.search}`)
  return argv
}

function buildShowArgv(args) {
  const argv = ['show', '--json']
  if (args.runId) argv.push(args.runId)
  return argv
}

function buildBatchArgv(args, fileArg) {
  const argv = ['batch']
  if (args.prompt) argv.push(`--prompt=${args.prompt}`)
  if (args.parallel !== undefined) argv.push(`--parallel=${args.parallel}`)
  if (args.maxCost !== undefined) argv.push(`--max-cost=${args.maxCost}`)
  if (args.maxTotalCost !== undefined) argv.push(`--max-total-cost=${args.maxTotalCost}`)
  if (args.resume) argv.push(`--resume=${args.resume}`)
  if (args.effort) argv.push(`--effort=${args.effort}`)
  if (args.sandbox) argv.push('--sandbox')
  if (args.model) argv.push(`--model=${args.model}`)
  if (args.outputDir) argv.push(`--output-dir=${args.outputDir}`)
  argv.push(args.headless === false ? '--headed' : '--headless')
  argv.push(fileArg)
  return argv
}

export function apply(ctx, config = {}) {
  const pluginConfig = normalizeConfig(config)

  const register = (definition) => {
    ctx.effect(
      () => ctx.tools.register(definition),
      `reverse-api-engineer: register tool ${definition.name}`,
    )
  }

  const wrap = (definition) => {
    try {
      register(definition)
    } catch (error) {
      ctx.logger?.warn?.('reverse-api-engineer: failed to register %s: %s', definition.name, error?.message ?? error)
    }
  }

  const runOpts = (exec, timeoutMs, stdin) => ({
    config: pluginConfig,
    signal: exec?.signal,
    timeoutMs,
    stdin,
  })

  const runSingle = async (command, argv, args, exec, options = {}) => {
    const timeoutMs = clampTimeoutMs(args.timeoutS, pluginConfig.defaultTimeoutMs, MAX_TIMEOUT_MS)
    let res
    try {
      res = await runRae(argv, runOpts(exec, timeoutMs, options.stdin))
    } catch (error) {
      return errorPayload(command, error, { maxOutputChars: pluginConfig.maxOutputChars })
    }
    const out = argv.includes('--json-stream')
      ? finalizeStream(command, res, pluginConfig.maxOutputChars)
      : finalizeSingle(command, res, pluginConfig.maxOutputChars)
    return options.clip ? clipScriptOutput(out, pluginConfig.maxOutputChars) : out
  }

  // -------------------------------------------------------------------------
  // lens_status
  // -------------------------------------------------------------------------
  wrap({
    name: 'lens_status',
    description:
      'Check the reverse-api-engineer (RAE) CLI installation for this plugin: binary path, how it was resolved, version, ' +
      'JSON schema version, available subcommands, RAE data/config location and a safe config summary. ' +
      'Call this first if other lens_* tools fail to start.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        includeRuns: { type: 'boolean', description: 'Also run `list --json` and include run_count.' },
      },
    },
    output: outRender,
    timeoutMs: SHORT_TIMEOUT_MS,
    isConcurrencySafe() { return true },
    async execute(args, exec) {
      const resolved = resolveRaeBinDetailed(pluginConfig)
      const result = {
        installed: false,
        binary: resolved.bin,
        binary_source: resolved.source,
        expected_version: EXPECTED_RAE_VERSION,
        expected_schema_version: EXPECTED_SCHEMA_VERSION,
      }
      try {
        const ver = await runRae(['--version'], runOpts(exec, 15_000))
        const verText = `${ver.stdout}\n${ver.stderr}`
        const m = verText.match(/version\s+([^\s]+)/i)
        result.version = m ? m[1].trim() : verText.trim()
        result.version_exit_code = ver.exitCode
        result.installed = ver.exitCode === 0
        result.version_matches_expected = result.version === EXPECTED_RAE_VERSION
      } catch (error) {
        result.error = error.message
        if (resolved.tried.length) result.searched_dirs = resolved.tried
        return result
      }

      try {
        const schema = await runRae(['--json-schema-version'], runOpts(exec, 15_000))
        const raw = schema.stdout.trim()
        const n = Number.parseInt(raw.replace(/^[^0-9-]+/, ''), 10)
        result.schema_version = Number.isFinite(n) ? n : raw
      } catch (error) {
        result.schema_version_error = error.message
      }

      try {
        const help = await runRae(['--help'], runOpts(exec, 15_000))
        const block = help.stdout.split(/Commands:\s*\r?\n/)[1] ?? ''
        const commands = block
          .split(/\r?\n/)
          .filter((line) => /^\s{2,}[a-z][a-z0-9_-]*\b/.test(line))
          .map((line) => line.trim().split(/\s+/)[0])
        result.commands = commands
        result.missing_commands = EXPECTED_COMMANDS.filter((c) => !commands.includes(c))
      } catch (error) {
        result.commands_error = error.message
      }

      const cfg = readRaeConfig()
      result.home = cfg.home
      result.config_path = cfg.configPath
      result.config_exists = cfg.exists
      if (cfg.error) result.config_error = cfg.error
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

      result.compatible =
        result.installed === true &&
        (result.schema_version === undefined || result.schema_version === EXPECTED_SCHEMA_VERSION) &&
        (!result.missing_commands || result.missing_commands.length === 0)

      if (args.includeRuns) {
        try {
          const list = await runRae(['list', '--json'], runOpts(exec, 20_000))
          const parsed = parseSingleJson(list.stdout)
          if (Array.isArray(parsed.value)) result.run_count = parsed.value.length
          else result.run_count_error = parsed.error ?? 'list did not return a JSON array'
        } catch (error) {
          result.run_count_error = error.message
        }
      }
      return result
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
        prompt: promptProp('Instruction for the agent: what site/API to reverse and what to build.'),
        url: strProp('Optional starting URL.'),
        model: strProp('Optional model override for this run (must be valid for the configured SDK).'),
        outputDir: strProp('Optional output directory for generated artifacts.'),
        headless: { type: 'boolean', description: 'Run the browser headless. Default true (plugin default for DSH); set false to attach to the user\'s Chrome for logged-in sites.' },
        dryRun: { type: 'boolean', description: 'Only validate prompt/url/config/env; do not launch the browser. Emits would_run + checks.' },
        maxCost: { type: 'number', minimum: 0, description: 'Optional max USD spend for this run (claude/opencode SDKs).' },
        effort: strProp('Optional reasoning effort level (low..max, model-dependent).'),
        sandbox: { type: 'boolean', description: 'Sandbox agent commands (claude/opencode only; not supported on Windows).' },
        isolated: { type: 'boolean', description: 'Isolated mode: local model only, nothing executed, no raw capture kept. Also locked on by config/RAE_ISOLATED.' },
        timeoutS: { type: 'number', minimum: 1, description: 'Optional timeout in seconds (default: plugin config, 1800s).' },
        stream: streamProp,
      },
    },
    output: outRender,
    timeoutMs: MAX_TIMEOUT_MS,
    isConcurrencySafe() { return false },
    async execute(args, exec) {
      return runSingle('agent', buildAgentArgv(args), args, exec)
    },
  })

  // -------------------------------------------------------------------------
  // lens_engineer
  // -------------------------------------------------------------------------
  wrap({
    name: 'lens_engineer',
    description:
      'Re-engineer or modify the generated client of an existing reverse-api-engineer run (by run_id). ' +
      'Without fresh=true the prompt is layered on top of the original goal; with fresh=true it replaces the goal and regenerates from the saved HAR. ' +
      'Requires the run to have a HAR (mode auto/agent-browser/manual); chrome-mcp runs have no HAR and will return error_kind "misuse".',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['runId'],
      properties: {
        runId: strProp('Existing run id to engineer.'),
        prompt: strProp('Additional instructions (or replacement goal when fresh=true).'),
        fresh: { type: 'boolean', description: 'Ignore existing scripts and re-engineer from the HAR with prompt as the new goal.' },
        model: strProp('Optional model override.'),
        outputDir: strProp('Optional output directory.'),
        dryRun: { type: 'boolean', description: 'Check that the run can be engineered with this config; does not start a model.' },
        maxCost: { type: 'number', minimum: 0, description: 'Optional max USD spend.' },
        effort: strProp('Optional reasoning effort level (low..max).'),
        sandbox: { type: 'boolean', description: 'Sandbox agent commands (claude/opencode only; not on Windows).' },
        isolated: { type: 'boolean', description: 'Isolated mode (local model only, nothing executed).' },
        timeoutS: { type: 'number', minimum: 1, description: 'Optional timeout in seconds.' },
        stream: streamProp,
      },
    },
    output: outRender,
    timeoutMs: MAX_TIMEOUT_MS,
    isConcurrencySafe() { return false },
    async execute(args, exec) {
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
        timeoutS: { type: 'number', minimum: 1, description: 'Optional timeout in seconds.' },
        stream: streamProp,
      },
    },
    output: outRender,
    timeoutMs: MAX_TIMEOUT_MS,
    isConcurrencySafe() { return false },
    async execute(args, exec) {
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
        timeoutS: { type: 'number', minimum: 1, description: 'Optional timeout in seconds.' },
      },
    },
    output: outRender,
    timeoutMs: MAX_TIMEOUT_MS,
    isConcurrencySafe() { return false },
    async execute(args, exec) {
      return runSingle('check', buildCheckArgv(args), args, exec)
    },
  })

  // -------------------------------------------------------------------------
  // lens_list
  // -------------------------------------------------------------------------
  wrap({
    name: 'lens_list',
    description:
      'List saved reverse-api-engineer runs (newest first can be filtered). Returns runs: [{run_id, prompt, timestamp, model, mode, sdk, cost, script_dir, files, file_count, local_path}] and count.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        search: strProp('Case-insensitive substring filter on the original prompt.'),
        mode: { type: 'string', enum: ['auto', 'manual', 'agent', 'engineer'], description: 'Filter by run mode.' },
        model: strProp('Filter by model name.'),
        limit: { type: 'integer', minimum: 1, description: 'Maximum number of runs to return.' },
        full: { type: 'boolean', description: 'Show all columns (--full).' },
      },
    },
    output: outRender,
    timeoutMs: SHORT_TIMEOUT_MS,
    isConcurrencySafe() { return true },
    async execute(args, exec) {
      let res
      try {
        res = await runRae(buildListArgv(args), runOpts(exec, 20_000))
      } catch (error) {
        return errorPayload('list', error, { maxOutputChars: pluginConfig.maxOutputChars })
      }
      const parsed = parseSingleJson(res.stdout)
      const meta = { command: 'list', exit_code: res.exitCode }
      const stderrTail = res.stderr.trim()
      if (Array.isArray(parsed.value)) {
        return {
          ...meta,
          runs: parsed.value,
          count: parsed.value.length,
          ...(stderrTail ? { stderr_tail: tail(stderrTail, 2000) } : {}),
        }
      }
      const failed = finalizeSingle('list', res, pluginConfig.maxOutputChars)
      return { ...failed, ...meta }
    },
  })

  // -------------------------------------------------------------------------
  // lens_show
  // -------------------------------------------------------------------------
  wrap({
    name: 'lens_show',
    description:
      'Show detailed information about one reverse-api-engineer run (run_id omitted = latest run). ' +
      'Adds url, output_mode, token counts, har_dir/har_dir_exists, har_entries, messages_path, script_dir_exists to the list fields.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        runId: strProp('Run id (or prefix/search term). Omit to show the latest run.'),
      },
    },
    output: outRender,
    timeoutMs: SHORT_TIMEOUT_MS,
    isConcurrencySafe() { return true },
    async execute(args, exec) {
      let res
      try {
        res = await runRae(buildShowArgv(args), runOpts(exec, 20_000))
      } catch (error) {
        return errorPayload('show', error, { maxOutputChars: pluginConfig.maxOutputChars })
      }
      return finalizeSingle('show', res, pluginConfig.maxOutputChars)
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
      'Returns {results: [...], count, summary: {total, ok, failed, not_run, skipped, outcomes, total_cost_usd, ...}, exit_code}.',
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
        prompt: strProp('Default instruction for every site; {url} is replaced by the site URL.'),
        parallel: { type: 'integer', minimum: 1, maximum: 16, description: 'Concurrent runs (default 2).' },
        maxCost: { type: 'number', minimum: 0, description: 'Max USD per run.' },
        maxTotalCost: { type: 'number', minimum: 0, description: 'Max total USD for the batch.' },
        resume: strProp('Path to an earlier batch NDJSON result; sites it succeeded on are skipped.'),
        model: strProp('Optional model override.'),
        outputDir: strProp('Optional output directory.'),
        headless: { type: 'boolean', description: 'Headless browser (default true); false = headed.' },
        effort: strProp('Optional reasoning effort level (low..max).'),
        sandbox: { type: 'boolean', description: 'Sandbox agent commands (not on Windows).' },
        timeoutS: { type: 'number', minimum: 1, description: 'Optional timeout in seconds for the whole batch.' },
      },
    },
    output: outRender,
    timeoutMs: MAX_TIMEOUT_MS,
    isConcurrencySafe() { return false },
    async execute(args, exec) {
      let fileArg = args.file
      let stdin
      if (args.file && args.sites) throw new Error('lens_batch: provide either sites or file, not both')
      if (!args.file && !args.sites) throw new Error('lens_batch: provide sites (array) or file (path)')
      if (args.sites) {
        if (!args.sites.length) throw new Error('lens_batch: sites is empty')
        const lines = args.sites.map((item) => {
          if (typeof item === 'string') return JSON.stringify({ url: item })
          if (item && typeof item === 'object' && typeof item.url === 'string') return JSON.stringify(item)
          throw new Error('lens_batch: each site must be a URL string or an object with a string url')
        })
        stdin = lines.join('\n') + '\n'
        fileArg = '-'
      }
      if (args.parallel !== undefined && (args.parallel < 1 || args.parallel > 16)) {
        throw new Error('lens_batch: parallel must be between 1 and 16')
      }
      const timeoutMs = clampTimeoutMs(args.timeoutS, pluginConfig.defaultTimeoutMs, MAX_TIMEOUT_MS)
      let res
      try {
        res = await runRae(buildBatchArgv(args, fileArg), runOpts(exec, timeoutMs, stdin))
      } catch (error) {
        const payload = errorPayload('batch', error, { maxOutputChars: pluginConfig.maxOutputChars })
        const partial = error && typeof error.partialStdout === 'string' ? error.partialStdout : ''
        if (partial.trim()) {
          const parsedPartial = parseNdjson(partial)
          const partialResults = parsedPartial.events.filter((e) => e && e.event === 'result')
          const partialSummary = parsedPartial.events.find((e) => e && e.event === 'summary')
          if (partialResults.length || partialSummary) {
            delete payload.progress
            delete payload.partial_result
            payload.count = partialResults.length
            payload.results = partialResults
            payload.summary = partialSummary ?? null
            if (parsedPartial.errors.length) payload.parse_errors = parsedPartial.errors.slice(0, 10)
          }
        }
        return payload
      }
      const { events, errors } = parseNdjson(res.stdout)
      const results = events.filter((e) => e && e.event === 'result')
      const summary = events.find((e) => e && e.event === 'summary') ?? null
      const out = {
        command: 'batch',
        exit_code: res.exitCode,
        count: results.length,
        results,
        summary,
      }
      if (errors.length) out.parse_errors = errors.slice(0, 10)
      if (res.truncated) out.stdout_truncated = true
      if (res.stderr.trim()) out.stderr_tail = tail(res.stderr, 4000)
      if (!events.length && res.stdout.trim()) out.stdout_tail = tail(res.stdout, 8000)
      return out
    },
  })

  // -------------------------------------------------------------------------
  // lens_config
  // -------------------------------------------------------------------------
  wrap({
    name: 'lens_config',
    description:
      'Read or update the reverse-api-engineer config file (~/.reverse-api/config.json, or $RAE_HOME/config.json). ' +
      'Use action="get" to inspect; action="set" with a patch object merges keys into the file (e.g. output_language, generate_mcp, generate_cli, agent_provider). ' +
      'Patch values are type-checked against the upstream schema (wrong types are rejected instead of being silently ignored). ' +
      'Note: upstream config has no top-level "mode"/"model"; models are per-SDK keys such as claude_code_model. "isolated" cannot be turned off once on.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['get', 'set'], description: 'get (default) or set.' },
        patch: {
          type: 'object',
          additionalProperties: true,
          description: 'Key/value pairs to merge when action="set". Only known RAE config keys are accepted.',
        },
      },
    },
    output: outRender,
    timeoutMs: SHORT_TIMEOUT_MS,
    isConcurrencySafe(args) { return (args.action ?? 'get') === 'get' },
    async execute(args) {
      const action = args.action ?? 'get'
      const current = readRaeConfig()
      if (action === 'get') {
        return {
          action: 'get',
          config_path: current.configPath,
          home: current.home,
          exists: current.exists,
          config: current.config,
          ...(current.error ? { error: current.error } : {}),
        }
      }
      const patch = args.patch
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new Error('lens_config: action="set" requires a patch object')
      }
      const keys = Object.keys(patch)
      if (!keys.length) throw new Error('lens_config: patch is empty')
      const unknown = keys.filter((k) => !ALLOWED_CONFIG_KEYS.has(k))
      if (unknown.length) {
        throw new Error(`lens_config: unknown keys: ${unknown.join(', ')}. Allowed: ${[...ALLOWED_CONFIG_KEYS].join(', ')}`)
      }
      const badTypes = keys
        .map((key) => ({ key, error: validateConfigValue(key, patch[key]) }))
        .filter((item) => item.error)
      if (badTypes.length) {
        throw new Error(`lens_config: invalid value types: ${badTypes.map((item) => `${item.key} (${item.error})`).join('; ')}`)
      }
      if (current.error) throw new Error(`lens_config: existing config is unreadable, refusing to overwrite: ${current.error}`)
      const merged = { ...current.config, ...patch }
      const { configPath } = writeRaeConfig(merged)
      return {
        action: 'set',
        config_path: configPath,
        written: keys,
        config: merged,
      }
    },
  })

  const resolvedBin = resolveRaeBinDetailed(pluginConfig)
  ctx.logger?.info?.(
    'reverse-api-engineer: 9 lens_* tools registered (raeBin=%s [%s], defaultTimeoutMs=%d)',
    resolvedBin.bin,
    resolvedBin.source,
    pluginConfig.defaultTimeoutMs,
  )
}
