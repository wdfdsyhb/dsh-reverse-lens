#!/usr/bin/env node
// Hermetic fake reverse-api-engineer CLI used by the offline test suite.
// It mimics the parts of RAE 0.19.0 the plugin relies on: top-level probe flags,
// agent/engineer/run/check/list/show JSON shapes, batch NDJSON + exit codes,
// Click-style exit code 2 on misuse, and the whole-batch isolation refusal.
// Prompt / url markers (__hang__, __tree__, __exit2_model__, __big__, ...) trigger
// special scenarios. No network, no Python, no real user data.
import { appendFileSync, readFileSync, existsSync } from 'node:fs'
import { spawn } from 'node:child_process'

const argv = process.argv.slice(2)
const cmd = argv[0]
const rest = argv.slice(1)
const env = process.env

const emit = (line) => process.stdout.write((typeof line === 'string' ? line : JSON.stringify(line)) + '\n')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const flagValue = (name) => {
  const prefix = name + '='
  const hit = rest.find((a) => a.startsWith(prefix))
  return hit === undefined ? undefined : hit.slice(prefix.length)
}
const hasFlag = (name) => rest.includes(name)
const positionalAfterDashDash = () => {
  const idx = rest.indexOf('--')
  return idx === -1 ? [] : rest.slice(idx + 1)
}
const hang = () => new Promise(() => {
  setInterval(() => {}, 1000)
})

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

function maybeSlowProbe() {
  if (env.FAKE_RAE_SLOW_PROBES === '1') return sleep(450)
  return Promise.resolve()
}

if (cmd === '--version') {
  await maybeSlowProbe()
  emit('reverse-api-engineer, version 0.19.0')
  process.exit(0)
}

if (cmd === '--json-schema-version') {
  await maybeSlowProbe()
  if (env.FAKE_RAE_SCHEMA_FAIL === '1') {
    process.stderr.write('schema probe failed: simulated\n')
    process.exit(1)
  }
  emit('1')
  process.exit(0)
}

if (cmd === '--help' || cmd === undefined || cmd === '-h') {
  await maybeSlowProbe()
  process.stdout.write([
    'Usage: reverse-api-engineer [OPTIONS] COMMAND [ARGS]...',
    '',
    '  reverse engineer apis.',
    '',
    'Options:',
    '  --version             Show the version and exit.',
    '  --json-schema-version Print the JSON schema version and exit.',
    '  -h, --help            Show this message and exit.',
    '',
    'Commands:',
    '  agent     Run the autonomous agent on a site.',
    '  batch     Run the agent over many sites.',
    '  check     Re-run a generated client and compare.',
    '  engineer  Re-engineer an existing run.',
    '  list      List saved runs.',
    '  run       Run a generated script.',
    '  show      Show one run.',
    '',
  ].join('\n'))
  process.exit(0)
}

if (cmd === 'agent') {
  const prompt = flagValue('--prompt') ?? ''
  const url = flagValue('--url') ?? null
  const stream = hasFlag('--json-stream')
  const dryRun = hasFlag('--dry-run')
  if (dryRun) {
    emit({
      status: 'ok',
      mode: 'dry-run',
      checks: [{ name: 'prompt', ok: prompt.trim().length > 0 }],
      would_run: {
        headless: hasFlag('--headless'),
        prompt,
        url,
        cwd: process.cwd(),
        argv: rest,
        env_dsh: env.DSH_TEST_SECRET ?? null,
        env_plain: env.FAKE_RAE_PLAIN ?? null,
      },
    })
    process.exit(0)
  }
  if (prompt.includes('__exit2_model__')) {
    process.stderr.write("Usage: reverse-api-engineer agent [OPTIONS]\nTry 'reverse-api-engineer agent -h' for help.\n\nError: Invalid value for '--model': 'gpt-5' is not a valid model.\n")
    process.exit(2)
  }
  if (prompt.includes('__hang__')) {
    emit({ event: 'run_started', run_id: 'fake-hang' })
    emit({ event: 'tool_start', name: 'browser_navigate', input: { url } })
    process.stdout.write('')
    await hang()
  } else if (prompt.includes('__tree__')) {
    // Windows does not automatically kill grandchildren, and a detached grandchild
    // survives even when taskkill targets a root that exited during the grace period.
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      stdio: 'ignore', windowsHide: true, detached: process.platform === 'win32',
    })
    const pidFile = env.FAKE_RAE_PIDFILE
    if (pidFile) appendFileSync(pidFile, String(child.pid) + '\n')
    emit({ event: 'run_started', run_id: 'fake-tree' })
    emit({ event: 'tool_start', name: 'browser_navigate', input: { url } })
    // __drop__ exits the root inside the grace window after a caller abort.
    // Tests may stretch the self-exit delay so a slow forced taskkill cannot
    // race it; default stays 800ms for any caller that does not override it.
    const dropMs = Number(env.FAKE_RAE_DROP_MS) > 0 ? Number(env.FAKE_RAE_DROP_MS) : 800
    if (prompt.includes('__drop__')) setTimeout(() => process.exit(0), dropMs)
    await hang()
  } else if (hasFlag('--json-stream') || stream) {
    emit({ event: 'header', schema_version: 1 })
    emit({ event: 'run_started', run_id: 'fake-run-1' })
    emit({ event: 'tool_start', name: 'browser_navigate', input: { url } })
    emit({ event: 'tool_end', name: 'browser_navigate', ok: true })
    emit({ event: 'thinking', text: 'x'.repeat(600) })
    const report = { outcome: 'ok', endpoints: [{ method: 'GET', path: '/items' }, { method: 'POST', path: '/items' }] }
    if (prompt.includes('__big__')) report.blob = 'x'.repeat(9000)
    emit({
      event: 'result',
      schema_version: 1,
      status: 'ok',
      run_id: 'fake-run-1',
      script_path: '/tmp/fake-run-1/api_client.py',
      har_path: null,
      prompt,
      url,
      report,
      browser: { mode: 'headless', engine: 'fake' },
      warnings: [],
      usage: { input_tokens: 10, output_tokens: 20, raw: { padding: 'y'.repeat(300) } },
      error: null,
      error_kind: null,
    })
    process.exit(0)
  } else {
    emit({ status: 'ok', run_id: 'fake-run-1', script_path: '/tmp/fake-run-1/api_client.py', prompt, url, report: { outcome: 'ok', endpoints: [] } })
    process.exit(0)
  }
}

if (cmd === 'engineer') {
  const ids = positionalAfterDashDash()
  const runId = ids[0] ?? ''
  const stream = hasFlag('--json-stream')
  if (runId === 'r1') {
    const payload = { status: 'ok', run_id: 'r1', script_path: '/tmp/r1/api_client.py', prompt: flagValue('--prompt') ?? null }
    if (stream) emit({ event: 'run_started', run_id: 'r1' })
    emit(stream ? { event: 'result', ...payload } : payload)
    process.exit(0)
  }
  const err = { status: 'error', error_kind: 'misuse', error: 'no HAR for run: ' + runId, run_id: runId }
  emit(stream ? { event: 'result', ...err } : err)
  process.exit(1)
}

if (cmd === 'run') {
  const identifier = positionalAfterDashDash()[0] ?? ''
  const stream = hasFlag('--json-stream')
  if (identifier === '__hang__') {
    emit({ event: 'run_started', run_id: identifier })
    emit({ event: 'tool_start', name: 'run_script' })
    await hang()
  }
  let payload
  if (identifier.includes('missing')) {
    payload = { status: 'error', error_kind: 'misuse', error: 'no script found for run: ' + identifier, run_id: null }
    emit(stream ? { event: 'result', ...payload } : payload)
    process.exit(1)
  }
  if (hasFlag('--ls')) {
    payload = { status: 'ok', run_id: identifier, scripts: ['api_client.py', 'cli.py'] }
  } else {
    payload = {
      status: 'ok', run_id: identifier, script_path: '/tmp/' + identifier + '/api_client.py', returncode: 0,
      stdout: identifier === 'big' ? 'a'.repeat(5000) : 'hello from fake script', stderr: '',
    }
  }
  emit(stream ? { event: 'run_started', run_id: identifier } : payload)
  if (stream) emit({ event: 'result', ...payload })
  process.exit(0)
}

if (cmd === 'check') {
  const identifier = positionalAfterDashDash()[0] ?? ''
  if (identifier.includes('missing')) {
    emit({ status: 'error', error_kind: 'misuse', error: 'no such run: ' + identifier })
    process.exit(2)
  }
  emit({ status: 'ok', run_id: identifier, compared_with: 'prev', count: 2, added: [], removed: [], changed: [], new_items: [], findings: [] })
  process.exit(0)
}

if (cmd === 'list') {
  const limitRaw = flagValue('--limit')
  const limit = limitRaw === undefined ? undefined : Number.parseInt(limitRaw, 10)
  const search = flagValue('--search')
  let runs = []
  for (let i = 0; i < 30; i += 1) {
    runs.push({
      run_id: 'run-' + String(i).padStart(2, '0'),
      prompt: 'fake prompt ' + i,
      timestamp: '2026-12-27T00:00:0' + (i % 10) + 'Z',
      model: 'claude',
      mode: 'agent',
      sdk: 'claude',
      cost: 0.01,
      script_dir: '/tmp/run-' + i,
      files: ['api_client.py'],
      file_count: 1,
      local_path: '/tmp/run-' + i,
    })
  }
  if (search) runs = runs.filter((r) => r.prompt.toLowerCase().includes(search.toLowerCase()))
  // Upstream slices whenever --limit is present, including --limit=0 -> [].
  if (limit !== undefined) runs = runs.slice(0, limit)
  emit(runs)
  process.exit(0)
}

if (cmd === 'show') {
  const runId = positionalAfterDashDash()[0]
  if (!runId) {
    emit({ schema_version: 1, status: 'error', run_id: null, error: 'no runs found', error_kind: 'engine_failure' })
    process.exit(1)
  }
  if (runId === '--help' || runId === '-h') {
    // If '--' was NOT used, Click would have printed help and exited 0; the plugin must pass '--'.
    const idx = rest.indexOf('--')
    if (idx === -1) {
      process.stdout.write('Usage: reverse-api-engineer show [OPTIONS] [RUN_ID]\n')
      process.exit(0)
    }
    emit({ schema_version: 1, status: 'error', error_kind: 'engine_failure', error: 'run not found', run_id: runId })
    process.exit(1)
  }
  if (runId.startsWith('run-') || runId === 'r1') {
    emit({ run_id: runId, prompt: 'fake prompt', timestamp: '2026-12-27T00:00:00Z', model: 'claude', mode: 'agent', sdk: 'claude', cost: 0.01, script_dir: '/tmp/' + runId, files: ['api_client.py'], file_count: 1, local_path: '/tmp/' + runId, url: 'https://example.com', har_dir: null, har_entries: 0 })
    process.exit(0)
  }
  emit({ schema_version: 1, status: 'error', error_kind: 'engine_failure', error: 'run not found', run_id: runId })
  process.exit(1)
}

if (cmd === 'batch') {
  const fileArg = rest[rest.length - 1]
  let text = ''
  if (fileArg === '-') {
    text = await readStdin()
  } else if (fileArg && existsSync(fileArg)) {
    text = readFileSync(fileArg, 'utf8')
  } else {
    process.stderr.write('error: could not open batch file: ' + fileArg + '\n')
    process.exit(2)
  }
  if (env.RAE_ISOLATED === '1') {
    emit({
      event: 'result', schema_version: 1, status: 'error', run_id: null, prompt: null, url: null,
      mode: null, har_path: null, script_path: null, report: null, browser: null, warnings: [], usage: null,
      error: 'isolated: sandbox unavailable on this host', error_kind: 'config_invalid',
    })
    process.exit(1)
  }
  const topPrompt = flagValue('--prompt') ?? ''
  const entries = []
  const rawLines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]
    let entry
    if (line.startsWith('{')) {
      try { entry = JSON.parse(line) } catch { process.stderr.write('error: line ' + (i + 1) + ' is not valid JSON\n'); process.exit(2) }
    } else {
      entry = { url: line }
    }
    const url = typeof entry.url === 'string' ? entry.url.trim() : ''
    if (!url || /\s/.test(url)) { process.stderr.write('error: line ' + (i + 1) + ' has no usable url\n'); process.exit(2) }
    const goal = String(entry.prompt || topPrompt || '').trim()
    if (!goal) { process.stderr.write('error: line ' + (i + 1) + ' has no prompt: give one with --prompt, or in the line\n'); process.exit(2) }
    entries.push({ index: entries.length, input: entry, url, prompt: goal.replace('{url}', url) })
  }
  if (!entries.length) { process.stderr.write('error: the file lists no site\n'); process.exit(2) }

  const full = []
  const allText = topPrompt + ' ' + entries.map((e) => e.prompt + ' ' + e.url).join(' ')
  for (const e of entries) {
    const bad = allText.includes('__partial__') && e.index === entries.length - 1
    const result = {
      event: 'result',
      index: e.index,
      input: e.input,
      outcome: bad ? 'error' : 'ok',
      reason: bad ? 'simulated failure' : null,
      schema_version: 1,
      status: bad ? 'error' : 'ok',
      run_id: 'batch-run-' + e.index,
      prompt: e.prompt,
      url: e.url,
      report: { outcome: bad ? 'error' : 'ok', endpoints: [{ method: 'GET', path: '/a' }, { method: 'POST', path: '/b' }] },
      browser: { mode: 'headless' },
      warnings: [],
      usage: { input_tokens: 1, output_tokens: 2, raw: { padding: 'z'.repeat(500) } },
      error: bad ? 'simulated network failure' : null,
      error_kind: bad ? 'network' : null,
      har_path: null,
      script_path: bad ? null : '/tmp/batch-' + e.index + '/api_client.py',
      cost_usd: 0.01,
      duration_s: 0.2,
      model: 'claude',
      rae_version: '0.19.0',
      output_dir: '/tmp/batch-' + e.index,
      log_path: null,
    }
    full.push(result)
    emit(result)
    if (allText.includes('__batchhang__') && e.index === 0) await hang()
  }
  const ok = full.filter((r) => r.status === 'ok').length
  const failed = full.length - ok
  emit({
    event: 'summary',
    schema_version: 1,
    status: failed ? 'error' : 'ok',
    total: full.length,
    ok,
    failed,
    not_run: 0,
    skipped: 0,
    outcomes: failed ? { ok, error: failed } : { ok },
    with_warnings: 0,
    total_cost_usd: 0.01 * full.length,
    interrupted: false,
    results_path: '/tmp/results.jsonl',
  })
  process.exit(failed ? 1 : 0)
}

process.stderr.write('Error: No such command: ' + String(cmd) + '\n')
process.exit(2)
