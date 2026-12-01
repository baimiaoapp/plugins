import { setTimeout as delay } from 'node:timers/promises'
import { createCredentialStore, createOAuthClient } from '../../mcp/baimiao-oauth.mjs'

const [operation, credential_path, resource_url] = process.argv.slice(2)
const storage = createCredentialStore({ credential_path })
if (operation === 'hold-lock') {
  await storage.withLock(async () => {
    process.send('locked')
    await delay(10_000)
  })
} else {
  const oauth = createOAuthClient({ storage, resource_url, client_id: 'test-client' })
  process.send('ready')
  await new Promise(resolve => process.once('message', resolve))
  const status = await oauth.status()
  if (!status.authenticated || status.login_required) throw new Error('Shared credential failed to refresh.')
  process.disconnect()
}
