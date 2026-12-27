// Integration tests for the DSH plugin entry: loads index.js with a stub Cordis context
// and drives the registered tools against the real reverse-api-engineer CLI.
// Run: node test/run-tests.mjs  (set RAE_TEST_BIN to override the CLI path)
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import * as plugin from '../index.js'
import {
  clampTimeoutMs,
  clipScriptOutput,
  configTypeIssues,
  errorPayload,
  finalizeSingle,
  finalizeStream,
  parseNdjson,
  parseSingleJson,
  parseStream,
  resolveRaeBin,
  resolveRaeBinDetailed,
  runProcess,
  runRae,
  tail,
  validateConfigValue,
} from '../lib/rae.js'

const RAE_BIN = process.env.RAE_TEST_BIN
  || 'D:/Users/ASUS/Documents/deepseek-harness/external-tools/rae-venv/Scripts/reverse-api-engineer.exe'

const tools = new Map()
let effects = 0
const ctx = {
  effect(fn) { effects += 1; return fn() },
  tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name) } },
  logger: { info() {}, warn: (...a) => console.warn('[warn]', ...a) },
}

plugin.apply(ctx, { raeBin: RAE_BIN, defaultTimeoutMs: 60_000, maxOutputChars: 20_000 })

const exec = { signal: new AbortController().signal, callId: 'test' }
const call = async (name, args = {}) => {
  const def = tools.get(name)
  assert.ok(def, `tool ${name} registered`)
  const value = await def.execute(args, exec)
  const rendered = def.output.render(args, value)
  assert.ok(Array.isArray(rendered) && rendered[0]?.type === 'text' && typeof rendered[0].text === 'string')
  return { value, text: rendered[0].text }
}

let passed = 0
const test = async (label, fn) => {
  try {
    await fn()
    passed += 1
    console.log(`ok - ${label}`)
  } catch (error) {
    console.error(`FAIL - ${label}`)
    console.error(error)
    process.exitCode = 1
  }
}

const EXPECTED = ['lens_agent', 'lens_batch', 'lens_check', 'lens_config', 'lens_engineer', 'lens_list', 'lens_run', 'lens_show', 'lens_status']

await test('registers all 9 lens_* tools with valid definitions', async () => {
  assert.deepEqual([...tools.keys()].sort(), EXPECTED.slice().sort())
  assert.equal(effects, EXPECTED.length)
  for (const def of tools.values()) {
    assert.equal(typeof def.description, 'string')
    assert.equal(def.parameters.type, 'object')
    assert.equal(typeof def.parameters.properties, 'object')
    assert.equal(def.output.schema.type, 'object')
    assert.equal(typeof def.output.render, 'function')
    assert.ok(Number.isFinite(def.timeoutMs) && def.timeoutMs > 0)
    assert.equal(typeof def.execute, 'function')
  }
})

await test('lens_status reports installed CLI, schema, commands, config', async () => {
  const { value, text } = await call('lens_status', { includeRuns: true })
  assert.equal(value.installed, true, JSON.stringify(value))
  assert.equal(value.version, '0.19.0')
  assert.equal(value.schema_version, 1)
  assert.deepEqual(value.missing_commands, [])
  assert.ok(value.commands.includes('batch') && value.commands.includes('check'))
  assert.equal(value.compatible, true)
  assert.equal(value.binary_source, 'config')
  assert.equal(value.version_matches_expected, true)
  assert.equal(typeof value.run_count, 'number')
  assert.match(text, /"installed": true/)
})

await test('lens_agent dryRun validates config and returns manifest', async () => {
  const { value } = await call('lens_agent', { prompt: 'test', url: 'https://example.com', dryRun: true })
  assert.equal(value.command, 'agent')
  assert.equal(value.mode, 'dry-run')
  assert.ok(Array.isArray(value.checks) && value.checks.length > 0, JSON.stringify(value))
  assert.ok(value.would_run && value.would_run.headless === true, JSON.stringify(value.would_run))
  assert.equal(value.exit_code, 0)
})

await test('lens_list returns runs array and count', async () => {
  const { value, text } = await call('lens_list', {})
  assert.ok(Array.isArray(value.runs), JSON.stringify(value))
  assert.equal(value.count, value.runs.length)
  assert.equal(value.exit_code, 0)
  const parsed = JSON.parse(text)
  assert.ok(Array.isArray(parsed.runs))
})

await test('lens_show without history returns structured error, not a throw', async () => {
  const { value } = await call('lens_show', {})
  assert.equal(value.command, 'show')
  assert.ok('exit_code' in value)
  if (value.exit_code !== 0) assert.equal(value.status, 'error')
  else assert.ok(typeof value.run_id === 'string')
})

await test('lens_run for a missing identifier returns structured error payload', async () => {
  const { value } = await call('lens_run', { identifier: 'definitely-no-such-run-xyz', file: 'api_client.py' })
  assert.equal(value.command, 'run')
  assert.equal(value.status, 'error')
  assert.ok(value.exit_code !== 0)
})

await test('lens_check for a missing identifier returns structured error payload', async () => {
  const { value } = await call('lens_check', { identifier: 'definitely-no-such-run-xyz' })
  assert.equal(value.command, 'check')
  assert.notEqual(value.exit_code, 0)
  assert.ok(value.status === 'error' || value.status === 'failed' || value.parse_error)
})

await test('lens_engineer for a missing run returns structured error payload', async () => {
  const { value } = await call('lens_engineer', { runId: 'definitely-no-such-run-xyz' })
  assert.equal(value.command, 'engineer')
  assert.equal(value.status, 'error')
  assert.ok(value.exit_code !== 0)
})

await test('lens_config get/set round-trip in an isolated RAE_HOME', async () => {
  const savedHome = process.env.RAE_HOME
  const dir = mkdtempSync(path.join(tmpdir(), 'rae-test-'))
  process.env.RAE_HOME = dir
  try {
    const initial = await call('lens_config', { action: 'get' })
    assert.equal(initial.value.exists, false)

    const set1 = await call('lens_config', { action: 'set', patch: { output_language: 'python', generate_mcp: true } })
    assert.deepEqual(set1.value.written.sort(), ['generate_mcp', 'output_language'])
    assert.ok(existsSync(initial.value.config_path))
    const onDisk = JSON.parse(readFileSync(initial.value.config_path, 'utf8'))
    assert.equal(onDisk.output_language, 'python')
    assert.equal(onDisk.generate_mcp, true)

    const set2 = await call('lens_config', { action: 'set', patch: { generate_mcp: false } })
    assert.equal(set2.value.config.generate_mcp, false)
    assert.equal(set2.value.config.output_language, 'python')

    await assert.rejects(() => call('lens_config', { action: 'set', patch: { not_a_key: 1 } }), /unknown keys/)
    await assert.rejects(() => call('lens_config', { action: 'set', patch: { generate_mcp: 'yes' } }), /invalid value types.*generate_mcp/)
    await assert.rejects(() => call('lens_config', { action: 'set', patch: { output_language: null } }), /invalid value types.*output_language/)
    await assert.rejects(() => call('lens_config', { action: 'set', patch: { hermes_max_turns: 1.5 } }), /invalid value types.*hermes_max_turns/)
    const nullable = await call('lens_config', { action: 'set', patch: { hermes_max_turns: null, cursor_setting_sources: ['user'], claude_setting_sources: [], sandbox: false } })
    assert.equal(nullable.value.config.hermes_max_turns, null)
    assert.deepEqual(nullable.value.config.cursor_setting_sources, ['user'])
  } finally {
    if (savedHome === undefined) delete process.env.RAE_HOME
    else process.env.RAE_HOME = savedHome
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('validateConfigValue and configTypeIssues flag wrong-typed RAE settings', async () => {
  assert.equal(validateConfigValue('output_language', 'python'), null)
  assert.match(validateConfigValue('output_language', 3), /expected a string/)
  assert.match(validateConfigValue('generate_mcp', 1), /expected a boolean/)
  assert.equal(validateConfigValue('output_dir', null), null)
  assert.equal(validateConfigValue('copilot_silence_limit', 30.5), null)
  assert.match(validateConfigValue('copilot_silence_limit', '30'), /finite number/)
  assert.equal(validateConfigValue('hermes_max_turns', 4), null)
  assert.match(validateConfigValue('hermes_max_turns', 2.5), /integer/)
  assert.match(validateConfigValue('allowed_origins', 'https://example.com'), /expected an array/)
  assert.equal(validateConfigValue('unknown_future_key', 123), null)
  assert.deepEqual(configTypeIssues({ output_language: 'go', generate_cli: 'yes', legacy_key: 1 }), [
    { key: 'generate_cli', error: 'expected a boolean' },
  ])

  const savedHome = process.env.RAE_HOME
  const dir = mkdtempSync(path.join(tmpdir(), 'rae-test-badcfg-'))
  process.env.RAE_HOME = dir
  try {
    writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ generate_mcp: 'yes', output_language: 123 }))
    const { value } = await call('lens_status', {})
    assert.equal(value.installed, true)
    assert.deepEqual(value.config_warnings.map((w) => w.key).sort(), ['generate_mcp', 'output_language'])
  } finally {
    if (savedHome === undefined) delete process.env.RAE_HOME
    else process.env.RAE_HOME = savedHome
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('lens_batch rejects invalid input before spawning', async () => {
  await assert.rejects(() => call('lens_batch', {}), /provide sites/)
  await assert.rejects(() => call('lens_batch', { sites: [], file: 'x.txt' }), /not both/)
  await assert.rejects(() => call('lens_batch', { sites: [] }), /empty/)
  await assert.rejects(() => call('lens_batch', { sites: [{ nope: 1 }] }), /string url/)
})

await test('parseNdjson splits batch events and isolates bad lines', async () => {
  const out = '{"event":"result","index":0,"outcome":"ok"}\nnot-json\n{"event":"summary","total":1}\n'
  const { events, errors } = parseNdjson(out)
  assert.equal(events.length, 2)
  assert.equal(events[0].event, 'result')
  assert.equal(events[1].total, 1)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].line, 2)
})

await test('parseSingleJson and resolveRaeBin edge cases', async () => {
  assert.deepEqual(parseSingleJson('[]').value, [])
  assert.equal(parseSingleJson('').error, 'stdout was empty')
  assert.equal(parseSingleJson('not json').error.startsWith('stdout is not valid JSON'), true)
  assert.equal(resolveRaeBin({ raeBin: '' }, {}), 'reverse-api-engineer')
  assert.equal(resolveRaeBin({}, { RAE_BIN: '/x/y' }), '/x/y')
})

await test('resolveRaeBinDetailed: explicit config > RAE_BIN > auto-discovery', async () => {
  const env = { RAE_BIN: '/from/env', PATH: '' }
  const fromConfig = resolveRaeBinDetailed({ raeBin: '/from/config' }, env)
  assert.equal(fromConfig.bin, '/from/config')
  assert.equal(fromConfig.source, 'config')
  const fromEnv = resolveRaeBinDetailed({ raeBin: 'reverse-api-engineer' }, env)
  assert.equal(fromEnv.bin, '/from/env')
  assert.equal(fromEnv.source, 'env')

  const dir = mkdtempSync(path.join(tmpdir(), 'rae-lens-'))
  try {
    const exeName = process.platform === 'win32' ? 'reverse-api-engineer.exe' : 'reverse-api-engineer'
    const binDir = path.join(dir, '.local', 'bin')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(path.join(binDir, exeName), '')
    const cleanEnv = {
      USERPROFILE: dir, HOME: dir,
      APPDATA: path.join(dir, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(dir, 'AppData', 'Local'),
      PATH: '', Path: '', RAE_BIN: '', UV_TOOL_DIR: '', UV_TOOL_BIN_DIR: '', PIPX_BIN_DIR: '', RAE_VENV: '',
    }
    const auto = resolveRaeBinDetailed({}, cleanEnv)
    assert.equal(auto.source, 'auto')
    assert.equal(path.resolve(auto.bin), path.resolve(path.join(binDir, exeName)))
    assert.ok(auto.tried.some((d) => path.resolve(d) === path.resolve(binDir)))

    const venv = path.join(dir, 'custom-venv')
    const venvBin = path.join(venv, process.platform === 'win32' ? 'Scripts' : 'bin')
    mkdirSync(venvBin, { recursive: true })
    writeFileSync(path.join(venvBin, exeName), '')
    const viaVenv = resolveRaeBinDetailed({}, { ...cleanEnv, RAE_VENV: venv })
    assert.equal(path.resolve(viaVenv.bin), path.resolve(path.join(venvBin, exeName)))

    const emptyHome = path.join(dir, 'nobody')
    const fallback = resolveRaeBinDetailed({}, {
      ...cleanEnv,
      USERPROFILE: emptyHome, HOME: emptyHome, APPDATA: emptyHome, LOCALAPPDATA: emptyHome,
    })
    assert.equal(fallback.bin, 'reverse-api-engineer')
    assert.equal(fallback.source, 'fallback')
    assert.ok(fallback.tried.length > 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('runProcess passes stdin, captures stdout/stderr and exit code', async () => {
  const script = 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{process.stdout.write("got:"+s);process.stderr.write("oops");process.exit(3)})'
  const res = await runProcess(process.execPath, ['-e', script], { stdin: 'hello', timeoutMs: 10_000 })
  assert.equal(res.exitCode, 3)
  assert.equal(res.stdout, 'got:hello')
  assert.equal(res.stderr, 'oops')
  assert.equal(res.truncated, false)
})

await test('runProcess caps output and marks truncation', async () => {
  const res = await runProcess(process.execPath, ['-e', 'process.stdout.write("x".repeat(5000));process.stderr.write("e".repeat(500))'], { maxOutputChars: 1000, timeoutMs: 10_000 })
  assert.equal(res.truncated, true)
  assert.equal(res.stdout.length, 1000)
  assert.equal(res.stderr.length, 500)
})

await test('runProcess keeps head and tail of long NDJSON streams', async () => {
  const script = 'const out=[];for(let i=0;i<200;i++)out.push(JSON.stringify({event:"progress",i,pad:"x".repeat(20)}));out.push(JSON.stringify({event:"result",status:"ok",run_id:"r1"}));process.stdout.write(out.join("\\n")+"\\n")'
  const res = await runProcess(process.execPath, ['-e', script], { maxOutputChars: 600, timeoutMs: 10_000 })
  assert.equal(res.truncated, true)
  assert.ok(res.stdout.length <= 600)
  const parsed = parseStream(res.stdout)
  assert.equal(parsed.errors.length, 0)
  assert.equal(parsed.final.status, 'ok')
  assert.equal(parsed.final.run_id, 'r1')
  assert.ok(parsed.progress.length > 0)
  assert.ok(parsed.progress.length < 200)
})

await test('runProcess preserves multi-byte UTF-8 across large output chunks', async () => {
  const script = 'process.stdout.write("汉".repeat(50000))'
  const res = await runProcess(process.execPath, ['-e', script], { maxOutputChars: 4000, timeoutMs: 10_000 })
  assert.equal(res.truncated, true)
  assert.equal(res.stdout.includes('\uFFFD'), false)
  assert.equal(res.stdout.length, 4000)
  assert.ok(res.stdout.startsWith('汉'))
  assert.ok(res.stdout.endsWith('汉'))
})

await test('runProcess kills a hung child on timeout and preserves partial stdout', async () => {
  const started = Date.now()
  let caught
  try {
    await runProcess(process.execPath, ['-e', 'process.stdout.write("partial");setInterval(()=>{},1000)'], { timeoutMs: 600 })
  } catch (error) {
    caught = error
  }
  assert.ok(caught, 'expected timeout rejection')
  assert.equal(caught.code, 'ETIMEDOUT')
  assert.equal(caught.timeoutMs, 600)
  assert.equal(caught.partialStdout, 'partial')
  assert.ok(Date.now() - started < 8000)
})

await test('runProcess aborts a running child and honours pre-aborted signals', async () => {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error('cancelled-by-test')), 150)
  let caught
  try {
    await runProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: ac.signal, timeoutMs: 10_000 })
  } catch (error) {
    caught = error
  }
  clearTimeout(timer)
  assert.ok(caught)
  assert.equal(caught.code, 'ABORTED')
  assert.match(caught.message, /cancelled-by-test/)

  const pre = new AbortController()
  pre.abort()
  await assert.rejects(
    () => runProcess(process.execPath, ['-e', '1'], { signal: pre.signal }),
    (error) => error.code === 'ABORTED',
  )
})

await test('runRae reports a helpful error for a missing binary', async () => {
  const missing = path.join(tmpdir(), 'rae-lens-no-such-binary-' + Date.now() + '.exe')
  let caught
  try {
    await runRae(['--version'], { config: { raeBin: missing }, timeoutMs: 5000 })
  } catch (error) {
    caught = error
  }
  assert.ok(caught)
  assert.equal(caught.code, 'ENOENT')
  assert.match(caught.message, /reverse-api-engineer binary not found/)
})

await test('finalizeSingle and clipScriptOutput shape results', async () => {
  const ok = finalizeSingle('agent', { exitCode: 0, stdout: '{"status":"ok","run_id":"r1"}', stderr: 'warn\n', truncated: false }, 20000)
  assert.equal(ok.status, 'ok')
  assert.equal(ok.command, 'agent')
  assert.equal(ok.exit_code, 0)
  assert.equal(ok.stderr_tail, 'warn')
  const arr = finalizeSingle('x', { exitCode: 0, stdout: '[1,2]', stderr: '', truncated: false }, 20000)
  assert.deepEqual(arr.items, [1, 2])
  assert.equal(arr.count, 2)
  const bad = finalizeSingle('x', { exitCode: 1, stdout: 'not-json', stderr: '', truncated: false }, 20000)
  assert.equal(bad.status, 'error')
  assert.equal(bad.exit_code, 1)
  assert.ok(bad.parse_error)
  assert.equal(bad.stdout_tail, 'not-json')
  const long = clipScriptOutput({ status: 'ok', stdout: 'a'.repeat(500), stderr: 'short' }, 100)
  assert.equal(long.stdout_truncated, true)
  assert.equal(long.stdout_chars, 500)
  assert.ok(long.stdout.endsWith('a'.repeat(100)))
  assert.equal(long.stderr, 'short')
})

await test('finalizeStream keeps final payload and summarizes progress', async () => {
  const stdout = [
    JSON.stringify({ event: 'run_started', run_id: 'r1' }),
    JSON.stringify({ event: 'tool_start', name: 'browser_navigate', input: { url: 'https://example.com' } }),
    'garbage',
    JSON.stringify({ event: 'thinking', text: 'x'.repeat(1000) }),
    JSON.stringify({ event: 'result', schema_version: 1, status: 'ok', run_id: 'r1', script_path: '/tmp/a.py' }),
  ].join('\n') + '\n'
  const parsed = parseStream(stdout)
  assert.equal(parsed.final.status, 'ok')
  assert.equal(parsed.progress.length, 3)
  assert.equal(parsed.errors.length, 1)
  const out = finalizeStream('agent', { exitCode: 0, stdout, stderr: '', truncated: false }, 20000)
  assert.equal(out.status, 'ok')
  assert.equal(out.run_id, 'r1')
  assert.equal(out.command, 'agent')
  assert.equal(out.exit_code, 0)
  assert.equal('event' in out, false)
  assert.equal(out.progress.event_count, 3)
  assert.equal(out.progress.counts.tool_start, 1)
  assert.equal(out.stream_parse_errors.length, 1)
  assert.ok(out.progress.recent_events.length <= 8)
  assert.ok(out.progress.recent_events[2].text.length <= 450)

  const dry = finalizeStream('agent', { exitCode: 0, stdout: '{"status":"ok","mode":"dry-run"}', stderr: '', truncated: false }, 20000)
  assert.equal(dry.status, 'ok')
  assert.equal(dry.mode, 'dry-run')
  assert.equal(dry.progress, undefined)

  const inc = finalizeStream('agent', { exitCode: 1, stdout: '{"event":"tool_start","name":"browser_navigate"}\n', stderr: 'boom', truncated: false }, 20000)
  assert.equal(inc.status, 'error')
  assert.equal(inc.error_kind, 'stream_incomplete')
  assert.equal(inc.progress.event_count, 1)
  assert.equal(inc.stderr_tail, 'boom')
})

await test('errorPayload maps timeout, abort and missing binary; progress survives timeout', async () => {
  const timeout = new Error('command timed out after 100 ms')
  timeout.code = 'ETIMEDOUT'
  timeout.partialStdout = '{"event":"tool_start","name":"browser_navigate"}\n'
  const p = errorPayload('agent', timeout)
  assert.equal(p.status, 'error')
  assert.equal(p.error_kind, 'timeout')
  assert.equal(p.progress.event_count, 1)
  assert.equal(p.progress.counts.tool_start, 1)
  const withFinal = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })
  withFinal.partialStdout = '{"event":"run_started","run_id":"r1"}\n{"event":"result","status":"ok","run_id":"r1"}\n'
  const pf = errorPayload('agent', withFinal)
  assert.equal(pf.error_kind, 'timeout')
  assert.equal(pf.progress.event_count, 1)
  assert.equal(pf.partial_result.status, 'ok')
  assert.equal(pf.partial_result.event, undefined)
  const raw = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT', partialStdout: 'not json yet' })
  const pr = errorPayload('agent', raw)
  assert.equal(pr.progress, undefined)
  assert.ok(pr.stdout_tail.includes('not json yet'))
  const aborted = errorPayload('run', Object.assign(new Error('cancelled'), { code: 'ABORTED' }))
  assert.equal(aborted.error_kind, 'aborted')
  const missing = errorPayload('status', Object.assign(new Error('not found'), { code: 'ENOENT' }))
  assert.equal(missing.error_kind, 'binary_not_found')
  assert.equal(clampTimeoutMs(undefined, 1_800_000, 7_200_000), 1_800_000)
  assert.equal(clampTimeoutMs(1, 1_800_000, 7_200_000), 1000)
  assert.equal(clampTimeoutMs(999999, 1_800_000, 7_200_000), 7_200_000)
  assert.equal(clampTimeoutMs(-5, 1_800_000, 7_200_000), 1_800_000)
  assert.ok(tail('abcdef', 3).endsWith('def'))
  assert.equal(tail('abc', 3), 'abc')
})

await test('tools return structured binary_not_found instead of throwing', async () => {
  const tools2 = new Map()
  const ctx2 = {
    effect(fn) { return fn() },
    tools: { register(def) { tools2.set(def.name, def); return () => tools2.delete(def.name) } },
    logger: { info() {}, warn() {} },
  }
  const missing = path.join(tmpdir(), 'rae-lens-missing-' + Date.now() + '.exe')
  plugin.apply(ctx2, { raeBin: missing, defaultTimeoutMs: 5000, maxOutputChars: 20_000 })
  const exec2 = { signal: new AbortController().signal, callId: 'test-missing' }
  const run = async (name, args = {}) => tools2.get(name).execute(args, exec2)

  const status = await run('lens_status', {})
  assert.equal(status.installed, false)
  assert.equal(status.binary_source, 'config')
  assert.match(status.error, /binary not found/)

  for (const [name, args, command] of [
    ['lens_agent', { prompt: 'x', timeoutS: 2 }, 'agent'],
    ['lens_engineer', { runId: 'r1', timeoutS: 2 }, 'engineer'],
    ['lens_run', { identifier: 'r1', timeoutS: 2 }, 'run'],
    ['lens_check', { identifier: 'r1', timeoutS: 2 }, 'check'],
    ['lens_list', {}, 'list'],
    ['lens_show', {}, 'show'],
    ['lens_batch', { sites: ['https://example.com'], timeoutS: 2 }, 'batch'],
  ]) {
    const value = await run(name, args)
    assert.equal(value.status, 'error', name + ': ' + JSON.stringify(value))
    assert.equal(value.error_kind, 'binary_not_found', name + ': ' + JSON.stringify(value))
    assert.equal(value.command, command, name)
  }
})

console.log(`\n${passed} passed, exitCode=${process.exitCode ?? 0}`)
