// Behavioural test for the Client half (Node 22, no dependencies).
//
// Unlike client-smoke.mjs (which only regex-matches client.js source), this
// test loads the real bundle with a React stand-in, captures the dictionaries
// through the locale service registration, and actually invokes the registered
// PanelPage component to inspect the element tree it returns.
//
// Scope note: component-level behaviour tests for StorageView / CDriveView were
// deliberately dropped. Those components close over the module-private
// request()/fetch and window.confirm helpers, so they cannot be driven without
// a DOM + fetch harness. Tests 1 (i18n parity + placeholders) and 2 (PanelPage
// tab buttons) cover the parts that can be exercised headlessly.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = await readFile(path.join(here, '..', 'client.js'), 'utf8')

// --- fake document so the CSS injector can run -----------------------------
const fakeDocument = {
  head: { appendChild: () => {} },
  createElement: (tag) => ({ tag, textContent: '', dataset: {}, setAttribute() {}, removed: false, remove() {} }),
  querySelector: () => null,
}

// --- React stand-in with a controllable useState ---------------------------
// Every setter created is tracked, and every setter call is recorded so a
// test can drive a re-render by hand.
const setters = []
const setterCalls = []
const React = {
  createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
  useState: (initial) => {
    const state = typeof initial === 'function' ? initial() : initial
    const setter = (next) => {
      const value = typeof next === 'function' ? next(state) : next
      setterCalls.push(value)
    }
    setters.push(setter)
    return [state, setter]
  },
  useEffect: () => {},
  useMemo: (factory) => factory(),
  useCallback: (fn) => fn,
  useRef: (initial) => ({ current: initial }),
  Fragment: Symbol('Fragment'),
}

// --- capture the module the loader asks us to build ------------------------
let definition = null
const fakeWindow = { __ModuleLoader__: { load: (input) => { definition = input } } }
const run = new Function('window', 'document', `${source}\n`)
run(fakeWindow, fakeDocument)
assert.ok(definition, 'client.js never called window.__ModuleLoader__.load')

const moduleExports = definition.factory((specifier) => {
  assert.equal(specifier, 'react', `the client half must only require react (asked for ${specifier})`)
  return React
})

// --- drive apply() with a recording ctx ------------------------------------
const registrations = []
const capturedDict = {}
const ctx = {
  get: (key) => {
    if (key === 'locale') {
      return {
        register: (ns, lang, dict) => {
          assert.equal(ns, 'artifact-vault', 'dictionaries register under the plugin namespace')
          capturedDict[lang] = dict
          return () => {}
        },
        subscribe: () => () => {},
        getSnapshot: () => ({ active: 'zh' }),
      }
    }
    throw new Error(`unexpected ctx.get(${key})`)
  },
  effect: (fn) => fn(),
  slots: {
    inject: (slotName, callback) => {
      const entry = { slotName, options: undefined, component: undefined }
      registrations.push(entry)
      entry.disposer = callback()
      return () => {}
    },
    register: (options, component) => {
      const entry = registrations[registrations.length - 1]
      entry.options = options
      entry.component = component
      return () => {}
    },
  },
}
moduleExports.apply(ctx)

const byName = new Map(registrations.map((entry) => [entry.options?.name, entry]))
const section = byName.get('settings.section')
assert.ok(section, 'a settings.section registration is required')
assert.equal(typeof section.component, 'function', 'settings.section must register a component function')
const icon = byName.get('settings.section.icon')
assert.ok(icon, 'a settings.section.icon registration is required')
assert.equal(typeof icon.component, 'function', 'settings.section.icon must register a component function')

// --- 1. i18n parity + placeholder consistency ------------------------------
const zhDict = capturedDict.zh
const enDict = capturedDict.en
assert.ok(zhDict && enDict, 'apply() must register both zh and en dictionaries through the locale service')
const zhKeys = Object.keys(zhDict).sort()
const enKeys = Object.keys(enDict).sort()
assert.deepEqual(zhKeys, enKeys, 'zh and en dictionaries must carry the exact same key set')
assert.ok(zhKeys.length > 100, `dictionary should keep its full key set, saw ${zhKeys.length}`)

const placeholders = (value) => [...String(value).matchAll(/\{[a-z]+\}/g)].map((match) => match[0]).sort()
let placeholderKeys = 0
for (const key of zhKeys) {
  const zhPh = placeholders(zhDict[key])
  const enPh = placeholders(enDict[key])
  assert.deepEqual(enPh, zhPh, `i18n key ${key} must use the same {placeholder} set in zh and en`)
  if (zhPh.length > 0) placeholderKeys += 1
}
assert.ok(placeholderKeys > 0, 'at least one dictionary entry must carry a {placeholder} so the parity check is meaningful')

// --- 2. PanelPage renders the four tab buttons -----------------------------
const tree = section.component()
assert.ok(tree && typeof tree === 'object', 'PanelPage must return an element tree')
assert.ok(setters.length > 0, 'PanelPage must call the controlled useState hook')
assert.equal(setterCalls.length, 0, 'a single render must not invoke state setters')

const elements = []
const walk = (node) => {
  if (node === null || node === undefined || node === false) return
  if (Array.isArray(node)) {
    for (const item of node) walk(item)
    return
  }
  if (typeof node !== 'object') return
  elements.push(node)
  if (node.props && node.props.children !== undefined) walk(node.props.children)
}
walk(tree)

const tabs = elements.filter((node) => node.type === 'button'
  && typeof node.props?.className === 'string'
  && /(^|\s)av-tab(\s|$)/.test(node.props.className))
assert.equal(tabs.length, 4, `PanelPage must render exactly 4 av-tab buttons, saw ${tabs.length}`)
const tabKeys = tabs.map((node) => node.props.key).sort()
assert.deepEqual(tabKeys, ['duplicates', 'sessions', 'storage', 'untracked'], 'the tab buttons must be sessions/untracked/storage/duplicates')
for (const tab of tabs) {
  const label = tab.props.children[0]
  assert.equal(label, zhDict[`tab.${tab.props.key}`], `tab ${tab.props.key} must render its zh i18n label`)
}

console.log(`client-behavior: PASS (i18n parity ${zhKeys.length} keys, ${placeholderKeys} placeholder keys consistent, ${tabs.length} av-tab buttons: ${tabKeys.join(', ')})`)
