import assert from 'node:assert/strict'
import { it } from 'node:test'
import { apply, inject } from '../index.js'
import { API_PATHS } from '../src/api.js'
import { createFakeContext, createWebHarness, invokeRoute } from './helpers/fake-ctx.js'

it('mounts panel routes when webServer arrives and owns them in the injected scope', async () => {
  const services = {}
  const host = createFakeContext({ services })
  const injections = []
  host.ctx.inject = (names, callback) => {
    injections.push({ names, callback })
  }
  await apply(host.ctx, { servers: {} })
  assert.deepEqual(inject, ['tools'])
  assert.ok(host.tools.has('mcp_connector_status'))
  const panel = injections.filter(({ names }) => names.includes('webServer'))
  assert.equal(panel.length, 1)

  const web = createWebHarness()
  Object.assign(services, { webServer: web.webServer, connection: web.connection })
  const entry = { id: 'mcp-connector' }
  services.configEditor = { configuration: () => [{ entry, inherited: { servers: {} }, override: {} }] }
  for (let mount = 0; mount < 2; mount++) {
    const child = createFakeContext({ services })
    child.ctx.fiber = { entry }
    panel[0].callback(child.ctx)
    assert.deepEqual([...web.routes.keys()].sort(), Object.values(API_PATHS).sort())
    const state = await invokeRoute(web.routes.get(API_PATHS.state))
    assert.equal(state.status, 200)
    assert.equal(state.body.editable, true)
    await child.dispose()
    assert.equal(web.routes.size, 0)
    assert.ok(host.tools.has('mcp_connector_status'))
  }
  await host.dispose()
})
