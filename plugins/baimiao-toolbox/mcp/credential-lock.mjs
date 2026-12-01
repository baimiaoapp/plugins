// Contenders publish a numbered ticket before touching the shared OAuth credential.
// The choosing marker closes the race between reading the last ticket and publishing ours
// (Lamport's bakery algorithm). Each marker belongs to one acquisition, even within a PID.
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function withCredentialLock(credentialPath, operation) {
  const directory = `${credentialPath}.lock`
  const owner = `${process.pid}-${randomUUID()}`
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
    for (;;) {
      let waiting = false
      for (const entry of await readdir(directory)) {
        const [number, other] = entry.split('.')
        if (!other || other === owner || Number(number) > ticket || (Number(number) === ticket && other > owner)) continue
        const pid = Number(other.split('-')[0])
        if (!Number.isSafeInteger(pid) || pid <= 0) continue
        try {
          process.kill(pid, 0)
        } catch (error) {
          if (error.code === 'ESRCH') {
            await removeMarker(path.join(directory, entry))
            continue
          }
          if (error.code !== 'EPERM') throw error
        }
        waiting = true
      }
      if (!waiting) return await operation()
      if (Date.now() >= deadline) {
        throw Object.assign(new Error('Baimiao authorization is busy. Retry the operation.'), {
          code: 'OAUTH_BUSY', publicMessage: 'Baimiao authorization is busy. Retry the operation.',
        })
      }
      await delay(40 + Math.random() * 40)
    }
  } finally {
    await removeMarker(marker)
  }
}

async function removeMarker(marker) {
  try { await unlink(marker) } catch (error) { if (error.code !== 'ENOENT') throw error }
}
