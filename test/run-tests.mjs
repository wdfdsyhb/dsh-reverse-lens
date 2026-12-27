// Offline hermetic test suite for dsh-reverse-lens.
// Uses test/fake-rae.mjs (Node only) instead of the real reverse-api-engineer CLI:
// no network, no Python, no model calls, no user home writes.
import assert from 'node:assert/strict'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import * as rae from '../lib/rae.js'
import { createTerminator } from '../lib/terminator.js'
import * as plugin from '../index.js'
const { apply } = plugin

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FAKE = path.join(HERE, 'fake-rae.mjs')
const ROOT = mkdtempSync(path.join(tmpdir(), 'rl-hermetic-'))
const WIN = process.platform === 'win32'
let serial = 0
const tmp = (label) => {
  const dir = path.join(ROOT, label + '-' + (serial++))
  mkdirSync(dir, { recursive: true })
  return dir
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const withTimeout = (promise, ms, label) => {
  let timer
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('test guard timed out waiting for ' + label)), ms)
    if (timer.unref) timer.unref()
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}
const ENV_KEYS = ['RAE_HOME', 'DSH_TEST_SECRET', 'FAKE_RAE_PLAIN', 'RAE_ISOLATED', 'FAKE_RAE_PIDFILE', 'FAKE_RAE_DROP_MS']
const savedEnv = {}
for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
async function withEnv(vars, fn) {
  const saved = {}
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key]
    if (vars[key] === undefined) delete process.env[key]
    else process.env[key] = vars[key]
  }
  try { return await fn() } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

function makeHarness(configExtra = {}) {
  const config = {
    raeBin: process.execPath,
    raeArgs: [FAKE],
    graceMs: 150,
    batchGraceMs: 150,
    forceWaitMs: 12000,
    maxOutputChars: 1000,
    maxResultChars: 60000,
    ...configExtra,
  }
  const tools = new Map()
  const disposers = []
  const logs = []
  const ctx = {
    logger: {
      info: (...args) => logs.push(args),
      warn: (...args) => logs.push(['WARN', ...args]),
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => { tools.delete(definition.name) }
      },
    },
  }
  apply(ctx, config)
  const call = async (name, args, exec) => {
    const def = tools.get(name)
    assert.ok(def, 'tool not registered: ' + name)
    return await def.execute(args, exec ?? { signal: new AbortController().signal })
  }
  const dispose = () => {
    while (disposers.length) {
      const fn = disposers.pop()
      try { fn() } catch { /* ignore */ }
    }
  }
  return { tools, call, dispose, logs, config }
}

const tests = []
const test = (name, fn, opts = {}) => tests.push({ name, fn, skip: Boolean(opts.skip) })

// Probe symlink creation once. An unavailable capability is a SKIP, never a pass:
// previously an EBADF from the runtime escaped while other failures were swallowed.
function probeSymlinkSupport() {
  const dir = tmp('symlink-probe')
  const real = path.join(dir, 'real.txt')
  const link = path.join(dir, 'link.txt')
  try {
    writeFileSync(real, 'probe', 'utf8')
    symlinkSync(real, link, 'file')
    return lstatSync(link).isSymbolicLink() && readFileSync(link, 'utf8') === 'probe'
  } catch {
    return false
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* best effort */ }
  }
}
const SYMLINK_OK = probeSymlinkSupport()

// ---------------------------------------------------------------------------
// pure helpers
// ---------------------------------------------------------------------------
test('pure: tail / parseSingleJson / parseNdjson / parseStream / progress / extractCliError', () => {
  const t = rae.tail('abcdefghij', 4)
  assert.ok(t.endsWith('ghij'))
  assert.ok(t.includes('6 chars omitted'))
  assert.equal(rae.tail('abc', 10), 'abc')
  assert.equal(rae.tail(null, 5), '')

  assert.equal(rae.parseSingleJson('').error, 'stdout was empty')
  assert.ok(rae.parseSingleJson('{oops').error.includes('not valid JSON'))
  assert.deepEqual(rae.parseSingleJson(' [1,2] ').value, [1, 2])

  const nd = rae.parseNdjson('{"event":"run_started"}\nnot json\n{"event":"result","status":"ok"}\n')
  assert.equal(nd.events.length, 2)
  assert.equal(nd.errors.length, 1)
  assert.equal(nd.errors[0].line, 2)

  const stream = rae.parseStream([
    '{"event":"header"}',
    '{"event":"run_started","run_id":"r"}',
    '{"event":"result","status":"ok","run_id":"r"}',
  ].join('\n'))
  assert.equal(stream.final.run_id, 'r')
  assert.equal(stream.progress.length, 2)
  assert.equal(stream.errors.length, 0)
  // a single plain JSON object without "event" counts as the final result
  assert.deepEqual(rae.parseStream('{"status":"ok","mode":"dry-run"}').final, { status: 'ok', mode: 'dry-run' })

  assert.equal(rae.summarizeProgress([]), null)
  const progress = rae.summarizeProgress([
    { event: 'run_started' },
    { event: 'tool_start', name: 'browser_navigate' },
    { event: 'thinking', text: 'x'.repeat(900) },
  ])
  assert.equal(progress.event_count, 3)
  assert.deepEqual(progress.counts, { run_started: 1, tool_start: 1, thinking: 1 })
  assert.equal(progress.recent_events.length, 3)
  assert.ok(progress.recent_events[2].text.length < 900)
  assert.equal(rae.summarizeProgress([{ event: 'a' }, { event: 'b' }, { event: 'c' }], { maxEvents: 2 }).recent_events.length, 2)

  assert.ok(rae.extractCliError("Usage: x\nTry 'x -h' for help.\n\nError: Invalid value for '--model': 'gpt-5' is not a valid model.\n").startsWith("Invalid value for '--model'"))
  assert.equal(rae.extractCliError('error: line 3 has no prompt\n'), 'line 3 has no prompt')
  assert.equal(rae.extractCliError('plain failure line\n'), 'plain failure line')
  assert.equal(rae.extractCliError(''), '')
})

test('pure: finalizeSingle / finalizeStream / errorPayload / clipping / renderJson', () => {
  const base = { exitCode: 0, stderr: '', truncated: false }
  const single = rae.finalizeSingle('show', { ...base, stdout: '{"run_id":"r1","cost":0.1}' }, 1000)
  assert.deepEqual(single, { run_id: 'r1', cost: 0.1, command: 'show', exit_code: 0 })
  assert.equal('stderr_tail' in single, false)
  const single2 = rae.finalizeSingle('list', { ...base, stdout: '[{"id":1},{"id":2}]' }, 1000)
  assert.deepEqual(single2.items, [{ id: 1 }, { id: 2 }])
  assert.equal(single2.count, 2)
  assert.equal(single2.command, 'list')

  // unparseable output + exit 2 => misuse, stderr Error extracted
  const misuseSingle = rae.finalizeSingle('check', { exitCode: 2, stderr: "Usage: rae check\nError: No such option: --bogus\n", stdout: '', truncated: false }, 1000)
  assert.equal(misuseSingle.status, 'error')
  assert.equal(misuseSingle.error_kind, 'misuse')
  assert.equal(misuseSingle.error, 'No such option: --bogus')
  assert.equal(misuseSingle.exit_code, 2)
  assert.ok(misuseSingle.parse_error)
  // exit 1 unparseable is NOT labelled misuse
  const plainBad = rae.finalizeSingle('list', { exitCode: 1, stderr: 'boom\n', stdout: 'garbage', truncated: false }, 1000)
  assert.equal(plainBad.error_kind, undefined)
  assert.equal(plainBad.stderr_tail, 'boom')
  // "run" exit 2 is the script's own exit code, not CLI misuse
  assert.equal(rae.finalizeSingle('run', { exitCode: 2, stderr: '', stdout: 'Traceback', truncated: false }, 1000).error_kind, undefined)

  // finalizeStream: final result + progress; exit2 without final => misuse
  const streamRes = rae.finalizeStream('agent', {
    exitCode: 0, stderr: '', truncated: false,
    stdout: '{"event":"run_started"}\n{"event":"tool_start"}\n{"event":"result","status":"ok","run_id":"r9"}\n',
  }, 1000)
  assert.equal(streamRes.status, 'ok')
  assert.equal(streamRes.run_id, 'r9')
  assert.equal(streamRes.event, undefined)
  assert.equal(streamRes.progress.event_count, 2)
  const streamMisuse = rae.finalizeStream('agent', { exitCode: 2, stderr: "Error: bad --model\n", stdout: '', truncated: false }, 1000)
  assert.equal(streamMisuse.status, 'error')
  assert.equal(streamMisuse.error_kind, 'misuse')
  assert.equal(streamMisuse.error, 'bad --model')
  const incomplete = rae.finalizeStream('agent', { exitCode: 1, stderr: '', stdout: '{"event":"run_started"}\n', truncated: false }, 1000)
  assert.equal(incomplete.error_kind, 'stream_incomplete')
  assert.ok(incomplete.error.includes('no final result'))

  // errorPayload kind mapping + partial output retention
  const timeoutErr = new Error('command timed out after 1000 ms')
  timeoutErr.code = 'ETIMEDOUT'
  timeoutErr.timeoutMs = 1000
  timeoutErr.termination = { grace_ms: 150, forced: true }
  timeoutErr.partialStdout = '{"event":"run_started"}\n{"event":"tool_start","name":"browser_navigate"}\n'
  timeoutErr.partialStderr = 'warning: partial\n'
  const timedOut = rae.errorPayload('agent', timeoutErr, { maxOutputChars: 1000 })
  assert.equal(timedOut.status, 'error')
  assert.equal(timedOut.error_kind, 'timeout')
  assert.equal(timedOut.timeout_ms, 1000)
  assert.deepEqual(timedOut.termination, { grace_ms: 150, forced: true })
  assert.equal(timedOut.progress.event_count, 2)
  assert.equal(timedOut.stderr_tail, 'warning: partial')
  assert.ok(timedOut.error.includes('timed out after 1000 ms'))

  const abortErr = new Error('stop now')
  abortErr.name = 'AbortError'
  assert.equal(rae.errorPayload('run', abortErr).error_kind, 'aborted')
  assert.equal(rae.errorPayload('run', Object.assign(new Error('x'), { code: 'ENOENT' })).error_kind, 'binary_not_found')
  assert.equal(rae.errorPayload('run', Object.assign(new Error('x'), { code: 'EACCES' })).error_kind, 'permission_denied')
  const wrapped = Object.assign(new Error('use python.exe'), { code: 'RAE_WRAPPER_UNSUPPORTED' })
  const wrappedOut = rae.errorPayload('run', wrapped)
  assert.equal(wrappedOut.error_kind, 'misuse')
  assert.equal(wrappedOut.error_code, 'RAE_WRAPPER_UNSUPPORTED')
  assert.equal(rae.errorPayload('run', new Error('odd')).error_kind, 'spawn_failed')

  // final result already present before a timeout is kept as partial_result
  const lateErr = new Error('late')
  lateErr.code = 'ETIMEDOUT'
  lateErr.partialStdout = '{"event":"run_started"}\n{"event":"result","status":"ok","run_id":"flushed"}\n'
  const lateOut = rae.errorPayload('agent', lateErr)
  assert.equal(lateOut.partial_result.run_id, 'flushed')
  assert.equal(lateOut.progress.event_count, 1)

  // clipScriptOutput
  const script = { status: 'ok', stdout: 'a'.repeat(5000), stderr: 'short' }
  const clipped = rae.clipScriptOutput(script, 1000)
  assert.equal(clipped.stdout_truncated, true)
  assert.equal(clipped.stdout_chars, 5000)
  assert.ok(clipped.stdout.length <= 1100)
  assert.ok(clipped.stdout.endsWith('aaaa'))
  assert.equal(clipped.stderr, 'short')
  assert.equal(clipped.stderr_truncated, undefined)

  // capSerializedResult
  const small = { status: 'ok', value: 1 }
  assert.equal(rae.capSerializedResult('x', small, 1000), small)
  const big = { status: 'ok', command: 'agent', exit_code: 0, report: { blob: 'x'.repeat(5000) } }
  const capped = rae.capSerializedResult('agent', big, 1000)
  assert.equal(capped.result_truncated, true)
  assert.equal(capped.status, 'ok')
  assert.equal(capped.command, 'agent')
  assert.equal(capped.exit_code, 0)
  assert.equal(capped.max_result_chars, 1000)
  assert.ok(capped.original_chars > 5000)
  assert.ok(typeof capped.result_tail === 'string' && capped.result_tail.length <= 1000)
  assert.equal(capped.report, undefined)

  const rendered = rae.renderJson({}, { a: 1, b: 'x' })
  assert.equal(rendered[0].type, 'text')
  assert.equal(rendered[0].text, '{"a":1,"b":"x"}')

  // timeout helper is intentionally still defensive (not used for argument validation)
  assert.equal(rae.clampTimeoutMs(5, 1000, 10000), 5000)
})

test('pure: scrubChildEnv drops DSH_* but keeps credentials', () => {
  const env = rae.scrubChildEnv({
    DSH_TOKEN: 'a', dsh_lower: 'b', DSH_X: 'c', PATH: 'p', ANTHROPIC_API_KEY: 'k', EMPTY: undefined,
  })
  assert.deepEqual(env, { PATH: 'p', ANTHROPIC_API_KEY: 'k' })
  assert.equal(Object.keys(env).some((key) => /^DSH_/i.test(key)), false)
})

test('pure: config schema / policy keys / duplicate-key scanner', () => {
  assert.deepEqual([...rae.POLICY_CONFIG_KEYS], ['isolated', 'allowed_origins', 'isolated_model', 'sandbox'])
  for (const key of rae.POLICY_CONFIG_KEYS) {
    assert.equal(rae.ALLOWED_CONFIG_KEYS.has(key), false, key + ' must not be writable')
  }
  // Type validation is separate from writability: valid policy values still validate.
  assert.equal(rae.validateConfigValue('isolated', true), null)
  assert.equal(rae.validateConfigValue('allowed_origins', ['https://a.example']), null)
  assert.equal(rae.validateConfigValue('isolated_model', null), null)
  assert.equal(rae.validateConfigValue('sandbox', 'bogus'), 'expected a boolean')
  assert.equal(rae.validateConfigValue('allowed_origins', 'https://a.example'), 'expected an array')
  assert.equal(rae.validateConfigValue('generate_cli', true), null)
  assert.equal(rae.validateConfigValue('generate_cli', 'yes'), 'expected a boolean')
  assert.equal(rae.validateConfigValue('output_language', null), 'expected a string')
  assert.equal(rae.validateConfigValue('output_dir', null), null)
  assert.equal(rae.validateConfigValue('claude_setting_sources', ['user']), null)
  assert.equal(rae.validateConfigValue('claude_setting_sources', 'user'), 'expected an array')
  assert.equal(rae.validateConfigValue('hermes_max_turns', 3), null)
  assert.equal(rae.validateConfigValue('hermes_max_turns', 1.5), 'expected an integer or null')
  assert.equal(rae.validateConfigValue('cursor_setting_sources', null), null)
  assert.equal(rae.validateConfigValue('not_a_real_key', 123), null)
  assert.deepEqual(rae.configTypeIssues({ generate_cli: 'yes', output_language: 'zh', isolated: true }), [
    { key: 'generate_cli', error: 'expected a boolean' },
  ])

  assert.deepEqual(rae.findDuplicateTopLevelKeys('{"isolated": false, "isolated": true}'), ['isolated'])
  assert.deepEqual(rae.findDuplicateTopLevelKeys('\uFEFF{"a":1,"a":2,"b":{"a":3}}'), ['a'])
  assert.deepEqual(rae.findDuplicateTopLevelKeys('{"a":{"x":1,"x":2},"b":[{"y":1,"y":2}],"s":"{\\"a\\":1,\\"a\\":2}"}'), ['x', 'y'])
  assert.deepEqual(rae.findDuplicateTopLevelKeys('{"s":"a\\"b","a_b":1,"a\\\\b":2,"t":"x\\\\"}'), [])
  assert.deepEqual(rae.findDuplicateTopLevelKeys('{"a":1,"b":{"nested":"}"},"a":2}'), ['a'])
  assert.deepEqual(rae.findDuplicateTopLevelKeys('[1,2]'), [])
  // JSON escapes decode to their real characters, so "\n" must not collide with "n".
  assert.deepEqual(rae.findDuplicateTopLevelKeys(String.raw`{"a\n":1,"an":2,"t\t":3,"tt":4}`), [])
  assert.deepEqual(rae.findDuplicateTopLevelKeys(String.raw`{"a\n":1,"a\u000a":2}`), ['a\n'])
  assert.equal(rae.raePaths({ RAE_HOME: 'X:/fake/home' }).configPath, path.join('X:/fake/home', 'config.json'))
})

// ---------------------------------------------------------------------------
// config file handling
// ---------------------------------------------------------------------------
test('pure: duplicate-key scanner covers nested objects, escaped keys, and 10000-deep nesting', () => {
  // duplicates are rejected in EVERY JSON object, not just the top level.
  assert.deepEqual(rae.findDuplicateTopLevelKeys('{"note":{"isolated":true,"isolated":false}}'), ['isolated'])
  assert.deepEqual(rae.findDuplicateTopLevelKeys('{"a":[{"x":1,"x":2}],"b":{"c":[{"d":1,"e":2}],"f":{"g":3,"g":4}}}'), ['x', 'g'])
  assert.deepEqual(rae.findDuplicateTopLevelKeys('{"a":{"x":1,"y":2},"b":{"x":3}}'), [])
  // escaped unicode keys collide with their literal equivalents, at any depth.
  assert.deepEqual(rae.findDuplicateTopLevelKeys('{"\\u0069solated":false,"isolated":true}'), ['isolated'])
  assert.deepEqual(rae.findDuplicateTopLevelKeys(String.raw`{"note":{"isolated":true,"\u0069solated":false}}`), ['isolated'])
  assert.deepEqual(rae.findDuplicateTopLevelKeys(String.raw`{"\u0061\u0062":1,"ab":2}`), ['ab'])
  // escaped control characters in nested keys decode before comparison.
  assert.deepEqual(rae.findDuplicateTopLevelKeys(String.raw`{"note":{"line\n":1,"line\u000A":2}}`), ['line\n'])
  assert.deepEqual(rae.findDuplicateTopLevelKeys(String.raw`{"note":{"col\t":1,"col\u0009":2,"cr\r":3,"cr\u000D":4}}`), ['col\t', 'cr\r'])
  assert.deepEqual(rae.findDuplicateTopLevelKeys(String.raw`{"x":{"a\n":1},"y":{"a\u000a":2}}`), [])
  // 10000-deep nesting must not overflow the call stack (iterative scanner).
  const deep = 10000
  assert.deepEqual(rae.findDuplicateTopLevelKeys('{"a":'.repeat(deep) + '1' + '}'.repeat(deep)), [])
  assert.deepEqual(rae.findDuplicateTopLevelKeys('['.repeat(deep) + '{"k":1,"k":2}' + ']'.repeat(deep)), ['k'])
  assert.deepEqual(rae.findDuplicateTopLevelKeys('{"a":['.repeat(deep) + '{"x":1,"x":2}' + ']}'.repeat(deep)), ['x'])
})

test('config: BOM accepted and preserved, unrelated keys and mode kept, temp/lock cleaned', async () => {
  const env = { RAE_HOME: tmp('cfg-bom') }
  const file = path.join(env.RAE_HOME, 'config.json')
  writeFileSync(file, '\uFEFF' + JSON.stringify({ output_language: 'en', isolated: true }, null, 2), 'utf8')
  if (!WIN) chmodSync(file, 0o640)
  const before = rae.readRaeConfig(env)
  assert.equal(before.error, null)
  assert.deepEqual(before.config, { output_language: 'en', isolated: true })

  const saved = await rae.updateRaeConfig({ generate_cli: true }, env)
  assert.deepEqual(saved.written, ['generate_cli'])
  assert.deepEqual(saved.config, { output_language: 'en', isolated: true, generate_cli: true })
  const raw = readFileSync(file, 'utf8')
  assert.equal(raw.charCodeAt(0), 0xFEFF)
  assert.deepEqual(JSON.parse(raw.slice(1)), saved.config)
  if (!WIN) assert.equal(statSync(file).mode & 0o777, 0o640)
  assert.deepEqual(readdirSync(env.RAE_HOME), ['config.json'])
  assert.equal(existsSync(file + '.lock'), false)
})

test('config: concurrent updates merge without losing keys', async () => {
  const env = { RAE_HOME: tmp('cfg-merge') }
  const updates = [
    { output_language: 'zh' }, { generate_cli: true }, { generate_mcp: false },
    { sdk: 'claude' }, { output_dir: 'out' }, { codex_model: 'gpt-5-codex' },
  ]
  await Promise.all(updates.map((patch) => rae.updateRaeConfig(patch, env)))
  const expected = Object.assign({}, ...updates)
  assert.deepEqual(rae.readRaeConfig(env).config, expected)
  assert.deepEqual(readdirSync(env.RAE_HOME), ['config.json'])
})

test('config: duplicate / malformed / non-object refuse to overwrite; failed write releases lock and temp', async () => {
  const cases = [
    { raw: '{"isolated": false, "output_language": "zh", "isolated": true}', match: 'sets JSON object key(s) twice' },
    { raw: '{ not json', match: 'cannot parse config.json' },
    { raw: '[1,2,3]', match: 'is not a JSON object' },
  ]
  for (const item of cases) {
    const env = { RAE_HOME: tmp('cfg-bad') }
    const file = path.join(env.RAE_HOME, 'config.json')
    writeFileSync(file, item.raw, 'utf8')
    const current = rae.readRaeConfig(env)
    assert.ok(current.error && current.error.includes(item.match), current.error)
    await assert.rejects(() => rae.updateRaeConfig({ generate_cli: true }, env), (error) => {
      assert.equal(error.code, 'CONFIG_UNREADABLE')
      assert.ok(error.message.includes('refusing to overwrite'))
      return true
    })
    assert.equal(readFileSync(file, 'utf8'), item.raw)
    assert.deepEqual(readdirSync(env.RAE_HOME), ['config.json'])
  }
  const dupEnv = { RAE_HOME: tmp('cfg-dup-read') }
  writeFileSync(path.join(dupEnv.RAE_HOME, 'config.json'), '{"isolated": false, "isolated": true, "output_language": "en"}')
  const dup = rae.readRaeConfig(dupEnv)
  assert.deepEqual(dup.duplicate_keys, ['isolated'])
  assert.deepEqual(dup.config, {})

  // failure after the temp path is chosen (BigInt is not JSON-serializable)
  const env = { RAE_HOME: tmp('cfg-fail-clean') }
  await rae.updateRaeConfig({ output_language: 'en' }, env)
  const file = path.join(env.RAE_HOME, 'config.json')
  const before = readFileSync(file, 'utf8')
  await assert.rejects(() => rae.updateRaeConfig({ broken: 1n }, env))
  assert.equal(readFileSync(file, 'utf8'), before)
  assert.deepEqual(readdirSync(env.RAE_HOME), ['config.json'])
  // lock must have been released: a following write succeeds
  await rae.updateRaeConfig({ generate_cli: false }, env)
  assert.deepEqual(rae.readRaeConfig(env).config, { output_language: 'en', generate_cli: false })
})

test('config: nested duplicates / escaped keys / invalid UTF-8 fail closed and stay byte-exact', async () => {
  const textCases = [
    {
      label: 'nested-dup',
      raw: '{\n  "output_language": "zh",\n  "note": {"isolated": true, "isolated": false}\n}\n',
      keys: ['isolated'],
      match: 'sets JSON object key(s) twice: isolated',
    },
    {
      label: 'escaped-unicode-dup',
      raw: '{"\\u0069solated": false, "isolated": true, "output_language": "en"}',
      keys: ['isolated'],
      match: 'sets JSON object key(s) twice: isolated',
    },
    {
      label: 'escaped-newline-dup',
      raw: '{"output_language": "en", "note": {"line\\n": 1, "line\\u000A": 2}}',
      keys: ['line\n'],
      match: 'sets JSON object key(s) twice: line',
    },
  ]
  for (const item of textCases) {
    const env = { RAE_HOME: tmp('cfg-' + item.label) }
    const file = path.join(env.RAE_HOME, 'config.json')
    writeFileSync(file, item.raw, 'utf8')
    const current = rae.readRaeConfig(env)
    assert.ok(current.error && current.error.includes(item.match), current.error)
    assert.deepEqual(current.duplicate_keys, item.keys)
    assert.deepEqual(current.config, {})
    await assert.rejects(() => rae.updateRaeConfig({ generate_cli: true }, env), (error) => {
      assert.equal(error.code, 'CONFIG_UNREADABLE')
      assert.ok(error.message.includes('refusing to overwrite'))
      return true
    })
    assert.equal(readFileSync(file, 'utf8'), item.raw)
    assert.deepEqual(readdirSync(env.RAE_HOME), ['config.json'])
  }

  const invalidBytes = [
    { label: 'ff', raw: Buffer.concat([Buffer.from('{"output_language":"zh', 'utf8'), Buffer.from([0xFF]), Buffer.from('"}', 'utf8')]) },
    { label: 'overlong', raw: Buffer.concat([Buffer.from('{"output_language":"zh', 'utf8'), Buffer.from([0xC0, 0xAF]), Buffer.from('cn"}', 'utf8')]) },
  ]
  for (const item of invalidBytes) {
    const env = { RAE_HOME: tmp('cfg-bad-utf8-' + item.label) }
    const file = path.join(env.RAE_HOME, 'config.json')
    writeFileSync(file, item.raw)
    const current = rae.readRaeConfig(env)
    assert.ok(current.error && current.error.includes('cannot parse config.json'), current.error)
    assert.deepEqual(current.config, {})
    await assert.rejects(() => rae.updateRaeConfig({ generate_cli: true }, env), (error) => {
      assert.equal(error.code, 'CONFIG_UNREADABLE')
      assert.ok(error.message.includes('refusing to overwrite'))
      return true
    })
    assert.ok(readFileSync(file).equals(item.raw), 'invalid UTF-8 bytes must stay untouched')
    assert.deepEqual(readdirSync(env.RAE_HOME), ['config.json'])
  }
})

test('config: symlink target is updated and the link is kept', async () => {
  const home = tmp('cfg-link-home')
  const realDir = tmp('cfg-link-real')
  const realFile = path.join(realDir, 'real-config.json')
  writeFileSync(realFile, JSON.stringify({ output_language: 'en' }), 'utf8')
  const link = path.join(home, 'config.json')
  symlinkSync(realFile, link, 'file')
  const env = { RAE_HOME: home }
  const saved = await rae.updateRaeConfig({ generate_cli: true }, env)
  assert.equal(saved.symlink, true)
  assert.equal(saved.targetPath, realpathSync(realFile))
  assert.equal(lstatSync(link).isSymbolicLink(), true)
  assert.deepEqual(JSON.parse(readFileSync(realFile, 'utf8')), { output_language: 'en', generate_cli: true })
  assert.deepEqual(readdirSync(realDir), ['real-config.json'])
  assert.deepEqual(readdirSync(home), ['config.json'])
}, { skip: !SYMLINK_OK })

// ---------------------------------------------------------------------------
// binary resolution + runRae
// ---------------------------------------------------------------------------
test('resolve: explicit config > env RAE_BIN > PATH scan with cache and invalidation', () => {
  const binDir = tmp('resolve-bin')
  const fakeHome = tmp('resolve-home')
  const env = {
    PATH: binDir, HOME: fakeHome, USERPROFILE: fakeHome,
    APPDATA: path.join(fakeHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
  }
  const custom = path.join(ROOT, 'custom-rae.exe')
  const fromConfig = rae.resolveRaeBinDetailed({ raeBin: custom }, { ...env, RAE_BIN: path.join(ROOT, 'env-rae.exe') })
  assert.equal(fromConfig.source, 'config')
  assert.equal(fromConfig.bin, custom)
  assert.deepEqual(fromConfig.tried, [])
  const fromEnv = rae.resolveRaeBinDetailed({ raeBin: 'reverse-api-engineer' }, { ...env, RAE_BIN: path.join(ROOT, 'env-rae.exe') })
  assert.equal(fromEnv.source, 'env')
  assert.equal(fromEnv.bin, path.join(ROOT, 'env-rae.exe'))

  const name = WIN ? 'reverse-api-engineer.exe' : 'reverse-api-engineer'
  const candidate = path.join(binDir, name)
  writeFileSync(candidate, WIN ? 'fake executable placeholder' : '#!/bin/sh\nexit 0\n')
  if (!WIN) chmodSync(candidate, 0o755)
  rae.clearRaeBinCache()
  const auto = rae.resolveRaeBinDetailed({}, env)
  assert.equal(auto.source, 'path')
  assert.equal(auto.bin, candidate)
  assert.ok(auto.tried.includes(path.resolve(binDir)))
  assert.equal(rae.isExecutableFile(candidate), true)
  assert.equal(rae.isExecutableFile(binDir), false)
  assert.equal(rae.isExecutableFile(path.join(binDir, 'missing')), false)
  if (!WIN) {
    const plain = path.join(binDir, 'not-executable')
    writeFileSync(plain, 'x')
    chmodSync(plain, 0o644)
    assert.equal(rae.isExecutableFile(plain), false)
    chmodSync(plain, 0o755)
    assert.equal(rae.isExecutableFile(plain), true)
  }

  // cached: deleting the file does not matter until the cache is cleared
  unlinkSync(candidate)
  assert.equal(rae.resolveRaeBinDetailed({}, env).bin, candidate)
  rae.clearRaeBinCache()
  const gone = rae.resolveRaeBinDetailed({}, env)
  assert.equal(gone.source, 'fallback')
  assert.equal(gone.bin, 'reverse-api-engineer')
  assert.ok(gone.tried.length > 0)

  writeFileSync(candidate, WIN ? 'placeholder' : '#!/bin/sh\nexit 0\n')
  if (!WIN) chmodSync(candidate, 0o755)
  rae.clearRaeBinCache()
  const envWins = rae.resolveRaeBinDetailed({}, { ...env, RAE_BIN: path.join(ROOT, 'env-rae.exe') })
  assert.equal(envWins.source, 'env')
  rae.clearRaeBinCache()
})

test('runRae: raeArgs prefix, wrapper .cmd message, missing binary install hint', async () => {
  rae.clearRaeBinCache()
  const ok = await rae.runRae(['--version'], { config: { raeBin: process.execPath, raeArgs: [FAKE, 123, null] }, timeoutMs: 10000 })
  assert.equal(ok.exitCode, 0)
  assert.ok(ok.stdout.includes('0.19.0'))

  const wrapper = path.join(ROOT, 'fake-wrapper.cmd')
  await assert.rejects(() => rae.runRae(['--version'], { config: { raeBin: wrapper }, timeoutMs: 10000 }), (error) => {
    assert.equal(error.code, 'RAE_WRAPPER_UNSUPPORTED')
    assert.ok(error.message.includes('python.exe'))
    assert.ok(error.message.includes('raeArgs'))
    return true
  })
  const missing = path.join(ROOT, 'definitely-missing-rae.exe')
  await assert.rejects(() => rae.runRae(['--version'], { config: { raeBin: missing }, timeoutMs: 10000 }), (error) => {
    assert.equal(error.code, 'ENOENT')
    assert.ok(error.message.includes('uv tool install git+https://github.com/kalil0321/reverse-api-engineer.git@8bbf63a4d7fa24bae0ed2ef6c4643ab63e93b98d'))
    assert.ok(error.message.includes('without --no-deps'))
    assert.ok(error.message.includes('PyPI reverse-api-engineer 0.19.0 lacks batch and check'))
    return true
  })
})

// ---------------------------------------------------------------------------
// runProcess
// ---------------------------------------------------------------------------
test('runProcess: pre-aborted signal rejects ABORTED without spawning', async () => {
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(() => rae.runProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { signal: ac.signal }), (error) => {
    assert.equal(error.code, 'ABORTED')
    return true
  })
})

test('runProcess: output buffer keeps the tail and flags truncation', async () => {
  const res = await rae.runProcess(process.execPath, ['-e', 'process.stdout.write("a".repeat(5000))'], { timeoutMs: 10000, maxOutputChars: 1000 })
  assert.equal(res.exitCode, 0)
  assert.equal(res.truncated, true)
  assert.ok(res.stdout.length <= 1000)
  assert.ok(res.stdout.endsWith('aaaa'))
})

test('runProcess: DSH_* env is stripped even when passed via opts.env; other vars survive', async () => {
  const code = 'process.stdout.write(JSON.stringify({d:Object.prototype.hasOwnProperty.call(process.env,"DSH_UNIT_SECRET")?process.env.DSH_UNIT_SECRET:null,p:process.env.UNIT_PLAIN||null}))'
  const res = await rae.runProcess(process.execPath, ['-e', code], {
    timeoutMs: 10000,
    env: { ...process.env, DSH_UNIT_SECRET: 'must-not-leak', UNIT_PLAIN: 'kept' },
  })
  assert.equal(res.exitCode, 0)
  const seen = JSON.parse(res.stdout)
  assert.equal(seen.d, null)
  assert.equal(seen.p, 'kept')
})

test('runProcess: POSIX graceful SIGINT flushes trailing output before timeout rejection', async () => {
  const code = 'process.on("SIGINT",()=>{process.stdout.write("flushed-final");process.exit(0)});process.stdout.write("started|");setInterval(()=>{},1000)'
  let error = null
  try {
    await rae.runProcess(process.execPath, ['-e', code], { timeoutMs: 400, graceMs: 2000, forceWaitMs: 2000 })
  } catch (caught) { error = caught }
  assert.ok(error, 'expected timeout rejection')
  assert.equal(error.code, 'ETIMEDOUT')
  assert.ok(error.partialStdout.includes('started|'))
  assert.ok(error.partialStdout.includes('flushed-final'), 'SIGINT handler output should be captured')
  assert.equal(error.termination && error.termination.forced, undefined)
}, { skip: process.platform === 'win32' })

// ---------------------------------------------------------------------------
// plugin: registration + status
// ---------------------------------------------------------------------------
test('plugin: registers 9 tools, logs real count, concurrency flags, dispose unregisters', () => {
  const h = makeHarness()
  assert.deepEqual([...h.tools.keys()].sort(), [
    'lens_agent', 'lens_batch', 'lens_check', 'lens_config', 'lens_engineer', 'lens_list', 'lens_run', 'lens_show', 'lens_status',
  ])
  const info = h.logs.find((entry) => String(entry[0]).includes('tools registered'))
  assert.ok(info, 'registration log line expected')
  assert.equal(info[1], 9)
  assert.equal(info[2], 9)
  assert.equal(info[4], 'config')
  assert.equal(h.tools.get('lens_status').isConcurrencySafe({}), true)
  assert.equal(h.tools.get('lens_list').isConcurrencySafe({}), true)
  assert.equal(h.tools.get('lens_show').isConcurrencySafe({}), true)
  assert.equal(h.tools.get('lens_config').isConcurrencySafe({}), true)
  assert.equal(h.tools.get('lens_config').isConcurrencySafe({ action: 'get' }), true)
  assert.equal(h.tools.get('lens_config').isConcurrencySafe({ action: 'set' }), false)
  assert.equal(h.tools.get('lens_agent').isConcurrencySafe({}), false)
  assert.equal(h.tools.get('lens_engineer').isConcurrencySafe({}), false)
  assert.equal(h.tools.get('lens_check').isConcurrencySafe({}), false)
  assert.equal(h.tools.get('lens_batch').isConcurrencySafe({}), false)
  // lens_run only reads when listScripts === true
  assert.equal(h.tools.get('lens_run').isConcurrencySafe({ listScripts: true }), true)
  assert.equal(h.tools.get('lens_run').isConcurrencySafe({ identifier: 'run-01' }), false)
  assert.equal(h.tools.get('lens_run').isConcurrencySafe({ listScripts: false }), false)
  assert.equal(h.tools.get('lens_run').isConcurrencySafe(), false)
  h.dispose()
  assert.equal(h.tools.size, 0)
})

test('plugin: lens_status probes in parallel, reports strict compatibility, config warnings, cache and includeRuns', async () => {
  const home = tmp('status-home')
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ output_language: 'zh', generate_cli: 'yes', isolated: true }), 'utf8')
  await withEnv({ RAE_HOME: home }, async () => {
    const h = makeHarness()
    try {
      const started = Date.now()
      const first = await h.call('lens_status', { includeRuns: true })
      const elapsed = Date.now() - started
      assert.equal(first.installed, true)
      assert.equal(first.version, '0.19.0')
      assert.equal(first.version_matches_expected, true)
      assert.equal(first.schema_version, 1)
      assert.equal(first.binary, process.execPath)
      assert.equal(first.binary_source, 'config')
      assert.equal(first.compatible, true, JSON.stringify(first))
      assert.deepEqual(first.missing_commands, [])
      for (const cmd of ['agent', 'batch', 'check', 'engineer', 'list', 'run', 'show']) assert.ok(first.commands.includes(cmd), cmd)
      assert.equal(first.home, home)
      assert.equal(first.config_path, path.join(home, 'config.json'))
      assert.equal(first.config_summary.isolated, true)
      assert.equal(first.config_summary.output_language, 'zh')
      assert.ok(Array.isArray(first.config_warnings) && first.config_warnings.some((item) => item.key === 'generate_cli'))
      assert.equal(first.run_count, 30)
      assert.equal(first.probe_cached, undefined)
      assert.equal(first.installed && first.compatible, true)
      if (!WIN) assert.ok(elapsed < 3000, 'parallel probes should not take serial time')

      const second = await h.call('lens_status', {})
      assert.equal(second.probe_cached, true)
      assert.equal(second.compatible, true)
      assert.equal(second.run_count, undefined)
      const third = await h.call('lens_status', { includeRuns: true })
      assert.equal(third.probe_cached, true)
      assert.equal(third.run_count, 30)
    } finally { h.dispose() }
  })
})

// ---------------------------------------------------------------------------
// validation (no child spawned)
// ---------------------------------------------------------------------------
test('validation: agent / engineer / run / check / list / show misuse returns structured errors', async () => {
  const h = makeHarness()
  try {
    const agentBad = [
      {}, { prompt: '' }, { prompt: '   ' }, { prompt: 5 },
      { prompt: 'x', maxCost: 0 }, { prompt: 'x', maxCost: -2 }, { prompt: 'x', maxCost: '5' }, { prompt: 'x', maxCost: null },
      { prompt: 'x', timeoutS: 0 }, { prompt: 'x', timeoutS: -1 }, { prompt: 'x', timeoutS: 7140.001 }, { prompt: 'x', timeoutS: 7200 },
      { prompt: 'x', timeoutS: '5' }, { prompt: 'x', timeoutS: null }, { prompt: 'x', timeoutS: Infinity },
      { prompt: 'x\u0000y' }, { prompt: 'x', headless: 'yes' },
    ]
    for (const args of agentBad) {
      const r = await h.call('lens_agent', args)
      assert.equal(r.status, 'error', JSON.stringify(args))
      assert.equal(r.error_kind, 'misuse', JSON.stringify(args))
      // Early field validation reports the tool name; timeout range checks report the RAE command.
      assert.ok(['lens_agent', 'agent'].includes(r.command), r.command)
      assert.equal(typeof r.error, 'string')
    }
    const range = await h.call('lens_agent', { prompt: 'x', timeoutS: 7140.001 })
    assert.ok(range.error.includes('7140'))
    assert.ok(range.error.includes('not silently clamped'))
    const cost = await h.call('lens_agent', { prompt: 'x', maxCost: 0 })
    assert.ok(cost.error.includes('maxCost'))

    for (const args of [{}, { runId: '   ' }, { runId: 7 }, { runId: 'r1', maxCost: 0 }, { runId: 'r1', timeoutS: 0 }]) {
      const r = await h.call('lens_engineer', args)
      assert.equal(r.status, 'error'); assert.equal(r.error_kind, 'misuse'); assert.ok(['lens_engineer', 'engineer'].includes(r.command), r.command)
    }
    for (const args of [{}, { identifier: '' }, { identifier: 'r1', args: 'nope' }, { identifier: 'r1', listScripts: 'yes' }, { identifier: 'r1', timeoutS: 0 }]) {
      const r = await h.call('lens_run', args)
      assert.equal(r.status, 'error'); assert.equal(r.error_kind, 'misuse'); assert.ok(['lens_run', 'run'].includes(r.command), r.command)
    }
    for (const args of [{}, { identifier: '  ' }, { identifier: 'r1', accept: 'yes' }, { identifier: 'r1', args: {} }, { identifier: 'r1', timeoutS: 7200 }]) {
      const r = await h.call('lens_check', args)
      assert.equal(r.status, 'error'); assert.equal(r.error_kind, 'misuse'); assert.ok(['lens_check', 'check'].includes(r.command), r.command)
    }
    for (const args of [{ limit: -1 }, { limit: 1.5 }, { limit: '2' }, { limit: null }, { full: 'yes' }, { mode: 'bogus' }]) {
      const r = await h.call('lens_list', args)
      assert.equal(r.status, 'error'); assert.equal(r.error_kind, 'misuse'); assert.equal(r.command, 'lens_list')
    }
    for (const args of [{ runId: '' }, { runId: '   ' }, { runId: 7 }]) {
      const r = await h.call('lens_show', args)
      assert.equal(r.status, 'error'); assert.equal(r.error_kind, 'misuse'); assert.equal(r.command, 'lens_show')
    }
  } finally { h.dispose() }
})

// ---------------------------------------------------------------------------
// plugin functionality against fake RAE
// ---------------------------------------------------------------------------
test('agent: stream result (progress, report, usage), plain JSON mode, dryRun', async () => {
  const h = makeHarness()
  try {
    const r = await h.call('lens_agent', { prompt: 'reverse example', url: 'https://example.com' })
    assert.equal(r.status, 'ok')
    assert.equal(r.command, 'agent')
    assert.equal(r.exit_code, 0)
    assert.equal(r.run_id, 'fake-run-1')
    assert.equal(r.report.outcome, 'ok')
    assert.equal(r.report.endpoints.length, 2)
    assert.equal(r.script_path, '/tmp/fake-run-1/api_client.py')
    assert.equal(r.usage.raw.padding.length, 300)
    assert.deepEqual(r.warnings, [])
    assert.equal('event' in r, false)
    assert.equal(r.progress.event_count, 5)
    assert.deepEqual(r.progress.counts, { header: 1, run_started: 1, tool_start: 1, tool_end: 1, thinking: 1 })
    assert.equal(r.stream_parse_errors, undefined)

    const plain = await h.call('lens_agent', { prompt: 'plain mode', stream: false })
    assert.equal(plain.status, 'ok')
    assert.equal(plain.command, 'agent')
    assert.equal(plain.prompt, 'plain mode')
    assert.equal(plain.progress, undefined)
    assert.equal(plain.report.endpoints.length, 0)

    const dry = await h.call('lens_agent', { prompt: 'validate me', url: 'https://example.com', dryRun: true, headless: false })
    assert.equal(dry.status, 'ok')
    assert.equal(dry.mode, 'dry-run')
    assert.equal(dry.checks[0].name, 'prompt')
    assert.equal(dry.checks[0].ok, true)
    assert.equal(dry.would_run.headless, false)
    assert.equal(dry.would_run.prompt, 'validate me')
    assert.ok(dry.would_run.argv.includes('--json'))
    assert.ok(dry.would_run.argv.includes('--dry-run'))
    assert.equal(dry.would_run.argv.includes('--json-stream'), false)
    assert.equal(dry.would_run.argv.includes('--headless'), false)

    // maximum accepted timeoutS is passed through without clamping error
    const maxed = await h.call('lens_agent', { prompt: 'quick', dryRun: true, timeoutS: 7140 })
    assert.equal(maxed.status, 'ok')
  } finally { h.dispose() }
})

test('agent: DSH_TEST_SECRET is not leaked to child; plain env survives; exit2 unparseable stderr -> misuse', async () => {
  await withEnv({ DSH_TEST_SECRET: 'top-secret-value', FAKE_RAE_PLAIN: 'plain-ok' }, async () => {
    const h = makeHarness()
    try {
      const r = await h.call('lens_agent', { prompt: 'env check', dryRun: true })
      assert.equal(r.status, 'ok')
      assert.equal(r.would_run.env_dsh, null)
      assert.equal(r.would_run.env_plain, 'plain-ok')
      const failed = await h.call('lens_agent', { prompt: 'use __exit2_model__ please' })
      assert.equal(failed.status, 'error')
      assert.equal(failed.error_kind, 'misuse')
      assert.equal(failed.command, 'agent')
      assert.equal(failed.exit_code, 2)
      assert.ok(failed.error.includes("Invalid value for '--model'"), failed.error)
      assert.ok(failed.stdout_tail !== undefined || failed.stderr_tail !== undefined)
    } finally { h.dispose() }
  })
})

test('cwd: config cwd is used by default and per-call cwd overrides it', async () => {
  const d1 = tmp('cwd-config')
  const d2 = tmp('cwd-arg')
  const h = makeHarness({ cwd: d1 })
  try {
    const r1 = await h.call('lens_agent', { prompt: 'where', dryRun: true })
    assert.equal(r1.status, 'ok')
    assert.equal(path.resolve(r1.would_run.cwd).toLowerCase(), path.resolve(d1).toLowerCase())
    const r2 = await h.call('lens_agent', { prompt: 'where', dryRun: true, cwd: d2 })
    assert.equal(r2.status, 'ok')
    assert.equal(path.resolve(r2.would_run.cwd).toLowerCase(), path.resolve(d2).toLowerCase())
  } finally { h.dispose() }
})

test('result limits: maxResultChars caps oversized result, maxOutputChars clips generated script stdout', async () => {
  for (const limit of [1000, 300, 100]) {
    const capped = rae.capSerializedResult('agent', { status: 'error', error: 'E"'.repeat(1000), padding: 'x'.repeat(5000) }, limit)
    assert.equal(capped.result_truncated, true)
    assert.ok(JSON.stringify(capped).length <= limit, 'serialized envelope exceeds maxResultChars=' + limit + ': ' + JSON.stringify(capped).length)
  }
  const cappedError = rae.capSerializedResult('agent', { status: 'error', error: 'E'.repeat(2000), padding: 'x'.repeat(5000) }, 1000)
  assert.ok(cappedError.error.length > 0 && cappedError.error.length <= 300)
  assert.ok(cappedError.result_tail.length > 0)
  assert.ok(JSON.stringify(cappedError).length <= 1000)

  const big = makeHarness({ maxResultChars: 1000 })
  try {
    const r = await big.call('lens_agent', { prompt: '__big__ report' })
    assert.equal(r.result_truncated, true)
    assert.equal(r.max_result_chars, 1000)
    assert.equal(r.status, 'ok')
    assert.equal(r.command, 'agent')
    assert.equal(r.exit_code, 0)
    assert.ok(r.original_chars > 9000)
    assert.equal(typeof r.result_tail, 'string')
    assert.ok(r.result_tail.length > 0 && r.result_tail.length <= 1000)
    assert.equal(r.report, undefined)
  } finally { big.dispose() }

  const clip = makeHarness({ maxOutputChars: 1000 })
  try {
    const r = await clip.call('lens_run', { identifier: 'big' })
    assert.equal(r.status, 'ok')
    assert.equal(r.command, 'run')
    assert.equal(r.stdout_truncated, true)
    assert.equal(r.stdout_chars, 5000)
    assert.ok(r.stdout.endsWith('aaaa'))
    assert.ok(r.stdout.length <= 1100)
    assert.equal(r.stderr, '')
  } finally { clip.dispose() }
})

test('run / check / engineer: success, upstream error objects, exit codes', async () => {
  const h = makeHarness()
  try {
    const run = await h.call('lens_run', { identifier: 'run-01' })
    assert.equal(run.status, 'ok')
    assert.equal(run.command, 'run')
    assert.equal(run.exit_code, 0)
    assert.equal(run.returncode, 0)
    assert.equal(run.stdout, 'hello from fake script')
    assert.equal(run.progress.event_count, 1)
    const ls = await h.call('lens_run', { identifier: 'run-01', listScripts: true })
    assert.equal(ls.status, 'ok')
    assert.deepEqual(ls.scripts, ['api_client.py', 'cli.py'])
    const runMissing = await h.call('lens_run', { identifier: 'missing-run' })
    assert.equal(runMissing.status, 'error')
    assert.equal(runMissing.error_kind, 'misuse')
    assert.equal(runMissing.exit_code, 1)
    assert.ok(runMissing.error.includes('no script found'))
    const runPlain = await h.call('lens_run', { identifier: 'run-01', stream: false })
    assert.equal(runPlain.status, 'ok')
    assert.equal(runPlain.progress, undefined)

    const check = await h.call('lens_check', { identifier: 'run-01' })
    assert.equal(check.status, 'ok')
    assert.equal(check.command, 'check')
    assert.equal(check.compared_with, 'prev')
    const checkMissing = await h.call('lens_check', { identifier: 'missing-check' })
    assert.equal(checkMissing.status, 'error')
    assert.equal(checkMissing.error_kind, 'misuse')
    assert.equal(checkMissing.exit_code, 2)
    assert.ok(checkMissing.error.includes('no such run'))

    const engineered = await h.call('lens_engineer', { runId: 'r1' })
    assert.equal(engineered.status, 'ok')
    assert.equal(engineered.command, 'engineer')
    assert.equal(engineered.run_id, 'r1')
    assert.equal(engineered.progress.event_count, 1)
    const noHar = await h.call('lens_engineer', { runId: 'r2' })
    assert.equal(noHar.status, 'error')
    assert.equal(noHar.error_kind, 'misuse')
    assert.equal(noHar.exit_code, 1)
    assert.ok(noHar.error.includes('no HAR for run: r2'))
  } finally { h.dispose() }
})

test('list / show: default limit 20, explicit limit, limit 0 unlimited, exact run id with --', async () => {
  await withEnv({ RAE_HOME: tmp('list-home') }, async () => {
    const h = makeHarness()
    try {
      const def = await h.call('lens_list', {})
      assert.equal(def.command, 'list')
      assert.equal(def.exit_code, 0)
      assert.equal(def.limit_applied, 20)
      assert.equal(def.limit_defaulted, true)
      assert.equal(def.count, 20)
      assert.equal(def.runs.length, 20)
      assert.equal(def.runs[0].run_id, 'run-00')

      const five = await h.call('lens_list', { limit: 5 })
      assert.equal(five.limit_applied, 5)
      assert.equal(five.limit_defaulted, undefined)
      assert.equal(five.count, 5)

      const all = await h.call('lens_list', { limit: 0 })
      assert.equal(all.limit_applied, 0)
      assert.equal(all.count, 30)
      assert.equal(all.runs.length, 30)

      const none = await h.call('lens_list', { search: 'CI-nothing-matches' })
      assert.equal(none.count, 0)
      assert.deepEqual(none.runs, [])
      assert.equal(none.limit_applied, 20)

      const empty = await h.call('lens_show', {})
      assert.equal(empty.status, 'error')
      assert.equal(empty.error_kind, 'engine_failure')
      assert.equal(empty.exit_code, 1)
      assert.equal(empty.error, 'no runs found')

      const one = await h.call('lens_show', { runId: 'run-03' })
      assert.equal(one.exit_code, 0)
      assert.equal(one.run_id, 'run-03')
      assert.equal(one.command, 'show')
      assert.equal(one.prompt, 'fake prompt')

      // must be passed after '--', otherwise Click would print help and exit 0
      const helpLike = await h.call('lens_show', { runId: '--help' })
      assert.equal(helpLike.exit_code, 1)
      assert.equal(helpLike.status, 'error')
      assert.equal(helpLike.error_kind, 'engine_failure')
      assert.equal(helpLike.run_id, '--help')
      assert.equal(helpLike.error, 'run not found')
      assert.equal(JSON.stringify(helpLike).includes('Usage:'), false)

      const nope = await h.call('lens_show', { runId: 'does-not-exist' })
      assert.equal(nope.status, 'error')
      assert.equal(nope.error_kind, 'engine_failure')
      assert.equal(nope.run_id, 'does-not-exist')
    } finally { h.dispose() }
  })
})

// ---------------------------------------------------------------------------
// batch
// ---------------------------------------------------------------------------
test('batch: compact default, full mode, stdin sites, file input', async () => {
  await withEnv({ RAE_HOME: tmp('batch-home') }, async () => {
    const h = makeHarness()
    try {
      const r = await h.call('lens_batch', {
        prompt: 'Map {url}',
        sites: ['https://example.com/a', { url: 'https://example.com/b', prompt: 'Inspect {url} API', id: 'site-b' }],
      })
      assert.equal(r.status, 'ok')
      assert.equal(r.command, 'batch')
      assert.equal(r.exit_code, 0)
      assert.equal(r.count, 2)
      assert.equal(r.results.length, 2)
      assert.equal(r.summary.status, 'ok')
      assert.equal(r.summary.total, 2)
      assert.equal(r.summary.failed, 0)
      assert.equal(r.summary.event, undefined)
      assert.equal(r.summary.results_path, '/tmp/results.jsonl')
      assert.equal(r.error_kind, undefined)
      const first = r.results[0]
      assert.equal(first.index, 0)
      assert.equal(first.url, 'https://example.com/a')
      assert.equal(first.status, 'ok')
      assert.equal(first.outcome, 'ok')
      assert.equal(first.run_id, 'batch-run-0')
      assert.equal(first.script_path, '/tmp/batch-0/api_client.py')
      assert.equal(first.report, undefined)

      // Only validated fields are serialized; url is trimmed and unknown keys are dropped.
      const normalized = await h.call('lens_batch', {
        prompt: 'Map {url}', full: true,
        sites: [{ url: '  https://example.com/trim  ', id: ' site-trim ', extra: 'drop-me' }],
      })
      assert.equal(normalized.status, 'ok')
      assert.deepEqual(normalized.results[0].input, { url: 'https://example.com/trim', id: ' site-trim ' })
      assert.equal(first.usage.raw, undefined)
      assert.equal(first.usage.input_tokens, 1)
      assert.equal(first.usage.output_tokens, 2)
      assert.equal(first.report_summary.outcome, 'ok')
      assert.equal(first.report_summary.endpoint_count, 2)
      assert.ok(first.report_summary.report_chars > 50)
      const second = r.results[1]
      assert.equal(second.input.id, 'site-b')
      assert.equal(second.prompt, 'Inspect https://example.com/b API')
      assert.equal(second.index, 1)

      const full = await h.call('lens_batch', { prompt: 'Map {url}', sites: ['https://example.com/a'], full: true })
      assert.equal(full.status, 'ok')
      assert.equal(full.count, 1)
      assert.equal(full.results[0].report.endpoints.length, 2)
      assert.equal(full.results[0].usage.raw.padding.length, 500)
      assert.equal(full.results[0].report_summary, undefined)

      const file = path.join(tmp('batch-file'), 'sites.txt')
      writeFileSync(file, '# comment\nhttps://example.com/from-file\n', 'utf8')
      const fromFile = await h.call('lens_batch', { file, prompt: 'Map {url}' })
      assert.equal(fromFile.status, 'ok')
      assert.equal(fromFile.count, 1)
      assert.equal(fromFile.results[0].url, 'https://example.com/from-file')
    } finally { h.dispose() }
  })
})

test('batch: per-site failure keeps top-level status error and results; whole-batch refusal is flattened', async () => {
  const home = tmp('batch-errors-home')
  await withEnv({ RAE_HOME: home }, async () => {
    const h = makeHarness()
    try {
      const partial = await h.call('lens_batch', { prompt: '__partial__ {url}', sites: ['https://a.example', 'https://b.example'] })
      assert.equal(partial.status, 'error')
      assert.equal(partial.exit_code, 1)
      assert.equal(partial.error_kind, 'batch_failed')
      assert.ok(partial.error.includes('failed runs'))
      assert.equal(partial.count, 2)
      assert.equal(partial.results.length, 2)
      assert.equal(partial.results[0].status, 'ok')
      assert.equal(partial.results[1].status, 'error')
      assert.equal(partial.results[1].outcome, 'error')
      assert.equal(partial.results[1].error_kind, 'network')
      assert.equal(partial.results[1].error, 'simulated network failure')
      assert.equal(partial.results[1].reason, 'simulated failure')
      assert.equal(partial.summary.status, 'error')
      assert.equal(partial.summary.ok, 1)
      assert.equal(partial.summary.failed, 1)

      // upstream CLI misuse on a batch file: exit 2, stderr only -> error_kind misuse + extracted text
      const badFile = path.join(tmp('batch-badfile'), 'sites.txt')
      writeFileSync(badFile, 'https://example.com/no-prompt\n', 'utf8')
      const misuse = await h.call('lens_batch', { file: badFile })
      assert.equal(misuse.status, 'error')
      assert.equal(misuse.error_kind, 'misuse')
      assert.equal(misuse.exit_code, 2)
      assert.equal(misuse.command, 'batch')
      assert.equal(misuse.count, 0)
      assert.deepEqual(misuse.results, [])
      assert.equal(misuse.summary, null)
      assert.ok(misuse.error.startsWith('line 1 has no prompt'), misuse.error)
    } finally { h.dispose() }
  })

  // whole-batch refusal (isolation policy): one unindexed error result, no summary
  await withEnv({ RAE_HOME: tmp('batch-isolated-home'), RAE_ISOLATED: '1' }, async () => {
    const h = makeHarness()
    try {
      const refused = await h.call('lens_batch', { prompt: 'Map {url}', sites: ['https://example.com'] })
      assert.equal(refused.status, 'error')
      assert.equal(refused.exit_code, 1)
      assert.equal(refused.command, 'batch')
      assert.equal(refused.error_kind, 'config_invalid')
      assert.ok(refused.error.includes('isolated: sandbox unavailable'))
      assert.equal(refused.count, 0)
      assert.deepEqual(refused.results, [])
      assert.equal(refused.summary, null)
    } finally { h.dispose() }
  })
})

test('batch: argument validation (sites / prompt / parallel / costs / timeout)', async () => {
  const h = makeHarness()
  try {
    const bad = [
      {},
      { sites: [] },
      { sites: ['https://example.com'] },
      { sites: [{ url: 'https://example.com' }] },
      { prompt: '   ', sites: ['https://example.com'] },
      { prompt: 'x', sites: [123] },
      { prompt: 'x', sites: [null] },
      { prompt: 'x', sites: [{ url: 5 }] },
      { prompt: 'x', sites: ['   '] },
      { prompt: 'x', sites: ['http://a b'] },
      { prompt: 'x', sites: [{ url: 'https://example.com', prompt: 7 }] },
      { prompt: 'x', sites: [{ url: 'https://example.com', id: 7 }] },
      { prompt: 'x', sites: [{ url: 'https://example.com', prompt: '  ' }] },
      { prompt: 'x', sites: ['https://example.com'], parallel: 0 },
      { prompt: 'x', sites: ['https://example.com'], parallel: 17 },
      { prompt: 'x', sites: ['https://example.com'], parallel: 1.5 },
      { prompt: 'x', sites: ['https://example.com'], parallel: '2' },
      { prompt: 'x', sites: ['https://example.com'], maxCost: 0 },
      { prompt: 'x', sites: ['https://example.com'], maxCost: '0.5' },
      { prompt: 'x', sites: ['https://example.com'], maxTotalCost: 0 },
      { prompt: 'x', sites: ['https://example.com'], maxTotalCost: -1 },
      { prompt: 'x', sites: ['https://example.com'], timeoutS: 0 },
      { prompt: 'x', sites: ['https://example.com'], timeoutS: 7200 },
      { prompt: 'bad\u0000prompt', sites: ['https://example.com'] },
      { prompt: 'x', file: 'a.txt', sites: ['https://example.com'] },
      { file: '   ' },
    ]
    for (const args of bad) {
      const r = await h.call('lens_batch', args)
      assert.equal(r.status, 'error', JSON.stringify(args))
      assert.equal(r.error_kind, 'misuse', JSON.stringify(args))
      assert.equal(r.command, 'lens_batch')
      assert.equal(typeof r.error, 'string')
    }
    const both = await h.call('lens_batch', { prompt: 'x', file: 'a.txt', sites: ['https://example.com'] })
    assert.ok(both.error.includes('not both'))
    const noPrompt = await h.call('lens_batch', { sites: ['https://example.com'] })
    assert.ok(noPrompt.error.includes('has no prompt'))
  } finally { h.dispose() }
})

// ---------------------------------------------------------------------------
// timeouts / cancellation / process tree
// ---------------------------------------------------------------------------
test('agent: timeout returns structured timeout with progress from partial stdout', async () => {
  const h = makeHarness()
  try {
    const started = Date.now()
    const r = await withTimeout(h.call('lens_agent', { prompt: '__hang__ please search', timeoutS: 1 }), 12000, 'agent timeout')
    const elapsed = Date.now() - started
    assert.equal(r.status, 'error')
    assert.equal(r.error_kind, 'timeout')
    assert.equal(r.command, 'agent')
    assert.equal(r.timeout_ms, 1000)
    assert.ok(r.error.includes('timed out after 1000 ms'))
    assert.equal(r.progress.event_count, 2)
    assert.deepEqual(r.progress.counts, { run_started: 1, tool_start: 1 })
    assert.equal(r.progress.recent_events[1].name, 'browser_navigate')
    assert.equal(r.termination && r.termination.grace_ms, 150)
    assert.equal(r.exit_code, undefined)
    assert.ok(elapsed >= 950 && elapsed < 10000, 'unexpected elapsed ms: ' + elapsed)
  } finally { h.dispose() }
})

test('batch: timeout preserves completed site results and drops raw partial_result envelope', async () => {
  const home = tmp('batch-timeout-home')
  await withEnv({ RAE_HOME: home }, async () => {
    const h = makeHarness()
    try {
      const started = Date.now()
      const r = await withTimeout(h.call('lens_batch', {
        prompt: '__batchhang__ {url}', sites: ['https://a.example', 'https://b.example'], timeoutS: 1,
      }), 25000, 'batch timeout')
      const elapsed = Date.now() - started
      assert.equal(r.status, 'error')
      assert.equal(r.error_kind, 'timeout')
      assert.equal(r.command, 'batch')
      assert.equal(r.timeout_ms, 1000)
      assert.ok(r.error.includes('timed out after 1000 ms'))
      assert.equal(r.count, 1)
      assert.equal(r.results.length, 1)
      assert.equal(r.results[0].index, 0)
      assert.equal(r.results[0].status, 'ok')
      assert.equal(r.results[0].run_id, 'batch-run-0')
      assert.equal(r.results[0].report, undefined)
      assert.equal(r.results[0].report_summary.endpoint_count, 2)
      assert.equal(r.summary, null)
      assert.equal(r.progress, undefined)
      assert.equal(r.partial_result, undefined)
      assert.ok(elapsed >= 950 && elapsed < 10000, 'unexpected elapsed ms: ' + elapsed)
    } finally { h.dispose() }
  })
})

test('timeout budget: outer tool timeout strictly exceeds internal max plus grace and force reserve', () => {
  const budget = plugin.TIMEOUT_BUDGET
  assert.equal(budget.outerMs, 7_200_000)
  assert.equal(budget.internalMaxMs, 7_140_000)
  assert.equal(budget.timeoutSMax, 7_140)
  assert.equal(budget.graceMaxMs, 10_000)
  assert.equal(budget.batchGraceDefaultMs, 20_000)
  assert.equal(budget.batchGraceMaxMs, 22_000)
  assert.equal(budget.forceWaitMaxMs, 15_000)
  assert.ok(budget.batchGraceMaxMs + budget.forceWaitMaxMs + 10_000 <= budget.outerMs - budget.internalMaxMs)
  const defaults = plugin.normalizeConfig({})
  assert.equal(defaults.batchGraceMs, 20_000)
  assert.equal(defaults.defaultTimeoutMs, 1_800_000)
  const clamped = plugin.normalizeConfig({ batchGraceMs: 999_999, graceMs: 999_999, forceWaitMs: 999_999, defaultTimeoutMs: 9_999_999 })
  assert.equal(clamped.batchGraceMs, 22_000)
  assert.equal(clamped.graceMs, 10_000)
  assert.equal(clamped.forceWaitMs, 15_000)
  assert.equal(clamped.defaultTimeoutMs, 7_140_000)
  // zero remains valid for the two graces (immediate force) but not for forceWait.
  const zero = plugin.normalizeConfig({ graceMs: 0, batchGraceMs: 0, forceWaitMs: 0 })
  assert.equal(zero.graceMs, 0)
  assert.equal(zero.batchGraceMs, 0)
  assert.equal(zero.forceWaitMs, 12_000)
})

test('tree: timeout kills the whole Windows taskkill /T or POSIX process-group tree', async () => {
  const home = tmp('tree-home')
  const pidfile = path.join(tmp('tree-pids'), 'pids.txt')
  await withEnv({ RAE_HOME: home, FAKE_RAE_PIDFILE: pidfile }, async () => {
    const h = makeHarness()
    try {
      const r = await withTimeout(h.call('lens_agent', { prompt: '__tree__ spawn child', timeoutS: 1 }), 25000, 'tree timeout')
      assert.equal(r.status, 'error')
      assert.equal(r.error_kind, 'timeout')
      assert.equal(r.termination.forced, true)
      assert.equal(typeof r.termination.taskkill_exit_code, 'number')
      if (WIN) {
        // Console taskkill without /F returns 128; the terminator then forces immediately.
        assert.equal(r.termination.graceful_taskkill_exit_code, 128)
        assert.equal(r.termination.taskkill_exit_code, 0)
        assert.ok(Array.isArray(r.termination.snapshot_descendant_pids))
      }
      assert.ok(existsSync(pidfile), 'fake grandchild pid file missing')
      const pids = readFileSync(pidfile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(Number).filter(Number.isInteger)
      assert.ok(pids.length >= 1)
      let alive = true
      for (let i = 0; i < 50 && alive; i += 1) {
        await sleep(100)
        alive = pids.some((pid) => {
          try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
        })
      }
      if (alive) { for (const pid of pids) { try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ } } }
      assert.equal(alive, false, 'grandchild still alive: ' + pids.join(','))
    } finally { h.dispose() }
  })
})

if (WIN) test('tree: abort force-kills a live root without waiting for the snapshot and leaves no detached grandchild', async () => {
  const home = tmp('tree-drop-home')
  const pidfile = path.join(tmp('tree-drop-pids'), 'pids.txt')
  await withEnv({ RAE_HOME: home, FAKE_RAE_PIDFILE: pidfile, FAKE_RAE_DROP_MS: '2500' }, async () => {
    const h = makeHarness({ graceMs: 5000, forceWaitMs: 12000 })
    let grandchild = null
    const alive = (pid) => {
      try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
    }
    try {
      const controller = new AbortController()
      const pending = h.call('lens_agent', { prompt: '__tree__ __drop__ spawn child' }, { signal: controller.signal })
      let pids = []
      for (let i = 0; i < 60 && pids.length === 0; i += 1) {
        await sleep(15)
        if (existsSync(pidfile)) pids = readFileSync(pidfile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(Number).filter(Number.isInteger)
      }
      assert.ok(pids.length >= 1, 'detached grandchild pid was not written before abort')
      grandchild = pids[0]
      controller.abort()
      const r = await withTimeout(pending, 25000, 'tree abort with dropping root')
      assert.equal(r.status, 'error')
      assert.equal(r.error_kind, 'aborted')
      const t = r.termination
      assert.equal(typeof t, 'object')
      assert.equal(t.forced, true)
      // Console taskkill without /F returns 128 and escalates at once. The root's
      // self-exit timer is 2500ms (FAKE_RAE_DROP_MS), leaving the immediate /T /F
      // well over a second even when a slow taskkill plus the polite call take ~1s.
      // Root must die from /F (exit code 1), not its own process.exit(0) (exit 0).
      assert.equal(t.graceful_taskkill_exit_code, 128, JSON.stringify(t))
      assert.equal(t.force_skipped_root_exited, undefined, JSON.stringify(t))
      assert.equal(t.taskkill_exit_code, 0, JSON.stringify(t))
      assert.equal(t.exit_code !== 0, true, JSON.stringify(t))
      // The sweep awaited the snapshot before resolving, not just the root kill.
      assert.equal(typeof t.snapshot_exit_code, 'number', JSON.stringify(t))
      assert.equal(t.snapshot_timed_out, undefined, JSON.stringify(t))
      assert.equal(t.force_descendants_remaining, undefined, JSON.stringify(t))
      assert.equal(alive(grandchild), false, 'detached grandchild survived the awaited sweep: ' + grandchild)
    } finally {
      if (grandchild && alive(grandchild)) { try { process.kill(grandchild, 'SIGKILL') } catch { /* ignore */ } }
      h.dispose()
    }
  })
})

if (WIN) test('tree: sweep still kills an orphaned detached grandchild when the root exited before force()', async () => {
  const dir = tmp('orphan-tree')
  const pidfile = path.join(dir, 'grandchild.pid')
  // Root spawns a detached sleeper, records its pid, then exits on its own.
  const rootScript = [
    "const {spawn}=require('node:child_process')",
    "const fs=require('node:fs')",
    "const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',windowsHide:true})",
    "fs.writeFileSync(process.argv[1],String(c.pid))",
    "process.exit(0)",
  ].join(';')
  const root = spawn(process.execPath, ['-e', rootScript, pidfile], { stdio: 'ignore', windowsHide: true })
  let grandchild = null
  let terminator = null
  const alive = (pid) => {
    try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
  }
  try {
    const rootPid = root.pid
    await withTimeout(new Promise((resolve) => root.once('close', resolve)), 10000, 'orphan root self-exit')
    for (let i = 0; i < 100 && !existsSync(pidfile); i += 1) await sleep(10)
    grandchild = Number(readFileSync(pidfile, 'utf8').trim())
    assert.ok(Number.isInteger(grandchild) && grandchild > 0, 'grandchild pid missing')
    assert.equal(alive(grandchild), true, 'detached grandchild should outlive its root')
    // The root is already gone; taskkill /T on its pid cannot walk the tree anymore.
    terminator = createTerminator({
      child: { pid: rootPid, exitCode: 0, signalCode: null, emit() {} },
      posix: false,
      graceMs: 100,
      forceWaitMs: 12000,
    })
    await withTimeout(terminator.force(), 15000, 'orphan sweep')
    const t = terminator.diagnostics()
    assert.equal(t.forced, true)
    assert.equal(t.force_skipped_root_exited, true, JSON.stringify(t))
    assert.equal(t.taskkill_exit_code, undefined, JSON.stringify(t))
    assert.ok(Array.isArray(t.snapshot_descendant_pids) && t.snapshot_descendant_pids.includes(grandchild), JSON.stringify(t))
    assert.ok(Array.isArray(t.force_descendant_pids) && t.force_descendant_pids.includes(grandchild), JSON.stringify(t))
    assert.equal(t.descendant_taskkill_exit_code, 0, JSON.stringify(t))
    assert.equal(t.force_descendants_remaining, undefined, JSON.stringify(t))
    assert.equal(alive(grandchild), false, 'orphaned detached grandchild survived sweep: ' + grandchild)
  } finally {
    if (grandchild && alive(grandchild)) { try { process.kill(grandchild, 'SIGKILL') } catch { /* ignore */ } }
    if (terminator) terminator.dispose()
    try { root.kill() } catch { /* already exited */ }
  }
})

test('abort: external AbortSignal returns aborted and plugin dispose kills an active child', async () => {
  const h = makeHarness()
  try {
    const controller = new AbortController()
    const pending = h.call('lens_agent', { prompt: '__hang__ abort me' }, { signal: controller.signal })
    await sleep(500)
    controller.abort()
    const aborted = await withTimeout(pending, 12000, 'abort')
    assert.equal(aborted.status, 'error')
    assert.equal(aborted.error_kind, 'aborted')
    assert.equal(aborted.command, 'agent')
    assert.equal(aborted.progress.event_count, 2)
  } finally { h.dispose() }

  const h2 = makeHarness()
  const pending = h2.call('lens_agent', { prompt: '__hang__ dispose me' })
  await sleep(500)
  h2.dispose()
  assert.equal(h2.tools.size, 0)
  const disposed = await withTimeout(pending, 12000, 'dispose')
  assert.equal(disposed.status, 'error')
  assert.equal(disposed.error_kind, 'aborted')
  assert.equal(disposed.command, 'agent')
  assert.ok(disposed.error.includes('plugin disposed'))
})

// ---------------------------------------------------------------------------
// lens_config through the plugin
// ---------------------------------------------------------------------------
test('lens_config: policy keys are read-only, types enforced, valid patch merges, bad file fails closed', async () => {
  const home = tmp('cfg-plugin')
  await withEnv({ RAE_HOME: home }, async () => {
    const h = makeHarness()
    const file = path.join(home, 'config.json')
    try {
      const initial = await h.call('lens_config', {})
      assert.equal(initial.action, 'get')
      assert.equal(initial.exists, false)
      assert.deepEqual(initial.config, {})
      assert.equal(initial.error, undefined)
      for (const key of ['isolated', 'allowed_origins', 'isolated_model', 'sandbox']) assert.ok(initial.policy_keys_readonly.includes(key))

      for (const key of rae.POLICY_CONFIG_KEYS) {
        const value = key === 'isolated' || key === 'sandbox' ? true : (key === 'allowed_origins' ? ['https://example.com'] : 'local-model')
        const r = await h.call('lens_config', { action: 'set', patch: { [key]: value } })
        assert.equal(r.status, 'error', key)
        assert.equal(r.error_kind, 'misuse', key)
        assert.ok(r.error.includes('read-only') || r.error.includes('isolation policy'), r.error)
        assert.equal(existsSync(file), false, key + ' must not create config')
      }
      const mixed = await h.call('lens_config', { action: 'set', patch: { output_language: 'zh', isolated: false } })
      assert.equal(mixed.error_kind, 'misuse')
      assert.equal(existsSync(file), false)

      const cases = [
        [{ nope: 1 }, 'unknown keys'],
        [{ generate_cli: 'yes' }, 'invalid value types'],
        [{ output_language: 5 }, 'invalid value types'],
        [{ claude_setting_sources: 'user' }, 'invalid value types'],
        [{ hermes_max_turns: 1.5 }, 'invalid value types'],
        [{ sdk: null }, 'invalid value types'],
        [{}, 'patch is empty'],
      ]
      for (const [patch, needle] of cases) {
        const r = await h.call('lens_config', { action: 'set', patch })
        assert.equal(r.status, 'error', JSON.stringify(patch))
        assert.equal(r.error_kind, 'misuse', JSON.stringify(patch))
        assert.ok(r.error.includes(needle), r.error)
        assert.equal(existsSync(file), false, 'rejected patch must not write')
      }
      for (const args of [{ action: 'set' }, { action: 'set', patch: [] }, { action: 'set', patch: null }, { action: 'delete' }]) {
        const r = await h.call('lens_config', args)
        assert.equal(r.status, 'error')
        assert.equal(r.error_kind, 'misuse')
      }

      const saved = await h.call('lens_config', { action: 'set', patch: { output_language: 'zh-CN', generate_cli: true, claude_setting_sources: ['user'], hermes_max_turns: null } })
      assert.equal(saved.action, 'set')
      assert.deepEqual(saved.written, ['output_language', 'generate_cli', 'claude_setting_sources', 'hermes_max_turns'])
      assert.equal(saved.config.output_language, 'zh-CN')
      assert.equal(saved.config.generate_cli, true)
      assert.deepEqual(saved.config.claude_setting_sources, ['user'])
      assert.equal(saved.config.hermes_max_turns, null)
      const got = await h.call('lens_config', {})
      assert.equal(got.exists, true)
      assert.deepEqual(got.config, saved.config)
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), saved.config)

      const before = readFileSync(file, 'utf8')
      const badAgain = await h.call('lens_config', { action: 'set', patch: { generate_cli: 'no' } })
      assert.equal(badAgain.error_kind, 'misuse')
      const policyAgain = await h.call('lens_config', { action: 'set', patch: { sandbox: true } })
      assert.equal(policyAgain.error_kind, 'misuse')
      assert.equal(readFileSync(file, 'utf8'), before)

      const duplicateRaw = '{"isolated": false, "isolated": true, "output_language": "zh"}'
      writeFileSync(file, duplicateRaw, 'utf8')
      const dupGet = await h.call('lens_config', {})
      assert.deepEqual(dupGet.duplicate_keys, ['isolated'])
      assert.ok(dupGet.error.includes('sets JSON object key(s) twice'))
      assert.deepEqual(dupGet.config, {})
      const dupSet = await h.call('lens_config', { action: 'set', patch: { generate_cli: false } })
      assert.equal(dupSet.status, 'error')
      assert.equal(dupSet.error_kind, 'config_invalid')
      assert.ok(dupSet.error.includes('unreadable'))
      assert.equal(readFileSync(file, 'utf8'), duplicateRaw)
    } finally { h.dispose() }
  })
})

// ---------------------------------------------------------------------------
// runner
// ---------------------------------------------------------------------------
let passed = 0
let failed = 0
let skipped = 0
const failures = []
for (const item of tests) {
  if (item.skip) {
    skipped += 1
    console.log('SKIP ' + item.name)
    continue
  }
  try {
    await item.fn()
    passed += 1
    console.log('PASS ' + item.name)
  } catch (error) {
    failed += 1
    failures.push({ name: item.name, error })
    console.log('FAIL ' + item.name)
  }
}
for (const key of ENV_KEYS) {
  if (savedEnv[key] === undefined) delete process.env[key]
  else process.env[key] = savedEnv[key]
}
try { rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { /* temp cleanup is best effort */ }
console.log('')
console.log('hermetic tests: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped')
for (const failure of failures) {
  console.log('')
  console.log('--- ' + failure.name)
  console.log(failure.error && failure.error.stack ? failure.error.stack : String(failure.error))
}
process.exit(failed ? 1 : 0)
