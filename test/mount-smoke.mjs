// Mount-guard smoke test for the Host half.
//
// DSH hot-reloads a plugin by calling apply() on the NEW instance before it
// disposes the OLD one. The mount guard must therefore be instance-level: the
// new apply() unloads the previous instance, registers everything again, and
// owns the guard until it is itself torn down. This test drives apply() with
// fake contexts and no live Cordis graph.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import os from 'node:os'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const { __internals } = await import(pathToFileURL(path.join(here, '..', 'index.js')).href)
const { apply, makeRoutes } = __internals
const MOUNT_FLAG = Symbol.for('dsh.artifact-vault.mounted')

assert.equal(typeof apply, 'function', '__internals.apply must be exposed for tests')

// Route count comes from the real route table, never a hardcoded number.
const expectedRoutes = makeRoutes({}, {}).length
assert.ok(expectedRoutes > 0, 'makeRoutes({}, {}) must produce at least one route')

const tmp = await mkdtemp(path.join(os.tmpdir(), 'artifact-vault-mount-'))
const baseConfig = { dshHome: tmp }

function makeCtx(name) {
  const record = {
    name,
    routeRegistrations: 0,
    routeDisposers: 0,
    routePaths: [],
    toolRegistrations: 0,
    toolDisposers: 0,
    toolName: null,
    events: [],
    listenerDisposers: 0,
    effects: [],
    byLabel: new Map(),
    disposerCalls: 0,
  }
  const tools = {
    register(definition) {
      record.toolRegistrations += 1
      record.toolName = definition?.name ?? null
      return () => {
        record.toolDisposers += 1
      }
    },
  }
  const ctx = {
    logger: {},
    get(key) {
      if (key === 'tools') return tools
      return undefined
    },
    on(event, handler) {
      assert.equal(typeof handler, 'function', `ctx.on(${event}) needs a handler`)
      record.events.push(event)
      return () => {
        record.listenerDisposers += 1
      }
    },
    webServer: {
      register(route) {
        assert.equal(typeof route?.handler, 'function', 'route needs a handler')
        record.routeRegistrations += 1
        record.routePaths.push(route.path)
        return () => {
          record.routeDisposers += 1
        }
      },
    },
    effect(fn, label) {
      record.effects.push(label)
      const dispose = fn()
      assert.equal(typeof dispose, 'function', `effect ${label} must return a disposer`)
      return () => {
        record.disposerCalls += 1
        record.byLabel.set(label, (record.byLabel.get(label) ?? 0) + 1)
        return dispose()
      }
    },
  }
  return { ctx, record }
}

// --- a) first apply mounts routes, tool and the guard ----------------------
const a = makeCtx('A')
apply(a.ctx, { ...baseConfig, autoScan: false })

assert.equal(a.record.routeRegistrations, expectedRoutes, 'ctxA registers every route')
assert.equal(a.record.toolRegistrations, 1, 'ctxA registers the artifact_declare tool')
assert.equal(a.record.toolName, 'artifact_declare')
assert.ok(a.record.effects.includes('artifact-vault: tool'), 'tool runs inside a ctx.effect')
assert.ok(a.record.effects.includes('artifact-vault: routes'), 'routes run inside a ctx.effect')
assert.ok(a.record.effects.includes('artifact-vault: timers'), 'timers disposer runs inside a ctx.effect')
assert.equal(a.record.disposerCalls, 0, 'nothing is disposed right after mounting')
assert.equal(typeof globalThis[MOUNT_FLAG], 'function', 'guard stores the active instance teardown')
const teardownA = globalThis[MOUNT_FLAG]

// --- b) a second apply unloads the first instance and mounts itself --------
const b = makeCtx('B')
apply(b.ctx, { ...baseConfig, autoScan: false })

assert.equal(a.record.byLabel.get('artifact-vault: timers'), 1, 'ctxA timers effect disposer was called')
assert.equal(a.record.byLabel.get('artifact-vault: routes'), 1, 'ctxA routes effect disposer was called')
assert.equal(a.record.byLabel.get('artifact-vault: tool'), 1, 'ctxA tool effect disposer was called')
assert.equal(a.record.toolDisposers, 1, 'tool disposer returned by tools.register ran once')
assert.equal(a.record.routeDisposers, expectedRoutes, 'every ctxA route was unregistered')
assert.equal(b.record.routeRegistrations, expectedRoutes, 'ctxB registers the same number of routes')
assert.equal(b.record.toolRegistrations, 1, 'ctxB registers the same tool')
assert.equal(b.record.disposerCalls, 0, 'ctxB is live, nothing disposed')
assert.equal(typeof globalThis[MOUNT_FLAG], 'function', 'guard still holds a teardown')
const teardownB = globalThis[MOUNT_FLAG]
assert.notEqual(teardownB, teardownA, 'guard now belongs to ctxB')
assert.equal(a.record.routeDisposers, expectedRoutes, 'old teardown did not touch ctxB')
assert.equal(a.record.toolDisposers, 1, 'old tool disposer stayed idempotent')

// A third apply must not throw and must take over again.
const c = makeCtx('C')
apply(c.ctx, { ...baseConfig, autoScan: false })
assert.equal(b.record.byLabel.get('artifact-vault: timers'), 1, 'ctxB timers disposer called by ctxC')
assert.equal(b.record.routeDisposers, expectedRoutes, 'ctxB routes unregistered')
assert.equal(c.record.routeRegistrations, expectedRoutes, 'ctxC registered routes')
assert.equal(c.record.toolRegistrations, 1, 'ctxC registered the tool')
const teardownC = globalThis[MOUNT_FLAG]
assert.equal(typeof teardownC, 'function')
assert.notEqual(teardownC, teardownB, 'guard now belongs to ctxC')

// A stale teardown must never clear a newer instance's guard.
teardownA()
teardownB()
assert.equal(globalThis[MOUNT_FLAG], teardownC, 'stale teardowns leave the current guard alone')

// --- c) teardown is idempotent and clears the guard ------------------------
teardownC()
assert.equal(globalThis[MOUNT_FLAG], null, 'teardown releases the guard')
assert.equal(c.record.byLabel.get('artifact-vault: timers'), 1, 'ctxC timers disposer ran once')
assert.equal(c.record.routeDisposers, expectedRoutes, 'ctxC routes unregistered')
assert.equal(c.record.toolDisposers, 1, 'ctxC tool disposer ran once')
assert.doesNotThrow(() => teardownC(), 'calling teardown a second time must not throw')
assert.equal(c.record.routeDisposers, expectedRoutes, 'second teardown does nothing')
assert.equal(c.record.toolDisposers, 1, 'second teardown does nothing')
assert.equal(globalThis[MOUNT_FLAG], null, 'guard stays null after repeated teardown')

// --- d) autoScan:true creates timers and teardown clears every one of them --
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
const createdTimeouts = []
const createdIntervals = []
const clearedTimeouts = []
const clearedIntervals = []
globalThis.setTimeout = (fn, ms, ...args) => {
  const handle = realSetTimeout(fn, ms, ...args)
  createdTimeouts.push({ handle, ms })
  return handle
}
globalThis.setInterval = (fn, ms, ...args) => {
  const handle = realSetInterval(fn, ms, ...args)
  createdIntervals.push({ handle, ms })
  return handle
}
globalThis.clearTimeout = (handle) => {
  clearedTimeouts.push(handle)
  return realClearTimeout(handle)
}
globalThis.clearInterval = (handle) => {
  clearedIntervals.push(handle)
  return realClearInterval(handle)
}

try {
  const d = makeCtx('D')
  apply(d.ctx, { ...baseConfig, autoScan: true })

  assert.equal(createdTimeouts.length, 1, 'autoScan:true schedules the boot timeout')
  assert.equal(createdIntervals.length, 1, 'autoScan:true schedules the scan interval')
  assert.equal(typeof globalThis[MOUNT_FLAG], 'function')
  const teardownD = globalThis[MOUNT_FLAG]

  assert.doesNotThrow(() => teardownD(), 'teardown with live timers must not throw')
  assert.ok(clearedTimeouts.includes(createdTimeouts[0].handle), 'boot timeout was cleared')
  assert.ok(clearedIntervals.includes(createdIntervals[0].handle), 'scan interval was cleared')
  assert.equal(globalThis[MOUNT_FLAG], null, 'guard released after timer teardown')

  assert.doesNotThrow(() => teardownD(), 'second teardown with timers is a no-op')
  assert.equal(clearedTimeouts.length, 1, 'no duplicate clearTimeout')
  assert.equal(clearedIntervals.length, 1, 'no duplicate clearInterval')
} finally {
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
  globalThis.setInterval = realSetInterval
  globalThis.clearInterval = realClearInterval
}

// autoScan:false must still create no timers at all.
{
  const created = []
  const realSetTimeout = globalThis.setTimeout
  const realSetInterval = globalThis.setInterval
  globalThis.setTimeout = (fn, ms, ...args) => {
    created.push('timeout')
    return realSetTimeout(fn, ms, ...args)
  }
  globalThis.setInterval = (fn, ms, ...args) => {
    created.push('interval')
    return realSetInterval(fn, ms, ...args)
  }
  try {
    const e = makeCtx('E')
    apply(e.ctx, { ...baseConfig, autoScan: false })
    assert.deepEqual(created, [], 'autoScan:false creates no timers')
    globalThis[MOUNT_FLAG]()
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.setInterval = realSetInterval
  }
}

assert.equal(globalThis[MOUNT_FLAG], null, 'no guard left behind')

// Let the fire-and-forget flushSave() finish before removing the temp home.
await new Promise((resolve) => setTimeout(resolve, 100))
await rm(tmp, { recursive: true, force: true })

console.log(
  `mount smoke test passed: routes=${expectedRoutes}, hot-reload a/b/c ok, autoScan timers cleaned (d)`,
)
