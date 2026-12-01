import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import http from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { linuxProcessStartMs } from '../mcp/credential-lock.mjs'
import { createBaimiaoServer } from '../mcp/baimiao-server.mjs'
import { createAdapter } from '../mcp/baimiao-http-adapter.mjs'
import { createCredentialStore, createOAuthClient, createPkce } from '../mcp/baimiao-oauth.mjs'

const root = await mkdtemp(path.join(os.tmpdir(), 'baimiao-oauth-test-'))
const resource = 'https://service.example/mcp'
const issuer = 'https://identity.example/oauth'
const endpoints = {
  protected: `${resource}/.well-known/oauth-protected-resource`,
  metadata: 'https://identity.example/api/oauth/.well-known/oauth-authorization-server',
  authorize: `${issuer}/authorize`, token: `${issuer}/token`, revoke: `${issuer}/revoke`,
}
const access_one = 'access-token-one'
const access_two = 'access-token-two'
const refresh_one = 'refresh-token-one'
const refresh_two = 'refresh-token-two'

try {
  const rfc_verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
  const pkce = await createPkce({ random_bytes: () => Buffer.from(rfc_verifier, 'base64url') })
  assert.equal(pkce.verifier, rfc_verifier)
  assert.equal(pkce.challenge, 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')

  let challenge
  let code_requests = 0
  let revoke_requests = 0
  const storage = createCredentialStore({ credential_path: path.join(root, 'first', 'oauth.json') })
  const fetch_impl = async (url, init = {}) => {
    assert(init.signal instanceof AbortSignal)
    if (String(url) === endpoints.protected) return jsonResponse({ resource, authorization_servers: [issuer] })
    if (String(url) === endpoints.metadata) return jsonResponse(metadata())
    if (String(url) === endpoints.token) {
      const body = new URLSearchParams(init.body)
      assert.equal(body.get('grant_type'), 'authorization_code')
      assert.equal(body.get('resource'), resource)
      assert.equal(challengeFor(body.get('code_verifier')), challenge)
      code_requests += 1
      return jsonResponse({ access_token: access_one, refresh_token: refresh_one, token_type: 'Bearer', expires_in: 600, scope: 'documents:process' })
    }
    if (String(url) === endpoints.revoke) {
      revoke_requests += 1
      const body = new URLSearchParams(init.body)
      assert.equal(body.get('token'), refresh_one)
      return new Response('', { status: 200 })
    }
    throw new Error(`Unexpected test URL: ${String(url)}`)
  }
  const oauth = createOAuthClient({
    fetch_impl, storage, resource_url: resource, client_id: 'test-client',
    open_url: async (authorization_url) => {
      const url = new URL(authorization_url)
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
      challenge = url.searchParams.get('code_challenge')
      const callback = new URL(url.searchParams.get('redirect_uri'))
      callback.searchParams.set('code', 'one-time-code')
      callback.searchParams.set('state', url.searchParams.get('state'))
      assert.equal((await fetch(callback)).status, 200)
    },
  })
  assert.deepEqual(await oauth.status(), { authenticated: false, login_required: true, reason: 'not_signed_in' })
  const login_status = await oauth.login()
  assert.equal(login_status.login_required, false)
  assert.equal(login_status.auto_refresh, true)
  assert.equal(login_status.access_token_expires_at, login_status.expires_at)
  assert.deepEqual(await oauth.status(), login_status)
  assert.deepEqual(await oauth.login(), login_status)
  assert.equal(code_requests, 1)
  const saved = await storage.read()
  assert.deepEqual(Object.keys(saved).sort(), ['access_token', 'audience', 'client_id', 'expires_at', 'issuer', 'refresh_expires_at', 'refresh_token', 'scope', 'token_type'])
  assert((await readFile(storage.path, 'utf8')).includes(access_one))
  const info = await stat(storage.path)
  if (process.platform !== 'win32') assert.equal(info.mode & 0o077, 0)

  const legacy_storage = createCredentialStore({ credential_path: path.join(root, 'legacy', 'oauth.json') })
  await legacy_storage.write({ ...saved, client_id: 'baimiao-stdio', scope: 'mcp:tools' })
  const migrated_oauth = createOAuthClient({ fetch_impl, storage: legacy_storage, resource_url: resource, client_id: 'test-client' })
  assert.deepEqual(await migrated_oauth.status(), { authenticated: false, login_required: true, reason: 'reauthorize' })
  assert.equal(await legacy_storage.read(), null)

  assert.deepEqual(await oauth.logout(), { authenticated: false, credentials_removed: true })
  assert.equal(revoke_requests, 1)

  let now = Date.now()
  let refresh_requests = 0
  let refresh_body
  let rotate_refresh_token = true
  const refresh_storage = createCredentialStore({ credential_path: path.join(root, 'refresh', 'oauth.json') })
  await refresh_storage.write({ ...saved, access_token: access_one, refresh_token: refresh_one, expires_at: now + 1, refresh_expires_at: now + 86_400_000 })
  const refresh_fetch = async (url, init = {}) => {
    if (String(url) === endpoints.protected) return jsonResponse({ resource, authorization_servers: [issuer] })
    if (String(url) === endpoints.metadata) return jsonResponse(metadata())
    if (String(url) === endpoints.token) {
      refresh_body = new URLSearchParams(init.body)
      refresh_requests += 1
      return jsonResponse({
        access_token: access_two,
        ...(rotate_refresh_token ? { refresh_token: refresh_two, refresh_token_expires_in: 2_592_000 } : {}),
        token_type: 'Bearer', expires_in: 1_800, scope: 'documents:process',
      })
    }
    throw new Error('Unexpected refresh URL')
  }
  const refresh_oauth = createOAuthClient({ fetch_impl: refresh_fetch, storage: refresh_storage, resource_url: resource, client_id: 'test-client', now: () => now })
  assert.equal((await refresh_oauth.getAuthorizationHeaders()).authorization, `Bearer ${access_two}`)
  assert.equal(refresh_body.get('grant_type'), 'refresh_token')
  assert.equal(refresh_body.get('refresh_token'), refresh_one)
  assert.equal((await refresh_storage.read()).refresh_token, refresh_two)

  await refresh_storage.write({ ...saved, access_token: access_one, refresh_token: refresh_one, expires_at: now + 1, refresh_expires_at: now + 86_400_000 })
  refresh_requests = 0
  const concurrent = await Promise.all([refresh_oauth.getAuthorizationHeaders(), refresh_oauth.getAuthorizationHeaders(), refresh_oauth.getAuthorizationHeaders()])
  assert.equal(refresh_requests, 1, 'Only one refresh may run concurrently')
  assert(concurrent.every((headers) => headers.authorization === `Bearer ${access_two}`))

  const retained_refresh_expiry = now + 86_400_000
  await refresh_storage.write({
    ...saved,
    access_token: access_one,
    refresh_token: refresh_one,
    expires_at: now + 1,
    refresh_expires_at: retained_refresh_expiry,
  })
  rotate_refresh_token = false
  assert.equal((await refresh_oauth.getAuthorizationHeaders()).authorization, `Bearer ${access_two}`)
  assert.equal((await refresh_storage.read()).refresh_token, refresh_one)
  assert.equal((await refresh_storage.read()).refresh_expires_at, retained_refresh_expiry)

  // The deployed issuer rotates on refresh and may omit the refresh TTL. Exercise
  // day 29, the original day-30 cutoff, and a credential saved by the previous client.
  const day = 86_400_000
  const original_deadline = now + day
  let rotation = 0
  const rolling_client = createOAuthClient({
    storage: refresh_storage, resource_url: resource, client_id: 'test-client', now: () => now,
    open_url: async () => { throw new Error('Unexpected interactive login') },
    fetch_impl: async (url, init) => {
      if (String(url) !== endpoints.token) return refresh_fetch(url, init)
      rotation += 1
      return jsonResponse({ access_token: randomBytes(24).toString('hex'), refresh_token: randomBytes(32).toString('hex'), token_type: 'Bearer', expires_in: 1800 })
    },
  })
  await refresh_storage.write({ ...saved, expires_at: now, refresh_expires_at: original_deadline })
  assert.equal((await rolling_client.status()).login_required, false)
  assert.equal((await refresh_storage.read()).refresh_expires_at, now + 30 * day)
  now = original_deadline + 1000
  assert.equal((await rolling_client.login()).login_required, false)
  const legacy = await refresh_storage.read()
  await refresh_storage.write({ ...legacy, expires_at: now, refresh_expires_at: original_deadline })
  assert.equal((await rolling_client.status()).login_required, false)
  assert.equal(rotation, 3)

  await testPendingPeer(saved, refresh_fetch)
  await testInterruptedLockCleanup(saved, refresh_fetch)
  await testRejectionStorageErrors(saved, refresh_fetch, 'read')
  await testRejectionStorageErrors(saved, refresh_fetch, 'logout')
  await testPendingRotation(saved, refresh_fetch)
  await testRejectedReadOnlyAccess(saved, refresh_fetch)
  await testRejectedRetry(saved, refresh_fetch)
  await testLinuxLegacyClock()
  await testCredentialPermissions(saved)
  await testReadOnlyCredentials(saved)
  await testSharedProcesses(saved)

  const failed_storage = createCredentialStore({ credential_path: path.join(root, 'failed', 'oauth.json') })
  await failed_storage.write({ ...saved, expires_at: now + 1 })
  const failed_oauth = createOAuthClient({
    fetch_impl: async (url, init = {}) => String(url) === endpoints.protected ? jsonResponse({ resource, authorization_servers: [issuer] })
      : String(url) === endpoints.metadata ? jsonResponse(metadata())
        : new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400, headers: { 'content-type': 'application/json' } }),
    storage: failed_storage, resource_url: resource, client_id: 'test-client', now: () => now,
  })
  await assert.rejects(failed_oauth.getAuthorizationHeaders(), (error) => error.code === 'OAUTH_REAUTH_REQUIRED' && !error.message.includes(refresh_one))
  assert.equal(await failed_storage.read(), null)

  assert.deepEqual(await failed_oauth.status(), { authenticated: false, login_required: true, reason: 'reauthorize' })
  for (const [status, error] of [[503, 'temporarily_unavailable'], [401, 'invalid_client']]) {
    const before = { ...saved, expires_at: now }
    await failed_storage.write(before)
    const unavailable = createOAuthClient({
      storage: failed_storage, resource_url: resource, client_id: 'test-client', now: () => now,
      fetch_impl: async (url, init) => String(url) === endpoints.token
        ? Response.json({ error }, { status }) : refresh_fetch(url, init),
      open_url: async () => { throw new Error('Unexpected browser authorization') },
    })
    const expected = status === 503 ? 'OAUTH_SERVER_ERROR' : 'OAUTH_FAILED'
    await assert.rejects(unavailable.login(), { code: expected })
    assert.deepEqual(await failed_storage.read(), before)
  }

  const denied = createOAuthClient({ fetch_impl, storage: createCredentialStore({ credential_path: path.join(root, 'denied', 'oauth.json') }), resource_url: resource, open_url: async (authorization_url) => {
    const url = new URL(authorization_url)
    const callback = new URL(url.searchParams.get('redirect_uri'))
    callback.searchParams.set('error', 'access_denied')
    callback.searchParams.set('state', url.searchParams.get('state'))
    await fetch(callback)
  } })
  await assert.rejects(denied.login(), (error) => error.code === 'OAUTH_ACCESS_DENIED' && error.publicMessage.includes('denied'))

  const previous_api_base = process.env.BAIMIAO_MCP_API_BASE_URL
  process.env.BAIMIAO_MCP_API_BASE_URL = 'https://service.example/api/'
  const api_storage = createCredentialStore({ credential_path: path.join(root, 'api', 'oauth.json') })
  await api_storage.write({ ...saved, access_token: access_one, refresh_token: refresh_one, expires_at: now + 600_000, refresh_expires_at: now + 86_400_000 })
  let api_refreshes = 0
  let sign_calls = 0
  const api_fetch = async (url, init = {}) => {
    const request_url = String(url)
    if (request_url === endpoints.protected) return jsonResponse({ resource, authorization_servers: [issuer] })
    if (request_url === endpoints.metadata) return jsonResponse(metadata())
    if (request_url === endpoints.token) {
      api_refreshes += 1
      return jsonResponse({ access_token: access_two, refresh_token: refresh_two, token_type: 'Bearer', expires_in: 1_800, refresh_token_expires_in: 2_592_000, scope: 'documents:process' })
    }
    if (request_url.includes('/aliyun/oss/sign')) {
      sign_calls += 1
      if (sign_calls === 1) return new Response('', { status: 401 })
      return envelope({ host: 'https://upload.example/', file_key: 'key', policy: 'policy', signature: 'signature', x_oss_credential: 'credential', x_oss_date: 'date', security_token: 'security' })
    }
    if (request_url === 'https://upload.example/') return new Response('', { status: 200 })
    if (request_url.endsWith('/ocr/text')) return envelope({ result: { text: 'ok' } })
    throw new Error(`Unexpected API URL ${request_url}`)
  }
  const api_oauth = createOAuthClient({ fetch_impl: api_fetch, storage: api_storage, resource_url: resource, client_id: 'test-client', now: () => now })
  const adapter = createAdapter({ fetch_impl: api_fetch, oauth_client: api_oauth })
  const task = await adapter.submit({ operation: 'ocr', input: { data: new Uint8Array([1]), mimeType: 'image/png', name: 'x.png' }, options: { kind: 'text' } })
  assert.equal(task.status, 'completed')
  assert.equal(api_refreshes, 1)
  assert.equal(sign_calls, 2, '401 retries the original request once')
  await api_oauth.refreshAfterUnauthorized(`Bearer ${access_one}`)
  assert.equal(api_refreshes, 1, 'A late 401 for the previous access token reuses the rotated credential')
  const forbidden = createAdapter({ fetch_impl: async () => new Response(null, { status: 403 }), oauth_client: api_oauth })
  await assert.rejects(forbidden.getTask({ task_id: 'forbidden' }), { code: 'REMOTE_ACCESS_DENIED' })
  assert.equal((await api_oauth.status()).login_required, false)
  await testChargedBusinessError(api_fetch, api_oauth)
  await testSubmissionTimeouts(api_fetch, api_oauth)
  if (previous_api_base === undefined) delete process.env.BAIMIAO_MCP_API_BASE_URL
  else process.env.BAIMIAO_MCP_API_BASE_URL = previous_api_base

  process.stdout.write(`${JSON.stringify({ ok: true, firstAuthorization: true, pendingRotation: true, pendingRotationPeer: true, interruptedLockCleanup: true, rejectedTokenReadFailure: true, rejectedTokenLogoutFailure: true, rejectedReadOnlyAccess: true, chargedBusinessError: true, credentialPermissions: true, linuxLegacyClock: true, rollingExpiry: true, sharedProcesses: true, crashRecovery: true, reusedPid: true, readOnlyCredentials: true, submissionOutcomeUnknown: true, refresh: true, rotation: true, retainedRefreshToken: true, concurrentRefresh: true, single401Retry: true, reauthorize: true, denied: true, tokenRedaction: true })}\n`)
} finally {
  await rm(root, { recursive: true, force: true })
}

function metadata() {
  return { issuer, authorization_endpoint: endpoints.authorize, token_endpoint: endpoints.token, revocation_endpoint: endpoints.revoke, grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'] }
}
function jsonResponse(value) { return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } }) }
function envelope(value) { return jsonResponse({ code: 200, data: value }) }
function challengeFor(verifier) { return createHash('sha256').update(verifier, 'ascii').digest('base64url') }

async function testSharedProcesses(saved) {
  const storage = createCredentialStore({ credential_path: path.join(root, 'processes', 'oauth.json') })
  let refresh_count = 0
  const server = http.createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.url.endsWith('oauth-protected-resource')) {
      response.end(JSON.stringify({ resource: local_resource, authorization_servers: [origin] }))
    } else if (request.url.endsWith('oauth-authorization-server')) {
      response.end(JSON.stringify({ ...metadata(), issuer: origin, token_endpoint: origin + '/token' }))
    } else if (request.url === '/token') {
      const first = ++refresh_count === 1
      await delay(200)
      response.statusCode = first ? 200 : 400
      response.end(JSON.stringify(first ? {
        access_token: randomBytes(24).toString('hex'), refresh_token: randomBytes(32).toString('hex'),
        token_type: 'Bearer', expires_in: 1800,
      } : { error: 'invalid_grant' }))
    } else {
      response.writeHead(404).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const local_resource = origin + '/mcp'
  const children = []
  function start(operation) {
    const env = process.platform === 'win32' ? process.env : { ...process.env, PATH: root }
    const child = fork(new URL('./fixtures/oauth-process.mjs', import.meta.url), [operation, storage.path, local_resource], { env, timeout: 10_000 })
    children.push(child)
    return child
  }
  try {
    await storage.write({ ...saved, issuer: origin, audience: local_resource, expires_at: 0 })
    const directory = storage.path + '.lock'
    await mkdir(directory, { recursive: true })
    const legacy = path.join(directory, `1.${process.pid}-${randomBytes(12).toString('hex')}`)
    const previousInstance = path.join(directory, `0.${process.pid}-${randomBytes(12).toString('hex')}~1`)
    await writeFile(legacy, '')
    await utimes(legacy, new Date(0), new Date(0))
    await writeFile(previousInstance, '')
    const holder = start('hold-lock')
    const [message] = await once(holder, 'message', { signal: AbortSignal.timeout(10_000) })
    assert.equal(message, 'locked')
    const markers = await readdir(directory)
    assert.equal(markers.length, 1, 'Only the live holder should remain after both stale claims are reclaimed')
    assert(markers[0].includes(`.${holder.pid}-`))
    const stopped = once(holder, 'exit')
    holder.kill('SIGKILL')
    await stopped
    const clients = [start('status'), start('status')]
    const ready = await Promise.all(clients.map(child => once(child, 'message', { signal: AbortSignal.timeout(10_000) })))
    assert(ready.every(([message]) => message === 'ready'))
    const completed = Promise.all(clients.map(child => once(child, 'exit')))
    await writeFile(legacy, '')
    for (const child of clients) child.send('go')
    // Wait for both clients to publish tickets behind the live legacy owner.
    const timeout = AbortSignal.timeout(5000)
    while ((await readdir(directory)).filter(entry => clients.some(child => entry.includes(`.${child.pid}-`))).length < 2) {
      timeout.throwIfAborted()
      await delay(10)
    }
    await delay(250)
    assert.equal(refresh_count, 0, 'A live legacy owner must keep the lock')
    await unlink(legacy)
    for (const [code] of await completed) assert.equal(code, 0)
    assert.equal(refresh_count, 1)
    assert((await storage.read()).expires_at > Date.now())

    // A crashed rotation owner loses its in-memory credential. Reclaim its ticket
    // and let the issuer decide whether the grant can still be used.
    await storage.write({ ...saved, issuer: origin, audience: local_resource, expires_at: 0 })
    refresh_count = 0
    const pendingOwner = start('pending-owner')
    const [pending] = await once(pendingOwner, 'message', { signal: AbortSignal.timeout(10_000) })
    assert.equal(pending, 'pending')
    const exited = once(pendingOwner, 'exit')
    pendingOwner.kill('SIGKILL')
    await exited
    const survivor = createOAuthClient({ storage, resource_url: local_resource, client_id: 'test-client' })
    assert.equal((await survivor.status()).reason, 'reauthorize')
    assert.equal(refresh_count, 2)
    assert.deepEqual(await readdir(directory), [])
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
}

async function testReadOnlyCredentials(saved) {
  const directory = path.join(root, 'read-only')
  const storage = createCredentialStore({ credential_path: path.join(directory, 'oauth.json') })
  const start = Date.now()
  let now = start
  let lockAttempts = 0
  await storage.write({ ...saved, expires_at: start + 60_000 })
  const before = await readFile(storage.path)
  await chmod(storage.path, 0o400)
  await chmod(directory, 0o500)
  try {
    const fileClient = createOAuthClient({ storage, resource_url: resource, client_id: 'test-client', now: () => now })
    const initial = await fileClient.status()
    assert.equal(initial.authenticated, true)
    if (process.getuid?.() > 0 && process.platform !== 'win32') {
      assert.equal(initial.auto_refresh, false)
      assert.equal(initial.reason, 'credential_store_read_only')
    }
    assert.equal((await fileClient.login()).login_required, false)
    assert((await fileClient.getAuthorizationHeaders()).authorization === `Bearer ${saved.access_token}`)
    assert.deepEqual(await readdir(directory), ['oauth.json'])

    const client = createOAuthClient({
      storage: { ...storage, withLock() {
        lockAttempts += 1
        throw Object.assign(new Error('Read-only store'), { code: 'EROFS' })
      } },
      resource_url: resource, client_id: 'test-client', now: () => now,
      open_url: () => assert.fail('Unexpected browser login'),
      fetch_impl: () => assert.fail('Unexpected network call'),
    })
    assert.equal((await client.status()).authenticated, true)
    assert.equal((await client.login()).login_required, false)
    assert((await client.getAuthorizationHeaders()).authorization === `Bearer ${saved.access_token}`)
    assert.equal(lockAttempts, 0)
    now = start + 50_000
    const limited = await client.status()
    assert.equal(limited.reason, 'credential_store_read_only')
    assert.equal(limited.auto_refresh, false)
    assert.equal(limited.login_required, false)
    assert.equal(limited.authenticated, true)
    assert.equal(limited.access_token_expires_at, new Date(start + 60_000).toISOString())
    assert((await client.getAuthorizationHeaders()).authorization === `Bearer ${saved.access_token}`)
    assert.deepEqual(await client.login(), limited)
    now = start + 60_000
    const expired = { ...limited, authenticated: false }
    assert.deepEqual(await client.status(), expired)
    assert.deepEqual(await client.login(), expired)
    await assert.rejects(client.getAuthorizationHeaders(), { code: 'OAUTH_STORE_READ_ONLY' })
    let checkedWritable = false
    const mountedFile = createOAuthClient({
      storage: {
        ...storage,
        withLock(operation) { return operation() },
        async checkRefreshWritable() {
          checkedWritable = true
          throw Object.assign(new Error('Read-only credential'), { code: 'EACCES' })
        },
      },
      resource_url: resource, client_id: 'test-client', now: () => now,
      fetch_impl: () => assert.fail('Attempted to rotate a read-only credential'),
    })
    assert.deepEqual(await mountedFile.status(), expired)
    await assert.rejects(mountedFile.getAuthorizationHeaders(), { code: 'OAUTH_STORE_READ_ONLY' })
    await assert.rejects(mountedFile.refreshAfterUnauthorized(), { code: 'OAUTH_STORE_READ_ONLY' })
    assert(checkedWritable)
    assert((await readFile(storage.path)).equals(before))
    assert.deepEqual(await readdir(directory), ['oauth.json'])
  } finally {
    await chmod(directory, 0o700)
    await chmod(storage.path, 0o600)
  }
}

async function testSubmissionTimeouts(apiFetch, oauth) {
  const cases = [
    ['ocr', { kind: 'table' }, '/ocr/table', () => { throw new DOMException('Timed out', 'TimeoutError') }],
    ['pdf-translate', { target_language: 'zh' }, '/pdf/translate', () => new Response('', { status: 504 })],
    ['conversion', { format: 'docx' }, '/pdf/convert', () => Response.json({ code: 200, data: {} })],
    ['conversion', { format: 'docx' }, '/pdf/convert', () => new Response('{', { headers: { 'content-type': 'application/json' } })],
  ]
  const input = { data: new Uint8Array([1]), name: 'input', mimeType: 'application/octet-stream', num_pages: 1 }
  for (const [operation, options, endpoint, lostResponse] of cases) {
    let paidRequests = 0
    const adapter = createAdapter({ oauth_client: oauth, fetch_impl: async (url, init) => {
      if (String(url).endsWith(endpoint)) {
        paidRequests += 1
        return lostResponse()
      }
      return apiFetch(url, init)
    } })
    await assert.rejects(adapter.submit({ operation, input, options }), (error) =>
      error.code === 'SUBMISSION_OUTCOME_UNKNOWN' && error.details.retryable === false)
    assert.equal(paidRequests, 1)
  }
  const rejectedBeforeAcceptance = createAdapter({ oauth_client: oauth, fetch_impl: async (url, init) =>
    String(url).endsWith('/pdf/convert') ? new Response(null, { status: 402 }) : apiFetch(url, init) })
  await assert.rejects(rejectedBeforeAcceptance.submit({ operation: 'conversion', input, options: { format: 'docx' } }),
    { code: 'INSUFFICIENT_CREDITS' })
  const failedPoll = createAdapter({ oauth_client: oauth, fetch_impl: async () => Response.json({ code: 500, data: {} }) })
  await assert.rejects(failedPoll.getTask({ task_id: 'existing' }), { code: 'REMOTE_TASK_REJECTED' })
  const timeout = () => { throw new DOMException('Timed out', 'TimeoutError') }
  const interrupted = createAdapter({ oauth_client: oauth, fetch_impl: timeout })
  await assert.rejects(interrupted.getTask({ task_id: 'existing' }), { code: 'REMOTE_TIMEOUT' })
  await assert.rejects(interrupted.submit({ operation: 'ocr', input, options: { kind: 'text' } }), { code: 'REMOTE_TIMEOUT' })
}

async function testChargedBusinessError(apiFetch, oauth) {
  const imagePath = path.join(root, 'paid-table.png')
  await writeFile(imagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jqi8AAAAASUVORK5CYII=', 'base64'))
  let credits = 10
  let charges = 0
  const adapter = createAdapter({ oauth_client: oauth, fetch_impl: async (url, init) => {
    if (!String(url).endsWith('/ocr/table')) return apiFetch(url, init)
    // Match the paid service's order: debit succeeds, then preparing the result fails.
    credits -= 2
    charges += 1
    return Response.json({ code: 500, message: 'Table result URL unavailable', data: {} }, { status: 200 })
  } })
  const server = await createBaimiaoServer({ adapter })
  const { result } = await server.handleRequest({ id: 1, method: 'tools/call', params: {
    name: 'start_baimiao_ocr', arguments: { kind: 'table', input_path: imagePath },
  } })
  assert.equal(result.isError, true)
  assert.equal(result.structuredContent.error.code, 'SUBMISSION_OUTCOME_UNKNOWN')
  assert.equal(result.structuredContent.error.retryable, false)
  assert.equal(charges, 1)
  assert.equal(credits, 8)
}

async function testLinuxLegacyClock() {
  const proc = path.join(root, 'proc')
  await mkdir(path.join(proc, 'self'), { recursive: true })
  await mkdir(path.join(proc, '123'))
  await writeFile(path.join(proc, 'stat'), 'cpu 9000 8000 0 0\nbtime 1600000000\n')
  const pidStat = `123 (name with ) space) S ${Array(18).fill('0').join(' ')} 875 0\n`
  await writeFile(path.join(proc, '123', 'stat'), pidStat)
  const words = [6, 4096, 17, 250, 0, 0]
  const auxv = process.arch.includes('64') || process.arch === 's390x'
    ? BigUint64Array.from(words, BigInt) : Uint32Array.from(words)
  await writeFile(path.join(proc, 'self', 'auxv'), Buffer.from(auxv.buffer))
  assert.equal(await linuxProcessStartMs(123, proc), 1600000003500)
  await writeFile(path.join(proc, 'self', 'auxv'), Buffer.alloc(16))
  await assert.rejects(linuxProcessStartMs(123, proc), /clock tick rate/)
}

async function testCredentialPermissions(saved) {
  if (process.platform === 'win32') return // POSIX group/other permission bits
  const credential_path = path.join(root, 'permissions', 'oauth.json')
  const storage = createCredentialStore({ credential_path })
  await storage.write(saved)
  await chmod(credential_path, 0o422)
  assert((await storage.read()).access_token === saved.access_token)
  assert.equal((await stat(credential_path)).mode & 0o777, 0o400)

  for (const [mode, code] of [[0o620, 'EPERM'], [0o402, 'EACCES'], [0o666, 'EROFS']]) {
    let closed = false
    const unsafe = createCredentialStore({ credential_path, open_for_read: async () => ({
      stat: async () => ({ isFile: () => true, mode }),
      chmod: async () => { throw Object.assign(new Error('Permission denied'), { code }) },
      readFile: () => assert.fail('Unsafe credentials must be rejected before reading content'),
      close: async () => { closed = true },
    }) })
    const client = createOAuthClient({ storage: unsafe, resource_url: resource, client_id: 'test-client' })
    await assert.rejects(client.getAuthorizationHeaders(), { code: 'OAUTH_UNSAFE_CREDENTIAL_PERMISSIONS' })
    assert(closed)
    await assert.rejects(client.login(), { code: 'OAUTH_UNSAFE_CREDENTIAL_PERMISSIONS' })
  }
}

async function testPendingRotation(saved, discoveryFetch) {
  for (const recovery of ['retry-save', 'force-refresh', 'external-replacement', 'external-logout', 'already-saved']) {
    const disk = createCredentialStore({ credential_path: path.join(root, recovery, 'oauth.json') })
    const forced = recovery === 'force-refresh'
    const original = { ...saved, expires_at: Date.now() + (forced ? 600_000 : 10_000) }
    await disk.write(original)
    const nextAccess = randomBytes(32).toString('hex')
    const nextRefresh = randomBytes(32).toString('hex')
    let exchanges = 0
    let writeFails = true
    let lockFull = false
    let storeReadOnly = false
    const client = createOAuthClient({
      resource_url: resource, client_id: 'test-client',
      storage: {
        ...disk,
        withLock(operation, rotation) {
          if (lockFull) throw Object.assign(new Error('Cannot create lock'), { code: 'ENOSPC' })
          return disk.withLock(operation, rotation)
        },
        async checkRefreshWritable() {
          if (storeReadOnly) throw Object.assign(new Error('Read-only'), { code: 'EROFS' })
          await disk.checkRefreshWritable()
        },
        async write(value) {
          if (!writeFails || recovery === 'already-saved') await disk.write(value)
          if (writeFails) throw Object.assign(new Error('Cannot finish saving'), { code: 'EPERM' })
        },
      },
      open_url: () => assert.fail('Unexpected browser login'),
      fetch_impl: async (url, init) => {
        if (String(url) !== endpoints.token) return discoveryFetch(url, init)
        exchanges += 1
        assert.equal(exchanges, 1, 'Never replay the spent refresh token')
        return jsonResponse({ access_token: nextAccess, refresh_token: nextRefresh, token_type: 'Bearer', expires_in: 1800 })
      },
    })
    const rotation = forced ? client.refreshAfterUnauthorized(`Bearer ${original.access_token}`) : client.status()
    await assert.rejects(rotation, { code: 'OAUTH_SAVE_PENDING' })
    if (recovery === 'already-saved') {
      assert.equal((await client.status()).authenticated, true)
    } else {
      await assert.rejects(client.getAuthorizationHeaders(), { code: 'OAUTH_SAVE_PENDING' })
      await assert.rejects(client.login(), { code: 'OAUTH_SAVE_PENDING' })
      assert((await disk.read()).refresh_token === original.refresh_token)
      writeFails = false
      if (recovery === 'retry-save') {
        lockFull = true
        await assert.rejects(client.status(), { code: 'OAUTH_SAVE_PENDING' })
        lockFull = false
        storeReadOnly = true
        await assert.rejects(client.status(), { code: 'OAUTH_SAVE_PENDING' })
        assert((await disk.read()).refresh_token === original.refresh_token)
        storeReadOnly = false
      }
      if (recovery === 'external-logout') {
        await disk.clear()
        assert.equal((await client.status()).login_required, true)
        assert.equal(await disk.read(), null)
      } else if (recovery === 'external-replacement') {
        const replacement = { ...original, access_token: randomBytes(32).toString('hex'),
          refresh_token: randomBytes(32).toString('hex'), expires_at: Date.now() + 120_000 }
        await disk.write(replacement)
        assert((await client.getAuthorizationHeaders()).authorization === `Bearer ${replacement.access_token}`)
        assert((await disk.read()).refresh_token === replacement.refresh_token)
      } else {
        const [status, headers] = await Promise.all([client.status(), client.getAuthorizationHeaders()])
        assert.equal(status.login_required, false)
        assert(headers.authorization === `Bearer ${nextAccess}`)
        assert((await disk.read()).refresh_token === nextRefresh)
      }
    }
    assert.equal(exchanges, 1)
    assert.deepEqual(await readdir(disk.path + '.lock'), [])
  }
}

async function testRejectedReadOnlyAccess(saved, discoveryFetch) {
  for (const recovery of ['replace', 'restore-writes']) {
    const disk = createCredentialStore({ credential_path: path.join(root, recovery, 'oauth.json') })
    const original = { ...saved, expires_at: Date.now() + 600_000 }
    await disk.write(original)
    let readOnly = true
    let exchanges = 0
    const replacement = { ...original, access_token: randomBytes(32).toString('hex'), refresh_token: randomBytes(32).toString('hex') }
    function requireWrites() {
      if (readOnly) throw Object.assign(new Error('Read-only'), { code: 'EROFS' })
    }
    const client = createOAuthClient({
      resource_url: resource, client_id: 'test-client',
      storage: { ...disk, checkRefreshWritable: requireWrites, withLock(operation) {
        if (recovery === 'replace') requireWrites()
        return disk.withLock(operation)
      } },
      open_url: () => assert.fail('Unexpected browser login'),
      fetch_impl: async (url, init) => {
        if (String(url) !== endpoints.token) return discoveryFetch(url, init)
        exchanges += 1
        return jsonResponse({ access_token: replacement.access_token, refresh_token: replacement.refresh_token, token_type: 'Bearer', expires_in: 1800 })
      },
    })
    let rejections = 0
    const adapter = createAdapter({ oauth_client: client, fetch_impl: async (_url, init) => {
      if (init.headers.authorization === `Bearer ${original.access_token}`) {
        rejections += 1
        return new Response(null, { status: 401 })
      }
      assert(init.headers.authorization === `Bearer ${replacement.access_token}`)
      return envelope({ task_id: 'existing', status: 'completed' })
    } })
    const poll = () => adapter.getTask({ task_id: 'existing' })
    await assert.rejects(poll(), { code: 'OAUTH_STORE_READ_ONLY' })
    const status = await client.status()
    assert.equal(status.authenticated, false)
    assert.equal(status.login_required, false)
    assert.equal(status.access_token_rejected, true)
    assert.deepEqual(await client.login(), status)
    await assert.rejects(poll(), { code: 'OAUTH_STORE_READ_ONLY' })
    assert.equal(rejections, 1)
    assert.equal(exchanges, 0)
    if (recovery === 'replace') await disk.write(replacement)
    else readOnly = false
    assert.equal((await poll()).status, 'completed')
    await client.refreshAfterUnauthorized(`Bearer ${original.access_token}`)
    assert.equal((await client.status()).authenticated, true)
    assert.equal(rejections, 1)
    assert.equal(exchanges, recovery === 'replace' ? 0 : 1)
  }
}

async function testRejectedRetry(saved, discoveryFetch) {
  const disk = createCredentialStore({ credential_path: path.join(root, 'retry-401', 'oauth.json') })
  await disk.write({ ...saved, expires_at: Date.now() + 600_000 })
  let readOnly = false
  let requests = 0
  let exchanges = 0
  const oauth = createOAuthClient({
    resource_url: resource, client_id: 'test-client', storage: { ...disk, async checkRefreshWritable() {
      if (readOnly) throw Object.assign(new Error('Read-only'), { code: 'EROFS' })
    } },
    fetch_impl: async (url, init) => {
      if (String(url) !== endpoints.token) return discoveryFetch(url, init)
      exchanges += 1
      return jsonResponse({ access_token: randomBytes(32).toString('hex'), refresh_token: randomBytes(32).toString('hex'),
        token_type: 'Bearer', expires_in: 1800 })
    },
  })
  const adapter = createAdapter({ oauth_client: oauth, fetch_impl: async () => {
    requests += 1
    if (requests === 2) readOnly = true
    return new Response(null, { status: 401 })
  } })
  const poll = () => adapter.getTask({ task_id: 'existing' })
  await assert.rejects(poll(), { code: 'REMOTE_ACCESS_DENIED' })
  const status = await oauth.status()
  assert.equal(status.authenticated, false)
  assert.equal(status.access_token_rejected, true)
  await assert.rejects(poll(), { code: 'OAUTH_STORE_READ_ONLY' })
  assert.equal(requests, 2)
  assert.equal(exchanges, 1)
}

async function testPendingPeer(saved, discoveryFetch) {
  const disk = createCredentialStore({ credential_path: path.join(root, 'pending-peer', 'oauth.json') })
  await disk.write({ ...saved, expires_at: 0 })
  let writable = false
  let exchanges = 0
  const options = { resource_url: resource, client_id: 'test-client', fetch_impl: async (url, init) => {
    if (String(url) !== endpoints.token) return discoveryFetch(url, init)
    if (++exchanges > 1) return Response.json({ error: 'invalid_grant' }, { status: 400 })
    return Response.json({ access_token: randomBytes(32).toString('hex'), refresh_token: randomBytes(32).toString('hex'),
      token_type: 'Bearer', expires_in: 1800 })
  } }
  const owner = createOAuthClient({ ...options, storage: { ...disk, async write(value) {
    if (!writable) throw Object.assign(new Error('Cannot save'), { code: 'ENOSPC' })
    await disk.write(value)
  } } })
  const peer = createOAuthClient({ ...options, storage: createCredentialStore({ credential_path: disk.path }) })
  await assert.rejects(owner.status(), { code: 'OAUTH_SAVE_PENDING' })
  writable = true
  const child = fork(new URL('./fixtures/oauth-process.mjs', import.meta.url),
    ['pending-peer', disk.path, resource], { timeout: 10_000 })
  const [code] = await once(child, 'exit')
  assert.equal(code, 0)
  await assert.rejects(peer.status(), { code: 'OAUTH_BUSY' })
  assert.equal(exchanges, 1)
  assert((await disk.read()).refresh_token === saved.refresh_token)
  assert.equal((await owner.status()).authenticated, true)
  assert.equal((await peer.status()).authenticated, true)
  assert((await disk.read()).refresh_token !== saved.refresh_token)
  assert.equal(exchanges, 1)
}

async function testInterruptedLockCleanup(saved, discoveryFetch) {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const disk = createCredentialStore({ credential_path: path.join(root, 'lock-cleanup', 'oauth.json') })
  const lock = disk.path + '.lock'
  await disk.write({ ...saved, expires_at: 0 })
  let exchanges = 0
  const client = createOAuthClient({ storage: disk, resource_url: resource, client_id: 'test-client',
    fetch_impl: async (url, init) => {
      if (String(url) !== endpoints.token) return discoveryFetch(url, init)
      exchanges++
      await chmod(lock, 0o500)
      await chmod(disk.path, 0o400)
      return discoveryFetch(url, init)
    },
  })
  try {
    await assert.rejects(client.status(), { code: 'OAUTH_SAVE_PENDING' })
  } finally {
    await chmod(lock, 0o700)
    await chmod(disk.path, 0o600)
  }
  assert.equal((await readdir(lock)).length, 1)
  // Fail immediately if an acquisition waits on a ticket its owner has finished using.
  const clock = Date.now
  let accelerated = clock()
  Date.now = () => (accelerated += 600_000)
  try {
    assert.equal((await client.status()).authenticated, true)
    assert.deepEqual(await readdir(lock), [])
    // A cleanup-only failure must preserve the original operation error as well.
    const original = new Error('Operation interrupted')
    try {
      await assert.rejects(disk.withLock(async () => {
        await chmod(lock, 0o500)
        throw original
      }), error => error === original)
    } finally { await chmod(lock, 0o700) }
    assert.equal((await readdir(lock)).length, 1)
    assert.equal(await disk.withLock(() => 'recovered'), 'recovered')
    assert.deepEqual(await readdir(lock), [])
  } finally { Date.now = clock }
  assert.equal(exchanges, 1)
}

async function testRejectionStorageErrors(saved, discoveryFetch, failure) {
  const disk = createCredentialStore({ credential_path: path.join(root, 'rejection-' + failure, 'oauth.json') })
  await disk.write({ ...saved, expires_at: Date.now() + 600_000 })
  const denied = () => Object.assign(new Error('Storage unavailable'), { code: 'EACCES' })
  let failRead = false
  let requests = 0
  const oauth = createOAuthClient({ resource_url: resource, client_id: 'test-client', fetch_impl: discoveryFetch,
    storage: {
      ...disk,
      read() {
        if (failRead) throw denied()
        return disk.read()
      },
      checkRefreshWritable() { throw denied() },
      clear() { throw denied() },
    },
  })
  const adapter = createAdapter({ oauth_client: oauth, fetch_impl: () => {
    requests++
    failRead = failure === 'read'
    return new Response(null, { status: 401 })
  } })
  const poll = () => adapter.getTask({ task_id: 'existing' })
  await assert.rejects(poll(), { code: failure === 'read' ? 'EACCES' : 'OAUTH_STORE_READ_ONLY' })
  failRead = false
  if (failure === 'logout') await assert.rejects(oauth.logout(), { code: 'EACCES' })
  const status = await oauth.status()
  assert.equal(status.access_token_rejected, true)
  assert.equal(status.authenticated, false)
  await assert.rejects(poll(), { code: 'OAUTH_STORE_READ_ONLY' })
  assert.equal(requests, 1)
}
