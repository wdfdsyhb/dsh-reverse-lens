#!/usr/bin/env node
// Optional real-RAE integration smoke test (no network, no model calls).
// Usage: RAE_TEST_BIN=/path/to/reverse-api-engineer npm run test:integration
// Without an installed RAE it prints SKIP and exits 0, so CI can stay hermetic.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { resolveRaeBinDetailed } from '../lib/rae.js'

const explicit = typeof process.env.RAE_TEST_BIN === 'string' && process.env.RAE_TEST_BIN.trim()
  ? process.env.RAE_TEST_BIN.trim()
  : ''
let bin = explicit
if (!bin) {
  try {
    const resolved = resolveRaeBinDetailed({}, process.env)
    if (resolved && resolved.bin && existsSync(resolved.bin)) bin = resolved.bin
  } catch { /* resolver failure means unavailable -> skip */ }
}
if (!bin || !existsSync(bin)) {
  if (explicit) {
    console.error('RAE_TEST_BIN does not exist: ' + explicit)
    process.exit(1)
  }
  console.log('SKIP real RAE integration: reverse-api-engineer not found (set RAE_TEST_BIN to run it)')
  process.exit(0)
}

const home = mkdtempSync(path.join(tmpdir(), 'rae-reverse-lens-it-'))
const oldHome = process.env.RAE_HOME
process.env.RAE_HOME = home
const tools = new Map()
const disposers = []
const logs = []
const ctx = {
  logger: { info: (...args) => logs.push(args), warn: (...args) => logs.push(args) },
  effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
  tools: { register(def) { tools.set(def.name, def); return () => { tools.delete(def.name) } } },
}
let failed = 0
function pass(label) { console.log('PASS ' + label) }
function check(label, fn) {
  try { const r = fn(); if (r && typeof r.then === 'function') return r.then(() => pass(label), (e) => { failed += 1; console.error('FAIL ' + label + ': ' + (e && e.message || e)) }) ; pass(label) } catch (e) { failed += 1; console.error('FAIL ' + label + ': ' + (e && e.message || e)) }
}
const call = (name, args = {}) => tools.get(name).execute(args, { signal: new AbortController().signal })

try {
  apply(ctx, { raeBin: bin, raeArgs: [], graceMs: 500, batchGraceMs: 1500, forceWaitMs: 5000, maxOutputChars: 2000, maxResultChars: 60000 })
  assert.equal(tools.size, 9, 'nine lens_* tools registered')

  const status = await call('lens_status', {})
  await check('lens_status probes a real RAE without network or model calls', () => {
    assert.equal(status.installed, true, JSON.stringify(status).slice(0, 500))
    assert.equal(status.compatible, true, JSON.stringify(status).slice(0, 500))
    assert.equal(typeof status.version, 'string')
    assert.ok(Array.isArray(status.commands) && status.commands.includes('agent') && status.commands.includes('batch'))
    assert.equal(status.schema_version, 1)
  })
  const warm = await call('lens_status', {})
  await check('lens_status reuses cached probes', () => assert.equal(warm.probe_cached, true))

  const list = await call('lens_list', {})
  await check('lens_list on an empty RAE_HOME', () => {
    assert.equal(list.status, undefined, JSON.stringify(list).slice(0, 500))
    assert.ok(Array.isArray(list.runs))
    assert.equal(list.count, 0)
    assert.equal(list.limit_defaulted, true)
    assert.equal(list.limit_applied, 20)
  })

  const missing = await call('lens_show', { runId: '__reverse_lens_missing__' })
  await check('lens_show passes -- and surfaces upstream engine_failure', () => {
    assert.equal(missing.status, 'error', JSON.stringify(missing).slice(0, 500))
    assert.equal(missing.error_kind, 'engine_failure', JSON.stringify(missing).slice(0, 500))
    assert.equal(missing.run_id, '__reverse_lens_missing__')
    assert.equal(missing.error, 'run not found')
  })

  const before = await call('lens_config', {})
  await check('lens_config reads the temporary RAE_HOME', () => {
    assert.equal(before.config_path, path.join(home, 'config.json'))
    assert.equal(before.exists, false)
    assert.deepEqual(before.config, {})
  })
  const set = await call('lens_config', { action: 'set', patch: { generate_cli: false, output_language: 'typescript' } })
  await check('lens_config writes whitelisted keys to the temporary RAE_HOME', () => {
    assert.equal(set.status, undefined, JSON.stringify(set).slice(0, 500))
    assert.deepEqual(set.written, ['generate_cli', 'output_language'])
    const onDisk = JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8'))
    assert.equal(onDisk.generate_cli, false)
    assert.equal(onDisk.output_language, 'typescript')
  })
  const after = await call('lens_config', {})
  await check('lens_config round-trips the saved values', () => {
    assert.equal(after.exists, true)
    assert.equal(after.config.generate_cli, false)
    assert.equal(after.config.output_language, 'typescript')
    assert.deepEqual([...after.policy_keys_readonly].sort(), ['allowed_origins', 'isolated', 'isolated_model', 'sandbox'])
  })
  const denied = await call('lens_config', { action: 'set', patch: { isolated: true } })
  await check('lens_config policy keys stay read-only on a real config file', () => {
    assert.equal(denied.status, 'error')
    assert.equal(denied.error_kind, 'misuse')
    const onDisk = JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8'))
    assert.equal('isolated' in onDisk, false)
  })

  const dry = await call('lens_agent', { prompt: 'integration dry run', url: 'https://example.com', dryRun: true, cwd: home })
  await check('lens_agent --dry-run validates arguments offline', () => {
    assert.equal(dry.status, 'ok', JSON.stringify(dry).slice(0, 1200))
    assert.equal(dry.mode, 'dry-run')
    assert.equal(dry.command, 'agent')
    assert.equal(dry.exit_code, 0)
    assert.ok(Array.isArray(dry.checks) && dry.checks.length > 0)
  })
} catch (error) {
  failed += 1
  console.error('FAIL integration setup: ' + (error && error.stack || error))
} finally {
  for (const dispose of disposers.reverse()) { try { dispose() } catch { /* ignore */ } }
  if (oldHome === undefined) delete process.env.RAE_HOME; else process.env.RAE_HOME = oldHome
  try { rmSync(home, { recursive: true, force: true }) } catch { /* best effort temp cleanup */ }
}
if (failed) { console.error('integration failures: ' + failed); process.exit(1) }
console.log('real RAE integration smoke passed')
