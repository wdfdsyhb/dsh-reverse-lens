// Graceful-then-force process-tree terminator shared by one runProcess child.
// Zero runtime dependencies: only Node built-ins.
//
// Windows: `taskkill /T` can only walk the tree of a live root. A grandchild
// spawned with detached:true survives when the root exits during the grace
// period, so termination start snapshots the Win32_Process tree (ProcessId,
// ParentProcessId, CreationDate FILETIME) through Get-CimInstance. At force
// time a live root is killed with `/PID <root> /T /F` right away, concurrently
// with the still-running snapshot, so a hung root does not stay alive behind a
// slow WMI query. Once the snapshot returns, every descendant that is still
// alive is swept with `taskkill.exe /PID <p1> /PID <p2> /F`.
import { spawn } from 'node:child_process'
import path from 'node:path'

// Cold Get-CimInstance on busy Windows hosts has been measured at ~6s; a 5s
// cutoff silently produced an empty snapshot and let detached grandchildren live.
// Keep this below the default forceWaitMs (12s) so a timed-out snapshot still
// leaves the force wait a clean, bounded finish.
const SNAPSHOT_TIMEOUT_MS = 10_000
const DIAG_TEXT_LIMIT = 500

// Single-line ASCII-only PowerShell. Prints one process per line:
//   <ProcessId> <ParentProcessId> <CreationDate.ToFileTimeUtc()>
// FileTime ticks exceed Number.MAX_SAFE_INTEGER, so they are parsed as BigInt.
const SNAPSHOT_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "$rows = Get-CimInstance Win32_Process | ForEach-Object { $t=''; if ($null -ne $_.CreationDate) { try { $t = $_.CreationDate.ToFileTimeUtc() } catch { $t = '' } }; '' + $_.ProcessId + ' ' + $_.ParentProcessId + ' ' + $t }",
  "$rows -join [Environment]::NewLine",
].join('; ')

function windowsSystemPath(...segments) {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
  return path.join(root, ...segments)
}

function windowsTaskkillPath() {
  return windowsSystemPath('System32', 'taskkill.exe')
}

function windowsPowerShellPath() {
  return windowsSystemPath('System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

// taskkill / powershell localised stderr is GBK on this platform. Decode raw
// Buffer chunks explicitly; TextDecoder('gbk') falls back to UTF-8 if the
// runtime was built without GBK support.
function decodeGbk(bytes) {
  if (!bytes || bytes.length === 0) return ''
  try {
    return new TextDecoder('gbk').decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

function diagnosticText(chunks) {
  return decodeGbk(Buffer.concat(chunks)).trim().slice(0, DIAG_TEXT_LIMIT)
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return Boolean(error && error.code === 'EPERM')
  }
}

// Recursively collect descendants of rootPid. When the root itself is in the
// snapshot, drop rows created before the root (stale ParentProcessId matches).
function parseProcessSnapshot(stdout, rootPid) {
  const rows = []
  let malformed = 0
  const text = typeof stdout === 'string' ? stdout : ''
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    if (parts.length < 2) { malformed += 1; continue }
    const pid = Number(parts[0])
    const ppid = Number(parts[1])
    if (pid === 0) continue // System Idle Process row (0 0 <filetime>) is normal
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0) {
      malformed += 1
      continue
    }
    let creation = null
    if (parts[2] && /^\d+$/.test(parts[2])) {
      try { creation = BigInt(parts[2]) } catch { creation = null }
    }
    rows.push({ pid, ppid, creation })
  }
  const byPid = new Map()
  const childrenByParent = new Map()
  for (const row of rows) {
    if (!byPid.has(row.pid)) byPid.set(row.pid, row)
    let list = childrenByParent.get(row.ppid)
    if (!list) { list = []; childrenByParent.set(row.ppid, list) }
    list.push(row)
  }
  const rootRow = byPid.get(rootPid)
  const rootPresent = Boolean(rootRow)
  const rootCreation = rootRow && rootRow.creation !== null ? rootRow.creation : null
  const seen = new Set([rootPid])
  const descendants = []
  const queue = [rootPid]
  for (let index = 0; index < queue.length; index += 1) {
    const parent = queue[index]
    const list = childrenByParent.get(parent)
    if (!list) continue
    for (const row of list) {
      if (seen.has(row.pid)) continue
      if (rootCreation !== null && row.creation !== null && row.creation < rootCreation) continue
      seen.add(row.pid)
      descendants.push({ pid: row.pid, ppid: parent, creation: row.creation })
      queue.push(row.pid)
    }
  }
  return { descendants, rootPresent, malformed }
}

/**
 * Graceful-then-force process-tree terminator shared by one runProcess child.
 * All timers and helper processes it owns are bounded and cleared in dispose().
 */
export function createTerminator({ child, posix, graceMs, forceWaitMs }) {
  const info = {}
  const rootPid = child && child.pid
  const isPosix = Boolean(posix)
  let graceTimer = null
  let waitTimer = null
  let started = false
  let forced = false
  let disposed = false
  let forcePromise = null
  let snapshotPromise = null
  let cancelSnapshot = null
  let gracefulCmd = null
  const grace = Number.isFinite(graceMs) && graceMs >= 0 ? graceMs : 3000
  const wait = Number.isFinite(forceWaitMs) && forceWaitMs > 0 ? forceWaitMs : 12_000

  const alive = () => child.exitCode === null && child.signalCode === null
  const rootAlive = () => alive() && isProcessAlive(rootPid)

  const clearGraceTimer = () => {
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null }
  }

  const scheduleFinalizeFallback = () => {
    if (waitTimer || disposed) return
    waitTimer = setTimeout(() => {
      waitTimer = null
      if (disposed) return
      info.close_timed_out = true
      child.emit('__rl_force_timeout__')
    }, wait)
  }

  // --- Windows snapshot -----------------------------------------------------
  const startSnapshot = () => {
    if (!Number.isSafeInteger(rootPid) || rootPid <= 0) {
      info.snapshot_skipped = 'no_root_pid'
      return Promise.resolve({ descendants: [], rootPresent: false })
    }
    return new Promise((resolve) => {
      let settled = false
      let timer = null
      let snap = null
      const finish = (result) => {
        if (settled) return
        settled = true
        if (timer) { clearTimeout(timer); timer = null }
        cancelSnapshot = null
        resolve(result)
      }
      try {
        snap = spawn(windowsPowerShellPath(), [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-Command', SNAPSHOT_SCRIPT,
        ], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (error) {
        info.snapshot_error = error && error.message ? error.message : String(error)
        finish({ descendants: [], rootPresent: false })
        return
      }
      const outChunks = []
      const errChunks = []
      let spawnError = null
      snap.stdout?.on('data', (chunk) => { outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
      snap.stderr?.on('data', (chunk) => { errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
      timer = setTimeout(() => {
        if (settled) return
        info.snapshot_timed_out = true
        try { snap.kill() } catch { /* ignore */ }
        finish({ descendants: [], rootPresent: false, timedOut: true })
      }, SNAPSHOT_TIMEOUT_MS)
      // Only a dispose() with no force in flight cancels the helper; an in-flight
      // force sweep keeps awaiting the snapshot even after dispose().
      cancelSnapshot = () => {
        if (settled) return
        try { snap.kill() } catch { /* ignore */ }
        finish({ descendants: [], rootPresent: false, cancelled: true })
      }
      snap.on('error', (error) => {
        spawnError = error
        info.snapshot_error = error && error.message ? error.message : String(error)
        finish({ descendants: [], rootPresent: false, error: info.snapshot_error })
      })
      snap.on('close', (code, signal) => {
        if (settled || spawnError) return
        const stderr = diagnosticText(errChunks)
        if (typeof code === 'number') info.snapshot_exit_code = code
        if (stderr) info.snapshot_stderr = stderr
        if (code !== 0) {
          info.snapshot_error = 'powershell snapshot exited with code ' + code + (signal ? ' signal ' + signal : '')
          finish({ descendants: [], rootPresent: false })
          return
        }
        let parsed
        try {
          parsed = parseProcessSnapshot(Buffer.concat(outChunks).toString('utf8'), rootPid)
        } catch (error) {
          info.snapshot_error = 'snapshot parse failed: ' + (error && error.message ? error.message : String(error))
          finish({ descendants: [], rootPresent: false })
          return
        }
        if (parsed.malformed > 0) info.snapshot_malformed_lines = parsed.malformed
        info.snapshot_root_present = parsed.rootPresent
        info.snapshot_descendant_pids = parsed.descendants.map((entry) => entry.pid)
        finish({ descendants: parsed.descendants, rootPresent: parsed.rootPresent })
      })
    })
  }

  const ensureSnapshot = () => {
    if (!snapshotPromise) snapshotPromise = startSnapshot()
    return snapshotPromise
  }

  // --- Windows taskkill -----------------------------------------------------
  // Resolves (never rejects) with the real exit code / decoded stderr.
  const spawnTaskkill = (args) => new Promise((resolve) => {
    let killer
    try {
      killer = spawn(windowsTaskkillPath(), args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      })
    } catch (error) {
      resolve({ code: null, signal: null, stderr: '', error })
      return
    }
    const errChunks = []
    let settled = false
    let spawnError = null
    const finish = (code, signal) => {
      if (settled) return
      settled = true
      resolve({
        code: typeof code === 'number' ? code : null,
        signal: signal || null,
        stderr: diagnosticText(errChunks),
        error: spawnError,
      })
    }
    killer.stderr?.on('data', (chunk) => { errChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) })
    killer.on('error', (error) => { spawnError = error; finish(null, null) })
    killer.on('close', (code, signal) => { finish(code, signal) })
  })

  const sendGracefulWindows = () => {
    if (!rootAlive()) return
    const cmd = spawnTaskkill(['/PID', String(rootPid), '/T'])
    gracefulCmd = cmd
    cmd.then((result) => {
      if (result.code !== null) info.graceful_taskkill_exit_code = result.code
      if (result.stderr) info.graceful_taskkill_stderr = result.stderr
      if (result.error) info.graceful_error = result.error.message
      // Console programs reject taskkill without /F (exit 128). Do not sit out
      // the rest of the grace period when the polite attempt already failed.
      if (result.code !== 0 && !forced && !disposed) force()
    })
  }

  const sendGracefulPosix = () => {
    if (!alive()) return
    try {
      process.kill(-rootPid, 'SIGINT')
    } catch {
      try { child.kill('SIGINT') } catch { /* already gone */ }
    }
  }

  const forceKillPosix = () => {
    // The process-group id stays valid while any grandchild lives, even after the root exited.
    if (Number.isSafeInteger(rootPid) && rootPid > 0) {
      try {
        process.kill(-rootPid, 'SIGKILL')
      } catch (error) {
        if (error && error.code !== 'ESRCH') info.force_group_error = error.message
      }
    }
    if (alive()) {
      try {
        child.kill('SIGKILL')
      } catch (error) {
        if (error && error.code !== 'ESRCH') info.force_child_error = error.message
      }
    }
  }

  const runWindowsSweep = async (snapshot, pendingGraceful) => {
    try {
      // Every kill command is awaited, including a still-running polite attempt.
      if (pendingGraceful) { try { await pendingGraceful } catch { /* resolves only */ } }

      // Start the forced root-tree kill immediately, in parallel with the snapshot,
      // rather than queuing it behind a cold Get-CimInstance (seconds on a busy host).
      // The snapshot already began at termination start, so detached descendants are
      // still captured; awaiting both keeps "resolved means swept" and full diagnostics.
      let rootKill = Promise.resolve(null)
      if (rootAlive()) {
        rootKill = spawnTaskkill(['/PID', String(rootPid), '/T', '/F'])
      } else {
        info.force_skipped_root_exited = true
      }
      const [result, snap] = await Promise.all([rootKill, snapshot])
      if (result) {
        if (result.code !== null) info.taskkill_exit_code = result.code
        if (result.stderr) info.taskkill_stderr = result.stderr
        if (result.error) info.force_error = result.error.message
      }
      const descendants = snap && Array.isArray(snap.descendants) ? snap.descendants : []

      // taskkill returns 128 when any /PID list entry is already gone; only
      // include snapshot descendants that are verifiably alive right now.
      const survivors = []
      for (const entry of descendants) {
        if (!entry || !Number.isSafeInteger(entry.pid) || entry.pid === rootPid) continue
        if (isProcessAlive(entry.pid)) survivors.push(entry.pid)
      }
      if (survivors.length > 0) {
        info.force_descendant_pids = survivors.slice()
        const args = []
        for (const pid of survivors) args.push('/PID', String(pid))
        args.push('/F')
        const result = await spawnTaskkill(args)
        if (result.code !== null) info.descendant_taskkill_exit_code = result.code
        if (result.stderr) info.descendant_taskkill_stderr = result.stderr
        if (result.error) info.descendant_taskkill_error = result.error.message
        const remaining = survivors.filter((pid) => isProcessAlive(pid))
        if (remaining.length > 0) info.force_descendants_remaining = remaining
      }
    } catch (error) {
      info.force_internal_error = error && error.message ? error.message : String(error)
    }
  }

  const force = () => {
    if (forcePromise) return forcePromise
    if (disposed) {
      forcePromise = Promise.resolve()
      return forcePromise
    }
    forced = true
    info.forced = true
    clearGraceTimer()
    if (isPosix) {
      forceKillPosix()
      scheduleFinalizeFallback()
      forcePromise = Promise.resolve()
      return forcePromise
    }
    // Launch the snapshot if termination started with force directly (dispose path).
    const snapshot = ensureSnapshot()
    const pendingGraceful = gracefulCmd
    scheduleFinalizeFallback()
    forcePromise = runWindowsSweep(snapshot, pendingGraceful)
    return forcePromise
  }

  const start = () => {
    if (disposed || started) return
    started = true
    info.grace_ms = grace
    // Snapshot BEFORE any kill so a root that exits during grace is still covered.
    if (!isPosix) ensureSnapshot()
    if (forced) return
    if (isPosix) sendGracefulPosix()
    else sendGracefulWindows()
    if (disposed || forced) return
    graceTimer = setTimeout(() => {
      graceTimer = null
      if (disposed || forced) return
      force()
    }, grace)
  }

  return {
    diagnostics() {
      return { ...info, grace_ms: grace }
    },
    note(key, value) {
      if (value !== null && value !== undefined) info[key] = value
    },
    start,
    force,
    dispose() {
      disposed = true
      clearGraceTimer()
      if (waitTimer) { clearTimeout(waitTimer); waitTimer = null }
      // An in-flight force sweep still needs the snapshot; only an idle helper is cancelled.
      if (!forced && cancelSnapshot) cancelSnapshot()
    },
  }
}
