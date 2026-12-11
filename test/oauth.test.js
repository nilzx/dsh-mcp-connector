import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'
import { apply } from '../index.js'
import { normalizeConfig } from '../src/config.js'
import { OAuthFlow, browserCommand, openInBrowser } from '../src/oauth/flow.js'
import { createCredentialStore, createFakeContext, waitFor } from './helpers/fake-ctx.js'
import { startOAuthMcpServer } from './helpers/oauth-http-server.js'

/** Mount one remote server against the fixture. */
async function mount(fixture, credentials, auth, overrides = {}) {
  const harness = createFakeContext({ services: { credentials } })
  await apply(harness.ctx, {
    servers: {
      remote: {
        transport: 'streamable-http',
        url: fixture.url,
        auth,
        tools: { default: 'allow' },
        ...overrides,
      },
    },
  })
  return harness
}

describe('OAuth over Streamable HTTP', () => {
  let fixture
  let credentials

  before(async () => {
    fixture = await startOAuthMcpServer()
    credentials = createCredentialStore()
  })

  after(async () => {
    await fixture.close()
  })

  it('opens authorization, completes the loopback callback, and connects', async () => {
    const harness = await mount(fixture, credentials, { type: 'oauth', openBrowser: false })

    const [pending] = (await harness.callTool('mcp_connector_status')).servers
    assert.equal(pending.state, 'authorizing')
    assert.ok(pending.authorizationUrl.startsWith(`${fixture.origin}/authorize`), pending.authorizationUrl)
    assert.equal(pending.toolCount, 0)

    // A repeated authorize call reuses the pending URL instead of starting a
    // new request that would invalidate the page the user already opened.
    const repeated = await harness.callTool('mcp_connector_authorize', { server: 'remote' })
    assert.equal(repeated.authorizationUrl, pending.authorizationUrl)
    assert.equal(fixture.state.authorizations, 0)

    // Be the browser: follow the authorization endpoint's redirect to the
    // connector's loopback listener.
    const authorization = await fetch(pending.authorizationUrl, { redirect: 'manual' })
    assert.equal(authorization.status, 302)
    const callbackUrl = authorization.headers.get('location')
    assert.match(callbackUrl, /^http:\/\/127\.0\.0\.1:\d+\/callback\?/)
    const callback = await fetch(callbackUrl)
    assert.equal(callback.status, 200)
    assert.match(await callback.text(), /Authorization complete/)

    const connected = await waitFor(async () => {
      const [server] = (await harness.callTool('mcp_connector_status')).servers
      return server.state === 'connected' ? server : false
    }, { what: 'reconnect after authorization' })

    assert.equal(connected.toolCount, 2)
    assert.equal(connected.authorizationUrl, undefined)
    assert.equal(fixture.state.registrations, 1)
    assert.equal(fixture.state.authorizations, 1)
    assert.equal(fixture.state.tokenRequests, 1)

    const value = await harness.callTool('mcp__remote__whoami')
    assert.deepEqual(value, { content: [{ type: 'text', text: 'authorized' }] })
    assert.match(fixture.state.lastMcpAuthorizationHeader, /^Bearer at-/)

    const record = credentials.records.get('mcp-connector/server-remote')
    assert.equal(record.kind, 'grant')
    assert.equal(record.payload.version, 1)
    assert.match(record.payload.tokens.access_token, /^at-/)
    assert.ok(record.payload.clientInformation.client_id.startsWith('client-'))

    await harness.dispose()
  })

  it('reuses the persisted registration and tokens without a new authorization', async () => {
    const harness = await mount(fixture, credentials, { type: 'oauth', openBrowser: false })
    const [server] = (await harness.callTool('mcp_connector_status')).servers
    assert.equal(server.state, 'connected')
    assert.equal(server.auth, 'oauth')
    assert.equal(fixture.state.authorizations, 1)
    assert.equal(fixture.state.registrations, 1)

    const value = await harness.callTool('mcp__remote__echo', { text: 'again' })
    assert.deepEqual(value, { content: [{ type: 'text', text: 'echo:again' }] })
    await harness.dispose()
  })

  it('forgets tokens on logout and reports the server idle', async () => {
    const harness = await mount(fixture, credentials, { type: 'oauth', openBrowser: false })
    const snapshot = await harness.callTool('mcp_connector_logout', { server: 'remote' })
    assert.equal(snapshot.state, 'idle')
    assert.equal(harness.tools.has('mcp__remote__whoami'), false)
    assert.equal(credentials.records.has('mcp-connector/server-remote'), false)
    await harness.dispose()
  })

  it('authorizes a static bearer token without OAuth', async () => {
    fixture.state.accessTokens.add('static-token')
    const harness = await mount(fixture, credentials, { type: 'bearer', token: 'static-token' })
    const [server] = (await harness.callTool('mcp_connector_status')).servers
    assert.equal(server.state, 'connected')
    const value = await harness.callTool('mcp__remote__whoami')
    assert.deepEqual(value, { content: [{ type: 'text', text: 'authorized' }] })
    assert.equal(fixture.state.lastMcpAuthorizationHeader, 'Bearer static-token')
    await harness.dispose()
  })
})
describe('OAuth discovery through the 401 challenge', () => {
  it('surfaces a sign-in URL even when the server publishes no well-known metadata', async () => {
    const challengeFixture = await startOAuthMcpServer({ challengeOnly: true })
    const store = createCredentialStore()
    const harness = createFakeContext({ services: { credentials: store } })
    try {
      await apply(harness.ctx, {
        servers: {
          remote: {
            transport: 'streamable-http',
            url: challengeFixture.url,
            auth: { type: 'oauth', openBrowser: false },
            tools: { default: 'allow' },
            reconnect: { enabled: false },
          },
        },
      })

      // The pre-connect well-known probes fail; the connection's own 401
      // challenge is what produces the authorization URL.
      const [pending] = (await harness.callTool('mcp_connector_status')).servers
      assert.equal(pending.state, 'authorizing')
      assert.ok(pending.authorizationUrl.startsWith(`${challengeFixture.origin}/authorize`), pending.authorizationUrl)

      const authorization = await fetch(pending.authorizationUrl, { redirect: 'manual' })
      const callbackUrl = authorization.headers.get('location')
      const callback = await fetch(callbackUrl)
      assert.equal(callback.status, 200)
      await callback.text()

      const connected = await waitFor(async () => {
        const [server] = (await harness.callTool('mcp_connector_status')).servers
        return server.state === 'connected' ? server : false
      }, { what: 'connect after challenge-based authorization' })
      assert.equal(connected.toolCount, 2)
      assert.equal(challengeFixture.state.accessTokens.size, 1)
    } finally {
      await harness.dispose()
      await challengeFixture.close()
    }
  })
})

describe('failed authorization callbacks', () => {
  it('drops the stale link and starts a fresh authorization', async () => {
    const local = await startOAuthMcpServer()
    const store = createCredentialStore()
    const harness = await mount(local, store, { type: 'oauth', openBrowser: false })
    try {
      const [pending] = (await harness.callTool('mcp_connector_status')).servers
      assert.equal(pending.state, 'authorizing')

      const authorization = await fetch(pending.authorizationUrl, { redirect: 'manual' })
      const callbackUrl = new URL(authorization.headers.get('location'))
      callbackUrl.searchParams.set('state', 'not-the-pending-state')
      const rejected = await fetch(callbackUrl)
      assert.equal(rejected.status, 400)
      assert.match(await rejected.text(), /state does not match/)

      const retried = await harness.callTool('mcp_connector_authorize', { server: 'remote' })
      assert.equal(retried.state, 'authorizing')
      assert.notEqual(retried.authorizationUrl, pending.authorizationUrl)
      assert.ok(retried.authorizationUrl.includes('state='))
    } finally {
      await harness.dispose()
      await local.close()
    }
  })
})

/** Follow an authorization redirect and deliver the loopback callback. */
async function completeAuthorization(authorizationUrl) {
  const authorization = await fetch(authorizationUrl, { redirect: 'manual' })
  assert.equal(authorization.status, 302)
  const callbackUrl = authorization.headers.get('location')
  const callback = await fetch(callbackUrl)
  assert.equal(callback.status, 200)
  await callback.text()
  return callbackUrl
}

describe('lazy credentials service resolution (issue #4)', () => {
  it('recovers on retry when the credentials service initializes after apply', async () => {
    const fixture = await startOAuthMcpServer()
    const credentials = createCredentialStore()
    const services = {}
    const harness = createFakeContext({ services })
    try {
      await apply(harness.ctx, {
        servers: {
          remote: {
            transport: 'streamable-http',
            url: fixture.url,
            auth: { type: 'oauth', openBrowser: false },
            reconnect: { initialDelayMs: 25, maxDelayMs: 25, maxAttempts: 10 },
            tools: { default: 'allow' },
          },
        },
      })

      const [initial] = (await harness.callTool('mcp_connector_status')).servers
      assert.equal(initial.state, 'reconnecting')
      assert.match(initial.lastError, /credentials service is currently unavailable/)

      // Simulate async credentials provider becoming ready after apply().
      services.credentials = credentials

      const pending = await waitFor(async () => {
        const [server] = (await harness.callTool('mcp_connector_status')).servers
        return server.state === 'authorizing' ? server : false
      }, { what: 'OAuth server to observe late credentials on retry' })

      await completeAuthorization(pending.authorizationUrl)

      const connected = await waitFor(async () => {
        const [server] = (await harness.callTool('mcp_connector_status')).servers
        return server.state === 'connected' ? server : false
      }, { what: 'OAuth server to connect after late credentials' })
      assert.equal(connected.toolCount, 2)
    } finally {
      await harness.dispose()
      await fixture.close()
    }
  })

  it('recovers on manual reconnect after retry budget exhaustion once credentials arrive', async () => {
    const fixture = await startOAuthMcpServer()
    const credentials = createCredentialStore()
    const services = {}
    const harness = createFakeContext({ services })
    try {
      await apply(harness.ctx, {
        servers: {
          remote: {
            transport: 'streamable-http',
            url: fixture.url,
            auth: { type: 'oauth', openBrowser: false },
            reconnect: { initialDelayMs: 5, maxDelayMs: 5, maxAttempts: 2 },
            tools: { default: 'allow' },
          },
        },
      })

      const exhausted = await waitFor(async () => {
        const [server] = (await harness.callTool('mcp_connector_status')).servers
        return server.state === 'failed' ? server : false
      }, { what: 'OAuth server to exhaust retries without credentials' })
      assert.equal(exhausted.reason, 'gave-up')
      assert.match(exhausted.lastError, /credentials service is currently unavailable/)

      services.credentials = credentials
      const reconnected = await harness.callTool('mcp_connector_reconnect', { server: 'remote' })
      assert.equal(reconnected.state, 'authorizing')

      await completeAuthorization(reconnected.authorizationUrl)
      const connected = await waitFor(async () => {
        const [server] = (await harness.callTool('mcp_connector_status')).servers
        return server.state === 'connected' ? server : false
      }, { what: 'OAuth server to connect after manual reconnect' })
      assert.equal(connected.toolCount, 2)
    } finally {
      await harness.dispose()
      await fixture.close()
    }
  })

  it('resolves delayed credentials for non-OAuth ${credential:...} templates on retry', async () => {
    const fixture = await startOAuthMcpServer()
    fixture.state.accessTokens.add('delayed-secret-token')
    const credentials = createCredentialStore({ values: { API_TOKEN: 'delayed-secret-token' } })
    const services = {}
    const harness = createFakeContext({ services })
    try {
      await apply(harness.ctx, {
        servers: {
          remote: {
            transport: 'streamable-http',
            url: fixture.url,
            auth: { type: 'bearer', token: '${credential:API_TOKEN}' },
            reconnect: { initialDelayMs: 25, maxDelayMs: 25, maxAttempts: 10 },
            tools: { default: 'allow' },
          },
        },
      })

      const [initial] = (await harness.callTool('mcp_connector_status')).servers
      assert.equal(initial.state, 'reconnecting')
      assert.match(initial.lastError, /currently unavailable/)

      services.credentials = credentials
      const connected = await waitFor(async () => {
        const [server] = (await harness.callTool('mcp_connector_status')).servers
        return server.state === 'connected' ? server : false
      }, { what: 'bearer server to expand credential template on retry' })
      assert.equal(connected.toolCount, 2)
      assert.equal(fixture.state.lastMcpAuthorizationHeader, 'Bearer delayed-secret-token')
    } finally {
      await harness.dispose()
      await fixture.close()
    }
  })

  it('keeps unauthenticated servers working when credentials are absent', async () => {
    const fixture = await startOAuthMcpServer({ requireToken: false })
    const harness = createFakeContext({ services: {} })
    try {
      await apply(harness.ctx, {
        servers: {
          open: {
            transport: 'streamable-http',
            url: fixture.url,
            auth: { type: 'none' },
            tools: { default: 'allow' },
          },
        },
      })
      const [server] = (await harness.callTool('mcp_connector_status')).servers
      assert.equal(server.state, 'connected')
      assert.equal(server.toolCount, 2)
    } finally {
      await harness.dispose()
      await fixture.close()
    }
  })
})

describe('browser launching on Windows and other platforms (issue #5)', () => {
  const fullUrl = 'https://auth.example.com/authorize?response_type=code&client_id=synthetic-client'
    + '&code_challenge=BUEycVw0Rdv2deoJvo57oINAzFAL-QcmygOAj6_q1d4&code_challenge_method=S256'
    + '&redirect_uri=http%3A%2F%2F127.0.0.1%3A51143%2Fcallback&state=abc_123-XYZ&scope=mcp&resource=https%3A%2F%2Fmcp.example.com'

  it('uses shell-free rundll32 on win32 so & query parameters are not truncated', () => {
    const [command, args] = browserCommand(fullUrl, 'win32')
    assert.equal(command, 'rundll32')
    assert.deepEqual(args, ['url.dll,FileProtocolHandler', fullUrl])
    assert.notEqual(command, 'cmd')

    assert.deepEqual(browserCommand(fullUrl, 'darwin'), ['open', [fullUrl]])
    assert.deepEqual(browserCommand(fullUrl, 'linux'), ['xdg-open', [fullUrl]])
  })

  it('spawns rundll32 with detached/windowsHide options and encodes unsafe characters', () => {
    const calls = []
    let unrefCalled = false
    const fakeSpawn = (command, args, options) => {
      calls.push({ command, args, options })
      const child = new EventEmitter()
      child.unref = () => { unrefCalled = true }
      return child
    }
    const warnings = []
    const logger = { warn: msg => warnings.push(msg) }

    const rawUrl = 'https://auth.example.com/authorize?response_type=code&scope=read write&note="quoted"'
    openInBrowser(rawUrl, logger, { platform: 'win32', spawnFn: fakeSpawn })

    assert.equal(warnings.length, 0)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].command, 'rundll32')
    assert.deepEqual(calls[0].args, [
      'url.dll,FileProtocolHandler',
      'https://auth.example.com/authorize?response_type=code&scope=read%20write&note=%22quoted%22',
    ])
    assert.deepEqual(calls[0].options, { stdio: 'ignore', detached: true, windowsHide: true })
    assert.equal(unrefCalled, true)
  })

  it('refuses non-http(s) and invalid URLs without spawning', () => {
    let spawned = false
    const fakeSpawn = () => {
      spawned = true
      throw new Error('must not spawn')
    }
    const warnings = []
    const logger = { warn: msg => warnings.push(msg) }

    openInBrowser('file:///C:/Windows/System32/calc.exe', logger, { platform: 'win32', spawnFn: fakeSpawn })
    openInBrowser('javascript:alert(1)', logger, { platform: 'win32', spawnFn: fakeSpawn })
    openInBrowser('not a url', logger, { platform: 'win32', spawnFn: fakeSpawn })

    assert.equal(spawned, false)
    assert.equal(warnings.length, 3)
  })

  it('passes the complete SDK authorization URL with all query parameters to openBrowser', async () => {
    const fixture = await startOAuthMcpServer()
    const credentials = createCredentialStore()
    const opened = []
    const entry = normalizeConfig({
      servers: {
        remote: {
          transport: 'streamable-http',
          url: fixture.url,
          auth: { type: 'oauth', scopes: 'mcp', openBrowser: true },
        },
      },
    }).servers[0]
    const flow = new OAuthFlow({
      entry,
      credentials,
      scope: 'mcp-connector',
      logger: { warn() {}, info() {} },
      openBrowser: (url, logger) => {
        opened.push({ url, win32: browserCommand(url, 'win32'), logger })
      },
    })
    try {
      const result = await flow.authorize()
      assert.equal(result.status, 'redirect')
      assert.equal(opened.length, 1)
      assert.equal(opened[0].url, result.url)
      const [command, args] = opened[0].win32
      assert.equal(command, 'rundll32')
      assert.equal(args[0], 'url.dll,FileProtocolHandler')
      assert.equal(args[1], result.url)
      const parsed = new URL(args[1])
      for (const key of ['response_type', 'client_id', 'code_challenge', 'code_challenge_method', 'redirect_uri', 'state']) {
        assert.ok(parsed.searchParams.has(key), `expected query param ${key} in ${args[1]}`)
      }
    } finally {
      await flow.dispose()
      await fixture.close()
    }
  })
})

describe('callback port fallback and readyPromise recovery (issue #6)', () => {
  for (const code of ['EACCES', 'EPERM', 'EADDRINUSE']) {
    it(`falls back to an ephemeral port on ${code} for a stored preferred port and re-registers`, async () => {
      const fixture = await startOAuthMcpServer()
      const blockedPort = 51143
      const credentials = createCredentialStore({
        records: {
          'mcp-connector/server-remote': {
            kind: 'grant',
            payload: {
              version: 1,
              server: 'remote',
              callbackPort: blockedPort,
              clientInformation: {
                client_id: 'stale-client',
                redirect_uris: [`http://127.0.0.1:${blockedPort}/callback`],
              },
            },
          },
        },
      })
      fixture.state.clients.set('stale-client', { redirect_uris: [`http://127.0.0.1:${blockedPort}/callback`] })
      const originalListen = net.Server.prototype.listen
      const attempts = []
      net.Server.prototype.listen = function (...args) {
        attempts.push(args[0])
        if (args[0] === blockedPort) {
          const error = Object.assign(new Error(`listen ${code}: unavailable 127.0.0.1:${blockedPort}`), { code })
          queueMicrotask(() => this.emit('error', error))
          return this
        }
        return originalListen.apply(this, args)
      }
      const harness = createFakeContext({ services: { credentials } })
      try {
        await apply(harness.ctx, {
          servers: {
            remote: {
              transport: 'streamable-http',
              url: fixture.url,
              auth: { type: 'oauth', openBrowser: false },
              reconnect: { enabled: false },
              tools: { default: 'allow' },
            },
          },
        })
        assert.deepEqual(attempts, [blockedPort, 0])
        const [pending] = (await harness.callTool('mcp_connector_status')).servers
        assert.equal(pending.state, 'authorizing')

        await completeAuthorization(pending.authorizationUrl)
        const connected = await waitFor(async () => {
          const [server] = (await harness.callTool('mcp_connector_status')).servers
          return server.state === 'connected' ? server : false
        }, { what: `connect after ${code} fallback` })
        assert.equal(connected.toolCount, 2)
        assert.equal(fixture.state.registrations, 1)

        const stored = credentials.records.get('mcp-connector/server-remote').payload
        assert.notEqual(stored.callbackPort, blockedPort)
        assert.notEqual(stored.clientInformation.client_id, 'stale-client')
      } finally {
        net.Server.prototype.listen = originalListen
        await harness.dispose()
        await fixture.close()
      }
    })
  }

  it('invalidates stale dynamic registration when an explicit callbackPort change binds directly', async () => {
    const fixture = await startOAuthMcpServer()
    // Find an available fixed port to configure explicitly.
    const probe = net.createServer()
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
    const newPort = probe.address().port
    await new Promise(resolve => probe.close(resolve))
    const oldPort = newPort === 51143 ? 51144 : 51143

    const credentials = createCredentialStore({
      records: {
        'mcp-connector/server-remote': {
          kind: 'grant',
          payload: {
            version: 1,
            server: 'remote',
            callbackPort: oldPort,
            clientInformation: {
              client_id: 'old-port-client',
              redirect_uris: [`http://127.0.0.1:${oldPort}/callback`],
            },
          },
        },
      },
    })
    fixture.state.clients.set('old-port-client', { redirect_uris: [`http://127.0.0.1:${oldPort}/callback`] })
    const harness = createFakeContext({ services: { credentials } })
    try {
      await apply(harness.ctx, {
        servers: {
          remote: {
            transport: 'streamable-http',
            url: fixture.url,
            auth: { type: 'oauth', callbackPort: newPort, openBrowser: false },
            reconnect: { enabled: false },
            tools: { default: 'allow' },
          },
        },
      })
      const [pending] = (await harness.callTool('mcp_connector_status')).servers
      assert.equal(pending.state, 'authorizing')

      await completeAuthorization(pending.authorizationUrl)
      const connected = await waitFor(async () => {
        const [server] = (await harness.callTool('mcp_connector_status')).servers
        return server.state === 'connected' ? server : false
      }, { what: 'connect after explicit callbackPort change' })
      assert.equal(connected.toolCount, 2)
      assert.equal(fixture.state.registrations, 1)

      const stored = credentials.records.get('mcp-connector/server-remote').payload
      assert.equal(stored.callbackPort, newPort)
      assert.notEqual(stored.clientInformation.client_id, 'old-port-client')
    } finally {
      await harness.dispose()
      await fixture.close()
    }
  })

  it('reuses valid tokens after EACCES port fallback and re-authorizes cleanly if old client refresh fails', async () => {
    const fixture = await startOAuthMcpServer()
    const credentials = createCredentialStore()
    let harness = await mount(fixture, credentials, { type: 'oauth', openBrowser: false }, { reconnect: { enabled: false } })
    const originalListen = net.Server.prototype.listen
    try {
      const [pending] = (await harness.callTool('mcp_connector_status')).servers
      await completeAuthorization(pending.authorizationUrl)
      await waitFor(async () => {
        const [server] = (await harness.callTool('mcp_connector_status')).servers
        return server.state === 'connected' ? server : false
      }, { what: 'initial OAuth connection' })
      const savedPort = credentials.records.get('mcp-connector/server-remote').payload.callbackPort
      const firstClientId = credentials.records.get('mcp-connector/server-remote').payload.clientInformation.client_id
      await harness.dispose()

      // Restart while the saved port returns EACCES: valid access token still connects immediately.
      net.Server.prototype.listen = function (...args) {
        if (args[0] === savedPort) {
          queueMicrotask(() => this.emit('error', Object.assign(new Error(`listen EACCES 127.0.0.1:${savedPort}`), { code: 'EACCES' })))
          return this
        }
        return originalListen.apply(this, args)
      }
      harness = await mount(fixture, credentials, { type: 'oauth', openBrowser: false }, { reconnect: { enabled: false } })
      const [restarted] = (await harness.callTool('mcp_connector_status')).servers
      assert.equal(restarted.state, 'connected')
      assert.notEqual(credentials.records.get('mcp-connector/server-remote').payload.callbackPort, savedPort)
      assert.equal(credentials.records.get('mcp-connector/server-remote').payload.clientInformation, undefined)
      await harness.dispose()

      // Now expire the access token so refresh is attempted with a newly registered client:
      // the strict server rejects the old client's refresh token (invalid_grant) and the flow
      // recovers cleanly into fresh interactive authorization.
      fixture.state.accessTokens.clear()
      net.Server.prototype.listen = originalListen
      harness = await mount(fixture, credentials, { type: 'oauth', openBrowser: false }, { reconnect: { enabled: false } })
      const [reauth] = (await harness.callTool('mcp_connector_status')).servers
      assert.equal(reauth.state, 'authorizing')

      await completeAuthorization(reauth.authorizationUrl)
      const recovered = await waitFor(async () => {
        const [server] = (await harness.callTool('mcp_connector_status')).servers
        return server.state === 'connected' ? server : false
      }, { what: 'reconnect after client-bound refresh rejection' })
      assert.equal(recovered.toolCount, 2)
      assert.notEqual(credentials.records.get('mcp-connector/server-remote').payload.clientInformation.client_id, firstClientId)
    } finally {
      net.Server.prototype.listen = originalListen
      await harness.dispose()
      await fixture.close()
    }
  })

  it('does not retry when preferred port is 0 or when a non-fallback error occurs', async () => {
    const originalListen = net.Server.prototype.listen
    try {
      for (const code of ['EADDRINUSE', 'EACCES', 'EPERM']) {
        const attempts = []
        net.Server.prototype.listen = function (...args) {
          attempts.push(args[0])
          queueMicrotask(() => this.emit('error', Object.assign(new Error(code), { code })))
          return this
        }
        const flow = new OAuthFlow({
          entry: { name: 'remote', auth: { callbackPort: 0 } },
          credentials: createCredentialStore(),
          scope: 'mcp-connector',
          logger: { warn() {} },
        })
        try {
          await assert.rejects(flow.ready(), error => error.code === code)
          assert.deepEqual(attempts, [0])
        } finally {
          await flow.dispose()
        }
      }

      const einvalAttempts = []
      net.Server.prototype.listen = function (...args) {
        einvalAttempts.push(args[0])
        queueMicrotask(() => this.emit('error', Object.assign(new Error('EINVAL'), { code: 'EINVAL' })))
        return this
      }
      const flow = new OAuthFlow({
        entry: { name: 'remote', auth: { callbackPort: 51143 } },
        credentials: createCredentialStore(),
        scope: 'mcp-connector',
        logger: { warn() {} },
      })
      try {
        await assert.rejects(flow.ready(), error => error.code === 'EINVAL')
        assert.deepEqual(einvalAttempts, [51143])
      } finally {
        await flow.dispose()
      }
    } finally {
      net.Server.prototype.listen = originalListen
    }
  })

  it('clears a rejected readyPromise so retries and manual reconnects can bind again', async () => {
    const fixture = await startOAuthMcpServer()
    const credentials = createCredentialStore()
    const originalListen = net.Server.prototype.listen
    let failBind = true
    const attempts = []
    net.Server.prototype.listen = function (...args) {
      attempts.push(args[0])
      if (failBind) {
        queueMicrotask(() => this.emit('error', Object.assign(new Error('listen EACCES 127.0.0.1:0'), { code: 'EACCES' })))
        return this
      }
      return originalListen.apply(this, args)
    }
    const harness = createFakeContext({ services: { credentials } })
    try {
      await apply(harness.ctx, {
        servers: {
          remote: {
            transport: 'streamable-http',
            url: fixture.url,
            auth: { type: 'oauth', openBrowser: false },
            reconnect: { initialDelayMs: 25, maxDelayMs: 25, maxAttempts: 5 },
            tools: { default: 'allow' },
          },
        },
      })
      const [initial] = (await harness.callTool('mcp_connector_status')).servers
      assert.equal(initial.state, 'reconnecting')
      assert.equal(attempts.length, 1)

      // Clear transient bind failure; next retry must perform a fresh listen instead of
      // reusing the rejected readyPromise.
      failBind = false
      const pending = await waitFor(async () => {
        const [server] = (await harness.callTool('mcp_connector_status')).servers
        return server.state === 'authorizing' ? server : false
      }, { what: 'OAuth flow to recover after transient ready() failure' })
      assert.ok(attempts.length >= 2)

      await completeAuthorization(pending.authorizationUrl)
      const connected = await waitFor(async () => {
        const [server] = (await harness.callTool('mcp_connector_status')).servers
        return server.state === 'connected' ? server : false
      }, { what: 'connect after readyPromise recovery' })
      assert.equal(connected.toolCount, 2)
    } finally {
      net.Server.prototype.listen = originalListen
      await harness.dispose()
      await fixture.close()
    }
  })

  it('closes a newly bound loopback listener when persistence fails during ready()', async () => {
    const base = createCredentialStore()
    let failWrite = true
    let boundPort
    const credentials = {
      ...base,
      async modifyRecord(key, mutate) {
        if (failWrite) throw new Error('disk full')
        return base.modifyRecord(key, mutate)
      },
    }
    const probe = net.createServer()
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
    boundPort = probe.address().port
    await new Promise(resolve => probe.close(resolve))

    const flow = new OAuthFlow({
      entry: { name: 'remote', auth: { callbackPort: boundPort } },
      credentials,
      scope: 'mcp-connector',
      logger: { warn() {} },
    })
    try {
      await assert.rejects(flow.ready(), /disk full/)
      assert.equal(flow.loopback, undefined)
      assert.equal(flow.provider, undefined)

      // The failed attempt must have closed its listener so the next retry binds the same port cleanly.
      failWrite = false
      const [first, second] = await Promise.all([flow.ready(), flow.ready()])
      assert.equal(first, second)
      assert.equal(flow.loopback.port, boundPort)
    } finally {
      await flow.dispose()
    }
  })
})
