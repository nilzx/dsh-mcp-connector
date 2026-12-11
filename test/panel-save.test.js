import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { it } from 'node:test'

// Keep state updates batched until render, as React does while a DOM event
// bubbles from a field to the panel's commit handler.
async function panelHarness() {
  let hooks = [], cursor = 0, effects = [], plugin, renderSlot
  const writes = []
  let config = { servers: { fixture: { transport: 'http', url: 'http://localhost/mcp' } } }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = initial
      return [hooks[index], next => { hooks[index] = typeof next === 'function' ? next(hooks[index]) : next }]
    },
    useRef(initial) {
      const index = cursor++
      return hooks[index] ??= { current: initial }
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useEffect(fn) { const index = cursor++; if (!(index in hooks)) { hooks[index] = true; effects.push(fn) } },
  }
  runInNewContext(await readFile(new URL('../client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: module => { plugin = module.factory(() => React) } } },
    fetch: async (_url, options) => {
      if (options?.method === 'POST') { config = JSON.parse(options.body).config; writes.push(config) }
      return { ok: true, json: async () => ({ ok: true, editable: true, config, servers: [] }) }
    },
    setInterval: () => 0, clearInterval() {}, setTimeout, URL,
  })
  const locale = { bind: () => key => key, register() {} }
  plugin.apply({ locale, effect: fn => fn(), slots: {
    inject: (_name, fn) => fn(), register: (_spec, render) => { renderSlot = render },
  } })
  const wrapper = renderSlot({})
  const panel = wrapper.type(wrapper.props)
  hooks = []; cursor = 0; effects = []
  const render = () => { cursor = 0; return panel.type(panel.props) }
  render()
  for (const effect of effects) effect()
  await new Promise(resolve => setImmediate(resolve))
  return { render, writes }
}

function find(node, predicate) {
  if (node === null || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const found = find(child, predicate)
    if (found) return found
  }
}

for (const kind of ['global checkbox', 'server select', 'remove button']) {
  it(`persists the first ${kind} interaction before React rerenders`, async () => {
    const { render, writes } = await panelHarness()
    const tree = render()
    if (kind === 'global checkbox') {
      find(tree, node => node.type?.name === 'Check').props.onChange(true)
      tree.props.onChange({ target: { tagName: 'INPUT', type: 'checkbox' } })
    } else {
      const card = find(tree, node => node.type?.name === 'ServerCard')
      if (kind === 'server select') {
        card.props.update({ delegation: 'deny' })
        tree.props.onChange({ target: { tagName: 'SELECT' } })
      } else {
        card.props.remove()
        tree.props.onClick({ target: { closest: () => true } })
      }
    }
    assert.equal(writes.length, 1)
    if (kind === 'global checkbox') assert.equal(writes[0].failOnStartupError, true)
    if (kind === 'server select') assert.equal(writes[0].servers.fixture.delegation, 'deny')
    if (kind === 'remove button') assert.deepEqual(Object.keys(writes[0].servers), [])
    await new Promise(resolve => setImmediate(resolve))
  })
}
