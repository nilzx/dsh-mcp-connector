/**
 * The interactive OAuth 2.1 flow for one MCP server.
 *
 * `authorize()` runs discovery and either proves the stored token still works
 * or produces the URL the user must open. The redirect lands on a loopback
 * listener, whose callback validates `state`, redeems the code with PKCE, and
 * notifies the owning connection so it can reconnect. Nothing here blocks a
 * model turn: an authorization that needs a human leaves the server in
 * `authorizing` until the browser comes back.
 *
 * @module dsh-mcp-connector/oauth/flow
 */

import { spawn } from 'node:child_process'
import { auth } from '@modelcontextprotocol/client'
import { startLoopbackServer } from './loopback.js'
import { ConnectorOAuthProvider, clientMetadataFor } from './provider.js'
import { OAuthRecordStore, recordIdForServer } from './store.js'

/** Bind error codes indicating a specific loopback port is unavailable. */
const FALLBACK_PORT_ERRORS = new Set(['EADDRINUSE', 'EACCES', 'EPERM'])

/**
 * Validate and build the platform command used to open a URL in the default browser.
 * @param url - the authorization URL.
 * @param platform - Node `process.platform` value.
 * @returns `[command, args]`.
 */
export function browserCommand(url, platform = process.platform) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('authorization URL is not a valid URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`refusing to open non-http(s) authorization URL (${parsed.protocol})`)
  }
  const href = parsed.href
  if (platform === 'darwin') return ['open', [href]]
  // Avoid cmd.exe on Windows: `cmd /c start` splits unquoted `&` query
  // separators and truncates OAuth authorization URLs after the first param.
  if (platform === 'win32') return ['rundll32', ['url.dll,FileProtocolHandler', href]]
  return ['xdg-open', [href]]
}

/**
 * Open a URL in the platform's default browser.
 * @param url - the authorization URL.
 * @param logger - diagnostic sink.
 * @param options - optional `{ platform, spawnFn }` overrides.
 */
export function openInBrowser(url, logger, { platform = process.platform, spawnFn = spawn } = {}) {
  try {
    const [command, args] = browserCommand(url, platform)
    const child = spawnFn(command, args, { stdio: 'ignore', detached: true, windowsHide: true })
    child.on('error', error => logger.warn(`could not open a browser automatically: ${error.message}`))
    child.unref()
  } catch (error) {
    logger.warn(`could not open a browser automatically: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * One server's OAuth state machine.
 */
export class OAuthFlow {
  /**
   * @param options - `{ entry, credentials, scope, logger, fetchFn, openBrowser }`.
   */
  constructor({ entry, credentials, scope, logger, fetchFn = globalThis.fetch, openBrowser = openInBrowser }) {
    this.entry = entry
    this.logger = logger
    this.fetchFn = fetchFn
    this.openBrowser = openBrowser
    this.store = new OAuthRecordStore({
      credentials,
      scope,
      id: recordIdForServer(entry.name),
      serverName: entry.name,
    })
    this.loopback = undefined
    this.provider = undefined
    this.readyPromise = undefined
    this.authorizationUrl = undefined
    this.disposed = false
    /** Notified after a callback redeems the code; the connection reconnects. */
    this.onAuthorized = undefined
    /** Notified after a callback fails, so the connection drops the stale URL. */
    this.onAuthorizationFailed = undefined
  }

  /**
   * Start the loopback listener and build the provider (idempotent).
   * @returns the provider.
   */
  async ready() {
    if (this.provider !== undefined) return this.provider
    if (this.readyPromise === undefined) {
      const pending = this.#createProvider().catch((error) => {
        if (this.readyPromise === pending) this.readyPromise = undefined
        throw error
      })
      this.readyPromise = pending
    }
    return this.readyPromise
  }

  /**
   * Build the loopback listener and provider once.
   * @returns the provider.
   */
  async #createProvider() {
    const stored = await this.store.read()
    const preferred = this.entry.auth.callbackPort || stored?.callbackPort || 0
    let loopback
    let fallbackUsed = false
    try {
      loopback = await startLoopbackServer({
        port: preferred,
        onCallback: params => this.#handleCallback(params),
      })
    } catch (error) {
      if (preferred === 0 || !FALLBACK_PORT_ERRORS.has(error?.code)) throw error
      const staticHint = this.entry.auth.clientId === undefined
        ? ''
        : ' (if your configured OAuth client requires a fixed redirect URI, set auth.callbackPort to an available registered port)'
      this.logger.warn(
        `loopback port ${preferred} is unavailable (${error.code}); using an ephemeral port for this authorization${staticHint}`,
      )
      loopback = await startLoopbackServer({ port: 0, onCallback: params => this.#handleCallback(params) })
      fallbackUsed = true
    }
    try {
      const portChanged = stored?.callbackPort !== undefined && stored.callbackPort !== loopback.port
      const registeredUris = Array.isArray(stored?.clientInformation?.redirect_uris)
        ? stored.clientInformation.redirect_uris
        : undefined
      const uriMismatch = registeredUris !== undefined && !registeredUris.includes(loopback.url)
      const redirectChanged = fallbackUsed || portChanged || uriMismatch
      if (redirectChanged || stored?.callbackPort !== loopback.port) {
        await this.store.update(current => ({
          ...current,
          callbackPort: loopback.port,
          // A changed redirect URI invalidates the dynamic registration.
          ...(redirectChanged ? { clientInformation: undefined } : {}),
        }))
      }
      const authConfig = this.entry.auth
      const provider = new ConnectorOAuthProvider({
        store: this.store,
        redirectUrl: loopback.url,
        clientId: authConfig.clientId,
        clientSecret: authConfig.clientSecret,
        clientMetadata: clientMetadataFor({
          redirectUrl: loopback.url,
          clientName: authConfig.clientName,
          scopes: authConfig.scopes,
          hasSecret: authConfig.clientSecret !== undefined,
        }),
        onAuthorization: (url) => {
          this.authorizationUrl = url.toString()
          this.logger.warn(`authorization required; open this URL to sign in: ${this.authorizationUrl}`)
          if (this.entry.openBrowser) this.openBrowser(this.authorizationUrl, this.logger)
        },
      })
      if (this.disposed) {
        throw new Error('OAuth flow was disposed during initialization')
      }
      this.loopback = loopback
      this.provider = provider
      return this.provider
    } catch (error) {
      await loopback.close().catch(() => {})
      throw error
    }
  }

  /**
   * Ensure an access token exists, starting the interactive flow when needed.
   * @param options - `{ signal }` for cancellation.
   * @returns `{ status: 'authorized' }` or `{ status: 'redirect', url }`.
   */
  async authorize({ signal } = {}) {
    signal?.throwIfAborted()
    const provider = await this.ready()
    const authOptions = {
      serverUrl: this.entry.url,
      scope: this.entry.auth.scopes,
      fetchFn: this.fetchFn,
      skipIssuerMetadataValidation: this.entry.auth.skipIssuerMetadataValidation,
    }
    const result = await auth(provider, authOptions)
    signal?.throwIfAborted()
    if (result === 'AUTHORIZED') return { status: 'authorized' }
    if (this.authorizationUrl === undefined) {
      throw new Error('the authorization server asked for a redirect but produced no authorization URL')
    }
    return { status: 'redirect', url: this.authorizationUrl }
  }

  /**
   * Redeem an authorization callback (loopback or a manually supplied code).
   * @param params - callback search params carrying `code`, `state`, `iss`.
   * @returns `{ status: 'authorized' }`.
   */
  async complete(params) {
    const payload = await this.store.read()
    const expectedState = payload?.state
    const receivedState = params.get('state')
    if (expectedState === undefined) throw new Error('no authorization request is pending for this server')
    if (receivedState !== expectedState) throw new Error('the authorization response state does not match the pending request')
    const error = params.get('error')
    if (error !== null) {
      const description = params.get('error_description') ?? ''
      throw new Error(`the authorization server returned "${error}"${description === '' ? '' : `: ${description}`}`)
    }
    const code = params.get('code')
    if (code === null || code === '') throw new Error('the authorization response carries no code')
    const issuer = params.get('iss') ?? undefined
    const provider = await this.ready()
    const result = await auth(provider, {
      serverUrl: this.entry.url,
      authorizationCode: code,
      iss: issuer,
      scope: this.entry.auth.scopes,
      fetchFn: this.fetchFn,
      skipIssuerMetadataValidation: this.entry.auth.skipIssuerMetadataValidation,
    })
    if (result !== 'AUTHORIZED') throw new Error('the token exchange did not complete')
    this.authorizationUrl = undefined
    this.logger.info('authorization complete; tokens are stored')
    return { status: 'authorized' }
  }

  /**
   * Handle one browser callback and notify the owning connection.
   * @param params - callback search params.
   * @returns page outcome.
   */
  async #handleCallback(params) {
    try {
      const result = await this.complete(params)
      await this.onAuthorized?.(result)
      return {
        ok: true,
        message: 'DeepSeek Harness now has an access token for this server. You can close this window and return to the app.',
      }
    } catch (error) {
      // A code that failed to redeem must not be retried with the same link:
      // drop the pending verifier and let the next attempt start clean.
      this.authorizationUrl = undefined
      await this.store.invalidate('verifier').catch(() => {})
      this.onAuthorizationFailed?.()
      this.logger.warn(`authorization callback failed: ${error instanceof Error ? error.message : String(error)}`)
      return {
        ok: false,
        message: `${error instanceof Error ? error.message : String(error)} — return to DeepSeek Harness and start the authorization again.`,
      }
    }
  }

  /**
   * Whether a stored token set exists.
   * @returns true when tokens are stored.
   */
  async hasTokens() {
    const payload = await this.store.read()
    return payload?.tokens !== undefined
  }

  /** Forget the stored authorization. */
  async logout() {
    await this.store.clear()
    this.authorizationUrl = undefined
  }

  /** Release the loopback listener. */
  async dispose() {
    this.disposed = true
    const loopback = this.loopback
    this.loopback = undefined
    this.provider = undefined
    this.readyPromise = undefined
    if (loopback !== undefined) await loopback.close()
  }
}