// Integration tests for the DSH plugin entry: loads index.js with a stub Cordis context
// and drives the registered tools against the real reverse-api-engineer CLI.
// Run: node test/run-tests.mjs  (set RAE_TEST_BIN to override the CLI path)
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import * as plugin from '../index.js'
import { parseNdjson, parseSingleJson, resolveRaeBin } from '../lib/rae.js'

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

console.log(`\n${passed} passed, exitCode=${process.exitCode ?? 0}`)
