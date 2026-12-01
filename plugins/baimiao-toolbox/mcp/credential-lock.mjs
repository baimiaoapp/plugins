// Contenders publish a numbered ticket before touching the shared OAuth credential.
// The choosing marker closes the race between reading the last ticket and publishing ours
// (Lamport's bakery algorithm). Each marker belongs to one acquisition, even within a PID.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const unfinishedCleanup = new Set()
let selfIdentity

// Linux exposes a boot ID and process start ticks directly. On macOS and Windows
// the native process query returns the start time. No credential enters the query.
async function processIdentity(pid) {
  if (process.platform === 'linux') {
    const [bootId, ticks] = await Promise.all([
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'), linuxStartTicks(pid, '/proc'),
    ])
    return `${bootId.trim()}-${ticks}`
  }
  return String(await processStartMs(pid))
}

async function linuxStartTicks(pid, procRoot) {
  const processStat = await readFile(path.join(procRoot, String(pid), 'stat'), 'utf8')
  // The comm field is parenthesized and may contain spaces and closing parentheses.
  const ticks = processStat.slice(processStat.lastIndexOf(')') + 2).split(' ')[19]
  if (!/^\d+$/.test(ticks) || !Number.isSafeInteger(Number(ticks))) throw new Error('Invalid process start time.')
  return Number(ticks)
}

export async function linuxProcessStartMs(pid, procRoot = '/proc') {
  const [ticks, systemStat, auxv] = await Promise.all([
    linuxStartTicks(pid, procRoot), readFile(path.join(procRoot, 'stat'), 'utf8'),
    readFile(path.join(procRoot, 'self', 'auxv')),
  ])
  const boot = /^btime (\d+)$/m.exec(systemStat)
  if (!boot) throw new Error('Linux boot time is unavailable.')
  // Linux auxv entries are pairs of native unsigned longs. AT_CLKTCK is the
  // kernel-supplied rate for /proc/<pid>/stat, including on non-100 Hz ABIs.
  const Word = process.arch.includes('64') || process.arch === 's390x' ? BigUint64Array : Uint32Array
  const words = new Word(Uint8Array.from(auxv).buffer)
  for (let i = 0; i + 1 < words.length && Number(words[i]) !== 0; i += 2) {
    if (Number(words[i]) !== 17) continue
    const hz = Number(words[i + 1])
    if (Number.isSafeInteger(hz) && hz > 0) return Number(boot[1]) * 1000 + ticks * 1000 / hz
    break
  }
  throw new Error('Linux clock tick rate is unavailable.')
}

async function processStartMs(pid) {
  if (process.platform === 'linux') return linuxProcessStartMs(pid)
  if (process.platform === 'win32') {
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `[DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`],
    { windowsHide: true, timeout: 5000 })
    if (!/^\d+$/.test(stdout.trim())) throw new Error('Invalid process start time.')
    return Number(stdout.trim())
  }
  const { stdout } = await exec(process.platform === 'darwin' ? '/bin/ps' : 'ps', ['-p', String(pid), '-o', 'lstart='], {
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' }, timeout: 5000,
  })
  const start = Date.parse(`${stdout.trim()} GMT`)
  if (!Number.isFinite(start)) throw new Error('Invalid process start time.')
  return start
}

async function staleOwner(pid, identity, marker) {
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (error.code === 'ESRCH') return true
    if (error.code !== 'EPERM') throw error
  }
  try {
    if (identity) return identity !== await processIdentity(pid)
    // Empty 0.6.1 tickets have no identity. A process started after publication
    // cannot own that ticket. A live or unverifiable owner keeps priority.
    return await processStartMs(pid) > (await stat(marker)).mtimeMs
  } catch {
    return false
  }
}

export async function withCredentialLock(credentialPath, operation, rotation) {
  // The owner serializes its calls. Reuse its original ticket so peers (including
  // older versions) cannot exchange the spent grant before it finishes saving.
  let marker = rotation?.ticket
  if (marker) {
    // The owner may have restored a different filesystem while repairing storage.
    try { await stat(marker) } catch (error) {
      if (error.code !== 'ENOENT') throw error
      rotation.ticket = undefined
      marker = undefined
    }
  }
  marker ??= await acquireTicket(`${credentialPath}.lock`)
  let failed = false
  try {
    return await operation()
  } catch (error) {
    failed = true
    throw error
  } finally {
    if (rotation?.pending()) {
      rotation.ticket = marker
      if (!marker.endsWith('.pending')) {
        // Keep the same ticket number and owner. A read-only mount can prevent
        // this advisory rename; the original ticket still excludes every peer.
        try {
          await rename(marker, marker + '.pending')
          rotation.ticket = marker + '.pending'
        } catch {}
      }
    } else {
      if (rotation) rotation.ticket = undefined
      try { await releaseTicket(marker) } catch (error) { if (!failed) throw error }
    }
  }
}

async function acquireTicket(directory) {
  // Only finished acquisitions are registered. Other tickets in this PID can be live.
  for (const marker of unfinishedCleanup) {
    if (path.dirname(marker) === directory) await releaseTicket(marker)
  }
  selfIdentity ??= processIdentity(process.pid).catch(() => '')
  const identity = await selfIdentity
  const owner = `${process.pid}-${randomUUID()}~${identity}`
  await mkdir(directory, { recursive: true, mode: 0o700 })
  let marker = path.join(directory, `0.${owner}`)
  await writeFile(marker, '', { flag: 'wx', mode: 0o600 })
  try {
    const entries = await readdir(directory)
    const ticket = 1 + entries.reduce((max, entry) => Math.max(max, Number.parseInt(entry, 10) || 0), 0)
    const numbered = path.join(directory, `${ticket}.${owner}`)
    await rename(marker, numbered)
    marker = numbered
    const deadline = Date.now() + 8 * 60_000
    const checkedUntil = new Map()
    for (;;) {
      let waiting = false
      for (const entry of await readdir(directory)) {
        const [number, other] = entry.split('.')
        if (!other || other === owner || Number(number) > ticket || (Number(number) === ticket && other > owner)) continue
        const pid = Number(other.split('-')[0])
        if (!Number.isSafeInteger(pid) || pid <= 0) continue
        const otherMarker = path.join(directory, entry)
        if (unfinishedCleanup.has(otherMarker)) {
          await releaseTicket(otherMarker)
          continue
        }
        if ((checkedUntil.get(other) ?? 0) <= Date.now()) {
          if (await staleOwner(pid, other.split('~')[1], otherMarker)) {
            await removeMarker(otherMarker)
            continue
          }
          checkedUntil.set(other, Date.now() + 1000)
        }
        if (entry.endsWith('.pending')) {
          const message = 'Another Baimiao MCP instance must finish saving its refreshed credential. Retry after it recovers.'
          throw Object.assign(new Error(message), { code: 'OAUTH_BUSY', publicMessage: message })
        }
        waiting = true
      }
      if (!waiting) return marker
      if (Date.now() >= deadline) {
        throw Object.assign(new Error('Baimiao authorization is busy. Retry the operation.'), {
          code: 'OAUTH_BUSY', publicMessage: 'Baimiao authorization is busy. Retry the operation.',
        })
      }
      await delay(40 + Math.random() * 40)
    }
  } catch (error) {
    await releaseTicket(marker).catch(() => {})
    throw error
  }
}

async function releaseTicket(marker) {
  try {
    await removeMarker(marker)
    unfinishedCleanup.delete(marker)
  } catch (error) {
    unfinishedCleanup.add(marker)
    throw error
  }
}

async function removeMarker(marker) {
  try { await unlink(marker) } catch (error) { if (error.code !== 'ENOENT') throw error }
}
