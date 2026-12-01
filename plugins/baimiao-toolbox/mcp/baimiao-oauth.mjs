import { randomBytes, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, chmod, mkdir, open, rename, unlink } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { isDeepStrictEqual } from 'node:util'

import { withCredentialLock } from './credential-lock.mjs'

const DEFAULT_RESOURCE = 'https://pdf.baimiaoapp.com/api/web/mcp'
const DEFAULT_CLIENT_ID = 'baimiao-toolbox'
const DEFAULT_SCOPE = 'documents:process'
const CALLBACK_PATH = '/oauth/callback'
const EXPIRY_SKEW_MS = 30_000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_REFRESH_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000

export function createOAuthClient({
  fetch_impl = globalThis.fetch,
  open_url = openSystemBrowser,
  storage = createCredentialStore(),
  now = () => Date.now(),
  random_bytes = randomBytes,
  callback_timeout_ms = 300_000,
  request_timeout_ms = DEFAULT_REQUEST_TIMEOUT_MS,
  resource_url = process.env.BAIMIAO_MCP_RESOURCE_URL || DEFAULT_RESOURCE,
  client_id = process.env.BAIMIAO_MCP_OAUTH_CLIENT_ID || DEFAULT_CLIENT_ID,
  metadata_url = process.env.BAIMIAO_MCP_OAUTH_METADATA_URL,
} = {}) {
  if (typeof fetch_impl !== 'function') throw new Error('OAuth requires a Fetch-compatible Node.js runtime.')
  const resource = secureUrl(resource_url, 'OAuth resource URL').href.replace(/\/$/, '')
  let needs_reauthorization = false
  let pendingSave
  const rejectedTokens = new Set()
  const rotationLock = { ticket: undefined, pending: () => Boolean(pendingSave) }
  let pending = Promise.resolve()
  function serialize(operation) {
    const result = pending.then(operation)
    pending = result.catch(() => {})
    return result
  }

  async function underLock(operation) {
    if (!storage.withLock) return operation()
    let entered = false
    try {
      return await storage.withLock(() => {
        entered = true
        return operation()
      }, rotationLock)
    } catch (error) {
      if (!entered && pendingSave) throw savePendingError()
      if (!entered && isReadOnlyError(error)) throw readOnlyStoreError()
      throw error
    }
  }

  function exclusive(operation) { return serialize(() => underLock(operation)) }

  async function storedCredential() {
    const credential = await storage.read()
    for (const token of rejectedTokens) {
      if (token !== credential?.access_token) rejectedTokens.delete(token)
    }
    // A different writer, logout, or a rename that succeeded before write() threw
    // takes precedence over a recovery based on an older disk snapshot.
    if (pendingSave && !isDeepStrictEqual(credential, pendingSave.previous)) pendingSave = undefined
    return credential
  }

  async function persistRotation() {
    const current = pendingSave.next
    try {
      await storage.checkRefreshWritable?.()
      await storage.write(current)
    } catch { throw savePendingError() }
    pendingSave = undefined
    needs_reauthorization = false
    return current
  }

  return {
    async login() {
      const existing = await currentStatus()
      if (!existing.login_required) return existing
      return exclusive(async () => {
        const status = await currentStatus({ locked: true })
        return status.login_required ? authorizeInBrowser() : status
      })
    },

    status() { return currentStatus() },

    logout() {
      return exclusive(async () => {
        const stored = await storedCredential()
        const credential = pendingSave?.next ?? stored
        if (credential && validCredentialBoundary(credential, resource, client_id)) {
          try {
            const metadata = await discover(fetch_impl, resource, metadata_url, request_timeout_ms)
            await revokeToken(fetch_impl, metadata.revocation_endpoint, {
              token: credential.refresh_token, client_id: credential.client_id, resource,
            }, request_timeout_ms)
          } catch {}
        }
        await storage.clear()
        pendingSave = undefined
        rejectedTokens.clear()
        needs_reauthorization = false
        return { authenticated: false, credentials_removed: true }
      })
    },

    async getAuthorizationHeaders() {
      const snapshot = await usableCredential()
      ensureUsable(snapshot)
      return { authorization: `Bearer ${snapshot.credential.access_token}` }
    },

    async refreshAfterUnauthorized(rejected_authorization) {
      const snapshot = await usableCredential({ unauthorized: true, rejected_authorization })
      ensureUsable(snapshot)
    },

    noteUnauthorized(rejected_authorization) {
      return serialize(() => rememberRejection(rejected_authorization))
    },
  }

  function rememberRejection(header) {
    if (header?.startsWith('Bearer ')) rejectedTokens.add(header.slice(7))
  }

  function ensureUsable({ credential, readOnly }) {
    const rejected = rejectedTokens.has(credential.access_token)
    if (readOnly && (rejected || credential.expires_at <= now())) throw readOnlyStoreError()
    if (rejected) {
      const message = 'The Baimiao service rejected this access token.'
      throw Object.assign(new Error(message), { code: 'REMOTE_ACCESS_DENIED', publicMessage: message })
    }
  }

  function usableCredential({ unauthorized = false, rejected_authorization } = {}) {
    return serialize(async () => {
      if (unauthorized) rememberRejection(rejected_authorization)
      const credential = await storedCredential()
      if (!credential && !rotationLock.ticket) throw needs_reauthorization ? reauthorizationRequired() : authRequired()
      if (credential && unauthorized && !rejected_authorization) rejectedTokens.add(credential.access_token)
      const valid = credential && validCredentialBoundary(credential, resource, client_id)
      if (valid && !rotationLock.ticket && !pendingSave && !rejectedTokens.has(credential.access_token)
        && credential.expires_at > now() + EXPIRY_SKEW_MS) {
        return { credential }
      }
      try {
        return { credential: await underLock(currentCredential) }
      } catch (error) {
        if (error.code !== 'OAUTH_STORE_READ_ONLY') throw error
        // The owner may have replaced or removed the file while we waited for the lock.
        const latest = await storedCredential()
        if (!latest) throw authRequired()
        if (!validCredentialBoundary(latest, resource, client_id)) throw reauthorizationRequired()
        return { credential: latest, readOnly: true }
      }
    })
  }

  async function currentStatus({ locked = false } = {}) {
    try {
      const snapshot = locked ? { credential: await currentCredential() } : await usableCredential()
      const { credential } = snapshot
      let readOnly = snapshot.readOnly
      if (!readOnly) {
        try { await storage.checkRefreshWritable?.() } catch (error) {
          if (error.code === 'ENOENT') throw authRequired()
          if (!isReadOnlyError(error)) throw error
          readOnly = true
        }
      }
      const status = authenticatedStatus(credential)
      const rejected = rejectedTokens.has(credential.access_token)
      if (readOnly || rejected) {
        return {
          ...status, authenticated: !rejected && credential.expires_at > now(), auto_refresh: !readOnly,
          reason: readOnly ? 'credential_store_read_only' : 'access_token_rejected',
          ...(rejected ? { access_token_rejected: true } : {}),
        }
      }
      return status
    } catch (error) {
      if (error.code !== 'AUTH_REQUIRED' && error.code !== 'OAUTH_REAUTH_REQUIRED') throw error
      return {
        authenticated: false, login_required: true,
        reason: error.code === 'OAUTH_REAUTH_REQUIRED' ? 'reauthorize' : 'not_signed_in',
      }
    }
  }

  async function currentCredential() {
    let credential = await storedCredential()
    if (pendingSave) credential = await persistRotation()
    if (!credential) throw needs_reauthorization ? reauthorizationRequired() : authRequired()
    if (!validCredentialBoundary(credential, resource, client_id)) {
      await clearForReauthorization()
      throw reauthorizationRequired()
    }
    if (!rejectedTokens.has(credential.access_token) && credential.expires_at > now() + EXPIRY_SKEW_MS) return credential

    // Only a failure before exchange can safely fall back to the existing credential.
    try { await storage.checkRefreshWritable?.() } catch (error) {
      if (isReadOnlyError(error)) throw readOnlyStoreError()
      throw error
    }
    // Older clients kept the first refresh deadline even after rotation. The issuer
    // decides whether a grant is still usable, including for already-saved credentials.
    const metadata = await discover(fetch_impl, resource, metadata_url, request_timeout_ms)
    let token
    try {
      token = await exchangeRefresh(fetch_impl, metadata, {
        refresh_token: credential.refresh_token, client_id, resource,
      }, request_timeout_ms)
    } catch (error) {
      if (error.code === 'OAUTH_REAUTH_REQUIRED') await clearForReauthorization()
      throw sanitizeOAuthError(error)
    }
    let refresh_expires_at = credential.refresh_expires_at
    if (Number.isSafeInteger(token.refresh_token_expires_in) && token.refresh_token_expires_in > 0) {
      refresh_expires_at = now() + token.refresh_token_expires_in * 1000
    } else if (token.refresh_token && token.refresh_token !== credential.refresh_token) {
      refresh_expires_at = now() + DEFAULT_REFRESH_LIFETIME_MS
    }
    const current = {
      ...credential,
      access_token: token.access_token,
      refresh_token: token.refresh_token || credential.refresh_token,
      expires_at: now() + token.expires_in * 1000,
      refresh_expires_at,
      token_type: token.token_type,
      scope: token.scope || credential.scope,
    }
    pendingSave = { previous: credential, next: current }
    return persistRotation()
  }

  async function clearForReauthorization() {
    needs_reauthorization = true
    await storage.clear()
  }

  async function authorizeInBrowser() {
    const metadata = await discover(fetch_impl, resource, metadata_url, request_timeout_ms)
    const verifier = base64url(random_bytes(32))
    const challenge = base64url(await cryptoDigest(verifier))
    const state = base64url(random_bytes(32))
    const callback = await createLoopbackCallback({ state, timeout_ms: callback_timeout_ms })
    const authorize_url = new URL(metadata.authorization_endpoint)
    authorize_url.search = new URLSearchParams({
      response_type: 'code', client_id, redirect_uri: callback.redirect_uri,
      scope: DEFAULT_SCOPE, state, code_challenge: challenge,
      code_challenge_method: 'S256', resource,
    }).toString()

    try {
      await open_url(authorize_url.href)
      const code = await callback.wait_for_code
      const token = await exchangeCode(fetch_impl, metadata, {
        code, client_id, redirect_uri: callback.redirect_uri, verifier, resource,
      }, request_timeout_ms)
      const expires_at = now() + token.expires_in * 1000
      const refresh_expires_at = now() + (token.refresh_token_expires_in || DEFAULT_REFRESH_LIFETIME_MS / 1000) * 1000
      const credential = {
        access_token: token.access_token,
        refresh_token: token.refresh_token,
        refresh_expires_at,
        client_id,
        token_type: token.token_type,
        expires_at,
        scope: token.scope || DEFAULT_SCOPE,
        issuer: metadata.issuer,
        audience: resource,
      }
      await storage.write(credential)
      needs_reauthorization = false
      return authenticatedStatus(credential)
    } catch (error) {
      callback.cancel()
      throw sanitizeOAuthError(error)
    }
  }
}

function isReadOnlyError(error) { return ['EACCES', 'EPERM', 'EROFS'].includes(error?.code) }

function savePendingError() {
  const message = 'Baimiao refreshed the credential but could not save it. Resolve the storage issue and retry in this MCP process to save it.'
  return Object.assign(new Error(message), { code: 'OAUTH_SAVE_PENDING', publicMessage: message })
}

function readOnlyStoreError() {
  const message = 'The credential store is read-only. Restore write access to refresh the Baimiao access token.'
  return Object.assign(new Error(message), { code: 'OAUTH_STORE_READ_ONLY', publicMessage: message })
}

function authenticatedStatus(credential) {
  const access_token_expires_at = new Date(credential.expires_at).toISOString()
  return {
    authenticated: true, login_required: false, auto_refresh: true,
    access_token_expires_at, expires_at: access_token_expires_at, scope: credential.scope,
  }
}

export function createCredentialStore({ credential_path = defaultCredentialPath(), random_bytes = randomBytes, open_for_read = open } = {}) {
  if (!path.isAbsolute(credential_path)) throw new Error('Credential path must be absolute.')
  return {
    path: credential_path,
    withLock(operation, rotation) { return withCredentialLock(credential_path, operation, rotation) },
    async checkRefreshWritable() {
      await access(credential_path, constants.W_OK)
      await access(path.dirname(credential_path), constants.W_OK)
    },
    async read() {
      let contents
      let handle
      try {
        handle = await open_for_read(credential_path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
        const info = await handle.stat()
        if (!info.isFile()) return null
        if (process.platform !== 'win32' && (info.mode & 0o077)) {
          // Harden the same inode we will read. Preserve an owner's read-only mode.
          if ((info.mode & 0o200) || (info.mode & 0o022)) {
            try { await handle.chmod(0o400 | (info.mode & 0o200)) } catch (error) {
              if (!isReadOnlyError(error)) throw error
            }
          }
          if ((await handle.stat()).mode & 0o022) {
            const message = 'Baimiao credentials are writable by another user. Restrict file permissions before use.'
            throw Object.assign(new Error(message), { code: 'OAUTH_UNSAFE_CREDENTIAL_PERMISSIONS', publicMessage: message })
          }
        }
        contents = await handle.readFile('utf8')
      } catch (error) {
        if (error?.code === 'ENOENT') return null
        throw error
      } finally {
        await handle?.close()
      }
      try {
        const value = JSON.parse(contents)
        return value && typeof value === 'object' ? value : null
      } catch {
        return null
      }
    },
    async write(value) {
      const directory = path.dirname(credential_path)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') await chmod(directory, 0o700)
      const temporary = path.join(directory, `.oauth-${process.pid}-${base64url(random_bytes(8))}.tmp`)
      let handle
      try {
        handle = await open(temporary, 'wx', 0o600)
        await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8')
        await handle.sync()
        await handle.close()
        handle = undefined
        await rename(temporary, credential_path)
        if (process.platform !== 'win32') await chmod(credential_path, 0o600)
      } catch (error) {
        await handle?.close().catch(() => {})
        await unlink(temporary).catch(() => {})
        throw error
      }
    },
    async clear() { await unlink(credential_path).catch((error) => { if (error?.code !== 'ENOENT') throw error }) },
  }
}

export function createPkce({ random_bytes = randomBytes } = {}) {
  const verifier = base64url(random_bytes(32))
  return cryptoDigest(verifier).then((digest) => ({ verifier, challenge: base64url(digest) }))
}

async function discover(fetch_impl, resource, configured_metadata_url, timeout_ms) {
  const resource_metadata_url = `${resource}/.well-known/oauth-protected-resource`
  const protected_resource = await requestJson(fetch_impl, resource_metadata_url, {}, timeout_ms)
  if (protected_resource.resource !== resource || !Array.isArray(protected_resource.authorization_servers)) {
    throw new Error('OAuth protected-resource metadata does not match the configured MCP audience.')
  }
  const issuer = protected_resource.authorization_servers[0]
  secureUrl(issuer, 'OAuth issuer')
  const metadata_url = configured_metadata_url
    || new URL('/api/oauth/.well-known/oauth-authorization-server', issuer).href
  secureUrl(metadata_url, 'OAuth metadata URL')
  const metadata = await requestJson(fetch_impl, metadata_url, {}, timeout_ms)
  if (metadata.issuer !== issuer.replace(/\/$/, '')) throw new Error('OAuth issuer metadata mismatch.')
  if (!metadata.code_challenge_methods_supported?.includes('S256')) throw new Error('OAuth server does not support PKCE S256.')
  if (!metadata.grant_types_supported?.includes('authorization_code')) throw new Error('OAuth server does not support authorization_code.')
  if (!metadata.grant_types_supported?.includes('refresh_token')) throw new Error('OAuth server does not support refresh_token.')
  secureUrl(metadata.authorization_endpoint, 'OAuth authorization endpoint')
  secureUrl(metadata.token_endpoint, 'OAuth token endpoint')
  secureUrl(metadata.revocation_endpoint, 'OAuth revocation endpoint')
  return metadata
}

async function exchangeCode(fetch_impl, metadata, { code, client_id, redirect_uri, verifier, resource }, timeout_ms) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code', code, client_id, redirect_uri,
    code_verifier: verifier, resource,
  })
  const token = await requestJson(fetch_impl, metadata.token_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body,
  }, timeout_ms)
  if (typeof token.access_token !== 'string' || !token.access_token || token.token_type?.toLowerCase() !== 'bearer') {
    throw new Error('OAuth token response is invalid.')
  }
  if (typeof token.refresh_token !== 'string' || !token.refresh_token) throw new Error('OAuth token response is invalid.')
  if (!Number.isSafeInteger(token.expires_in) || token.expires_in <= 0) throw new Error('OAuth token expiry is invalid.')
  return token
}

async function exchangeRefresh(fetch_impl, metadata, { refresh_token, client_id, resource }, timeout_ms) {
  const token = await requestJson(fetch_impl, metadata.token_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token, client_id, resource }),
  }, timeout_ms)
  if (typeof token.access_token !== 'string' || !token.access_token || token.token_type?.toLowerCase() !== 'bearer'
    || (token.refresh_token !== undefined && (typeof token.refresh_token !== 'string' || !token.refresh_token))
    || !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0) {
    throw new Error('OAuth refresh response is invalid.')
  }
  return token
}

async function revokeToken(fetch_impl, endpoint, { token, client_id, resource }, timeout_ms) {
  let response
  try {
    response = await fetch_impl(endpoint, {
      method: 'POST', redirect: 'error',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token, client_id, resource }), signal: AbortSignal.timeout(timeout_ms),
    })
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw new Error('OAuth revoke timed out.')
    throw new Error('OAuth revoke failed.')
  }
  if (!response.ok) throw new Error('OAuth revoke failed.')
}

async function requestJson(fetch_impl, url, init = {}, timeout_ms = DEFAULT_REQUEST_TIMEOUT_MS) {
  let response
  try {
    response = await fetch_impl(url, {
      ...init,
      redirect: 'error',
      headers: { accept: 'application/json', ...init.headers },
      signal: AbortSignal.timeout(timeout_ms),
    })
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      throw Object.assign(new Error('Baimiao OAuth request timed out.'), {
        code: 'OAUTH_TIMEOUT', publicMessage: 'Baimiao OAuth request timed out.',
      })
    }
    throw Object.assign(new Error('Baimiao OAuth request failed.'), {
      code: 'OAUTH_FAILED', publicMessage: 'Baimiao OAuth request failed.',
    })
  }
  if (!response.ok) {
    let payload = null
    try { payload = await response.json() } catch {}
    if (response.status >= 500) throw Object.assign(new Error('Baimiao OAuth service is temporarily unavailable.'), { code: 'OAUTH_SERVER_ERROR', publicMessage: 'Baimiao OAuth service is temporarily unavailable. Please retry.' })
    if (init.body instanceof URLSearchParams && init.body.get('grant_type') === 'refresh_token'
      && (payload?.error === 'invalid_grant' || payload?.error === 'invalid_token')) throw reauthorizationRequired()
    throw new Error('OAuth request failed.')
  }
  if (!(response.headers.get('content-type') || '').includes('application/json')) throw new Error('OAuth server returned an invalid response.')
  return response.json()
}

async function createLoopbackCallback({ state, timeout_ms }) {
  let settle
  let reject_wait
  const wait_for_code = new Promise((resolve, reject) => { settle = resolve; reject_wait = reject })
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || '/', 'http://127.0.0.1')
    if (url.pathname !== CALLBACK_PATH) {
      response.writeHead(404).end('Not found')
      return
    }
    const received_state = url.searchParams.get('state') || ''
    if (!constantTimeEqual(state, received_state)) {
      response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('Authorization state mismatch. Return to your AI assistant and retry.')
      reject_wait(new Error('OAuth callback state mismatch.'))
      server.close()
      return
    }
    const oauth_error = url.searchParams.get('error')
    const code = url.searchParams.get('code')
    if (oauth_error || !code) {
      response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('Authorization was not completed. Return to your AI assistant and retry.')
      reject_wait(oauth_error === 'access_denied' ? authorizationDenied() : new Error(oauth_error ? 'OAuth authorization failed.' : 'OAuth callback did not contain a code.'))
      server.close()
      return
    }
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('Baimiao authorization completed. You can close this tab.')
    settle(code)
    server.close()
  })
  server.on('error', reject_wait)
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  const address = server.address()
  const timer = setTimeout(() => {
    reject_wait(new Error('OAuth authorization timed out.'))
    server.close()
  }, timeout_ms)
  timer.unref()
  wait_for_code.finally(() => clearTimeout(timer)).catch(() => {})
  return {
    redirect_uri: `http://127.0.0.1:${address.port}${CALLBACK_PATH}`,
    wait_for_code,
    cancel() { clearTimeout(timer); server.close() },
  }
}

async function openSystemBrowser(url) {
  const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32.exe' : 'xdg-open'
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url]
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

function defaultCredentialPath() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Baimiao PDF', 'oauth.json')
  if (process.platform === 'win32') return path.join(os.homedir(), 'AppData', 'Roaming', 'Baimiao PDF', 'oauth.json')
  return path.join(os.homedir(), '.config', 'baimiao', 'oauth.json')
}

function validCredentialBoundary(value, audience, client_id) {
  return typeof value.access_token === 'string' && value.access_token
    && value.token_type?.toLowerCase() === 'bearer'
    && Number.isFinite(value.expires_at)
    && typeof value.refresh_token === 'string' && value.refresh_token
    && value.client_id === client_id
    && value.audience === audience
    && typeof value.issuer === 'string'
    && String(value.scope || '').split(' ').includes(DEFAULT_SCOPE)
}

function secureUrl(value, label) {
  const url = new URL(value)
  const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(url.hostname)
  if (url.protocol !== 'https:' && !loopback) throw new Error(`${label} must use HTTPS except on loopback.`)
  if (url.username || url.password) throw new Error(`${label} must not contain credentials.`)
  return url
}

function constantTimeEqual(expected, actual) {
  const left = Buffer.from(expected)
  const right = Buffer.from(actual)
  return left.length === right.length && timingSafeEqual(left, right)
}
function base64url(value) { return Buffer.from(value).toString('base64url') }
async function cryptoDigest(value) { return (await import('node:crypto')).createHash('sha256').update(value, 'ascii').digest() }
function authRequired() {
  return Object.assign(new Error('Baimiao authorization is required. Run login_baimiao and retry.'), {
    code: 'AUTH_REQUIRED', publicMessage: 'Baimiao authorization is required. Run login_baimiao and retry.',
  })
}
function reauthorizationRequired() {
  return Object.assign(new Error('Baimiao authorization expired or was revoked. Run login_baimiao to authorize again.'), {
    code: 'OAUTH_REAUTH_REQUIRED', publicMessage: 'Baimiao authorization expired or was revoked. Run login_baimiao to authorize again.',
  })
}
function authorizationDenied() {
  return Object.assign(new Error('Baimiao authorization was denied. No credentials were changed.'), {
    code: 'OAUTH_ACCESS_DENIED', publicMessage: 'Baimiao authorization was denied. No credentials were changed.',
  })
}
function sanitizeOAuthError(error) {
  if (['AUTH_REQUIRED', 'OAUTH_TIMEOUT', 'OAUTH_REAUTH_REQUIRED', 'OAUTH_ACCESS_DENIED', 'OAUTH_SERVER_ERROR'].includes(error?.code)) return error
  return Object.assign(new Error('Baimiao OAuth failed.'), {
    code: 'OAUTH_FAILED', publicMessage: 'Baimiao OAuth failed.',
  })
}
