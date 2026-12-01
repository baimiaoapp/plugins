import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createCredentialStore, createOAuthClient } from '../../mcp/baimiao-oauth.mjs'

const [operation, credential_path, resource_url] = process.argv.slice(2)
const storage = createCredentialStore({ credential_path })
if (operation === 'hold-lock') {
  await storage.withLock(async () => {
    process.send('locked')
    await delay(10_000)
  })
} else if (operation === 'pending-peer') {
  const peer = createOAuthClient({ storage, resource_url, client_id: 'test-client',
    fetch_impl: () => assert.fail('A peer must wait for the pending save before contacting the issuer') })
  await assert.rejects(peer.status(), { code: 'OAUTH_BUSY' })
  process.disconnect()
} else if (operation === 'pending-owner') {
  const oauth = createOAuthClient({ storage: { ...storage, write() {
    throw Object.assign(new Error('Cannot save rotated credential'), { code: 'ENOSPC' })
  } }, resource_url, client_id: 'test-client' })
  await assert.rejects(oauth.status(), { code: 'OAUTH_SAVE_PENDING' })
  process.send('pending')
  await new Promise(resolve => process.once('message', resolve))
} else {
  const oauth = createOAuthClient({ storage, resource_url, client_id: 'test-client' })
  process.send('ready')
  await new Promise(resolve => process.once('message', resolve))
  const status = await oauth.status()
  if (!status.authenticated || status.login_required) throw new Error('Shared credential failed to refresh.')
  process.disconnect()
}
