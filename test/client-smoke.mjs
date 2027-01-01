// Headless smoke test for the Client half.
//
// It does not render React; it checks the parts a broken bundle fails first:
// the loader handshake, the factory contract, the declared inject list, the
// locale registration, and every slot registration (name / id / order).
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = await readFile(path.join(here, '..', 'client.js'), 'utf8')

// --- a fake document so the CSS injector can run --------------------------
const styles = []
const fakeDocument = {
  head: { appendChild: (node) => { styles.push(node); return node } },
  createElement: (tag) => ({ tag, textContent: '', dataset: {}, setAttribute() {}, removed: false, remove() {} }),
  querySelector: () => null,
}

// --- a tiny React stand-in ------------------------------------------------
const passthroughHook = (value) => value
const React = {
  createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useMemo: (factory) => factory(),
  useCallback: (fn) => passthroughHook(fn),
  useRef: (initial) => ({ current: initial }),
  Fragment: Symbol('Fragment'),
}

// --- capture the module the loader asks us to build ----------------------
let definition = null
const fakeWindow = { __ModuleLoader__: { load: (input) => { definition = input } } }

const run = new Function('window', 'document', `${source}\n`)
run(fakeWindow, fakeDocument)

assert.ok(definition, 'client.js never called window.__ModuleLoader__.load')
// Read the manifest instead of hardcoding: the loader id MUST track the
// package name, so a rename shows up here as a failure rather than in the UI.
const manifest = JSON.parse(await readFile(path.join(here, '..', 'package.json'), 'utf8'))
assert.equal(definition.id, manifest.name, 'loader id must equal the package name in package.json')

const moduleExports = definition.factory((specifier) => {
  assert.equal(specifier, 'react', `the client half must only require react (asked for ${specifier})`)
  return React
})

assert.equal(typeof moduleExports.apply, 'function', 'factory must export apply(ctx)')
assert.deepEqual(moduleExports.inject, ['slots', 'locale'], 'inject must request exactly slots and locale')

// --- drive apply() with a recording ctx ----------------------------------
const registrations = []
const locales = []
const effects = []
const ctx = {
  get: (key) => {
    if (key === 'locale') return { register: (...args) => { locales.push(args); return () => {} } }
    throw new Error(`unexpected ctx.get(${key})`)
  },
  effect: (fn, label) => { effects.push(label); const cleanup = fn(); return cleanup },
  slots: {
    inject: (slotName, callback) => {
      assert.equal(typeof callback, 'function', 'slots.inject needs a callback')
      const entry = { slotName, options: undefined, component: undefined }
      registrations.push(entry)
      entry.disposer = callback()
      return () => {}
    },
    register: (options, component) => {
      const entry = registrations[registrations.length - 1]
      assert.ok(entry, 'slots.register ran before slots.inject')
      entry.options = options
      entry.component = component
      return () => {}
    },
  },
}

moduleExports.apply(ctx)

const byName = new Map(registrations.map((entry) => [entry.options?.name, entry]))

assert.equal(byName.size, 2, `expected exactly 2 slot registrations, saw ${[...byName.keys()].join(', ')}`)
for (const forbidden of ['sidebar.panellist', 'main', 'settings.general.item', 'settings.action']) {
  assert.ok(!byName.has(forbidden), `the UI now belongs to settings.section, so ${forbidden} must not be registered`)
}

const section = byName.get('settings.section')
assert.ok(section, 'a settings.section registration is required (the UI lives inside Settings)')
assert.equal(section.options.id, 'artifact-vault')
assert.equal(section.options.order, 47)
assert.equal(typeof section.component, 'function', 'settings.section needs a component')
assert.equal(typeof section.options.label, 'function', 'label must be a thunk so locale changes re-project')
assert.equal(section.options.label(), '产物管家', 'the zh label comes from the local dictionary when no locale service answers')

const icon = byName.get('settings.section.icon')
assert.ok(icon, 'the nav icon is addressed by the section id and needs its own registration')
assert.equal(icon.options.id, 'artifact-vault', 'icon id must match the settings.section id')
assert.equal(typeof icon.component, 'function')

assert.equal(locales.length, 2, 'both dictionaries register')
assert.deepEqual(locales.map(([ns, locale]) => [ns, locale]), [['artifact-vault', 'zh'], ['artifact-vault', 'en']])
assert.ok(effects.includes('artifact-vault: locale'), 'locale registration runs inside ctx.effect')

assert.equal(styles.length, 1, 'the stylesheet is injected exactly once')
assert.match(styles[0].textContent, /\.av-root\{/, 'the stylesheet carries the page styles')
assert.match(styles[0].textContent, /--dsw-alias-/, 'styles must consume theme tokens instead of hard-coded colors')

// --- session detail is a flat artifact list with batch delete ------------
assert.ok(!/detail\.groups[^\n]*grouped/i.test(source), 'session detail heading must not say "grouped by version"')
assert.ok(!/function GroupCard\b/.test(source), 'the version-grouping GroupCard must be gone from the session detail')
assert.ok(/files\.slice\(0,\s*1000\)\.map\(\(file\) => h\(VersionRow/.test(source), 'session detail must render a flat VersionRow list')
assert.ok(/onToggle\s*\?\s*h\('input'[\s\S]{0,120}type:\s*'checkbox'/.test(source), 'VersionRow must offer a selection checkbox')
assert.ok(/request\('trash-many'[\s\S]{0,160}sessionId/.test(source), 'batch delete must reuse /trash-many with the session id')

// --- sessions page can delete a whole session ---------------------------
assert.ok(/request\('session-delete'/.test(source), 'both session views must call the session-delete route')
assert.ok(/onDelete: deleteSession/.test(source), 'the session list must hand onDelete to each row')
assert.ok(/action\.deleteSession/.test(source) && /confirm\.deleteSession/.test(source), 'delete-session i18n keys are used')
assert.ok(/error\.sessionLive/.test(source), 'live sessions must surface the refuse-to-delete hint')

// --- storage / c-drive fixes ---------------------------------------------
assert.ok(/cdrive\.nothing/.test(source), 'empty C-drive plan list must use cdrive.nothing, not cdrive.notC')
assert.ok(/action\.refreshed/.test(source), 'refreshSizes must toast action.refreshed')
assert.ok(!/setTrash\(\[\]\)/.test(source), 'purgeAll must not set trash state to an array')
assert.ok(!/row\.bytes \/ row\.artifacts/.test(source), 'session sort by bytes must not use the per-artifact average')
assert.ok(/tt\('cdrive\.selected'/.test(source), 'c-drive selected counts must use the cdrive.selected key')

// --- pin + cleanup dry-run preview ---------------------------------------
assert.ok(/request\('pin'/.test(source), 'VersionRow must call the /pin route')
assert.ok(/cleanup-preview/.test(source), 'cleanup flows must preview with /cleanup-preview first')
assert.ok(/badge\.pinned/.test(source), 'pinned status must use badge.pinned')
assert.ok(/confirm\.pinnedNote/.test(source) && /confirm\.cleanPreview/.test(source), 'pin + preview i18n keys must be used')

// --- i18n dictionary parity ------------------------------------------------
// Every key must exist in both dictionaries, and the unused ones stay pruned.
const dictLines = source.split(/\r?\n/)
const zhStart = dictLines.findIndex((line) => /^\s*zh: \{/.test(line))
const enStart = dictLines.findIndex((line) => /^\s*en: \{/.test(line))
assert.ok(zhStart > 0 && enStart > zhStart, 'DICT must carry both zh and en blocks')
const keysOf = (start) => {
  const keys = new Set()
  for (let i = start + 1; i < dictLines.length; i++) {
    if (/^\s*\},?\s*$/.test(dictLines[i])) break
    const match = dictLines[i].match(/^\s*'([^']+)':\s/)
    if (match) keys.add(match[1])
  }
  return keys
}
const zhKeys = keysOf(zhStart)
const enKeys = keysOf(enStart)
assert.deepEqual([...zhKeys].sort(), [...enKeys].sort(), 'zh and en dictionaries must carry the exact same key set')
assert.ok(zhKeys.size > 100, `dictionary should keep its full key set, saw ${zhKeys.size}`)
for (const key of ['action.pin', 'action.unpin', 'action.pinned', 'action.unpinned', 'badge.pinned', 'confirm.pinnedNote', 'confirm.cleanPreview', 'action.nothingToClean']) {
  assert.ok(zhKeys.has(key) && enKeys.has(key), `i18n key ${key} must exist in both dictionaries`)
}
for (const removed of ['entry.tip', 'peek.label', 'action.select', 'meta.versions', 'group.versions']) {
  const pattern = new RegExp(`['"]${removed.replace('.', '\\.')}['"]`)
  assert.ok(!pattern.test(source), `unused i18n key ${removed} must stay removed`)
  assert.ok(!zhKeys.has(removed) && !enKeys.has(removed), `${removed} must not be in either dictionary`)
}
assert.ok(zhKeys.has('entry.label'), 'entry.label stays: the settings section label still reads it')

// --- F3 reveal + F6 claim ---------------------------------------------------
assert.ok(/request\('reveal'/.test(source), 'VersionRow and SessionDetail must call the /reveal route')
assert.ok(/request\('claim'/.test(source), 'UntrackedView must call the /claim route')
assert.ok(/action\.showInFolder/.test(source) && /action\.openFolder/.test(source), 'the reveal buttons must use their i18n keys')
assert.ok(/action\.claim\b/.test(source) && /action\.claimed/.test(source), 'the claim button and toast must use their i18n keys')
assert.ok(/sessions:\s*overview\?\./.test(source), 'PanelPage must pass overview sessions into UntrackedView')

// --- F1 session-page bulk actions ------------------------------------------
assert.ok(/request\('session-delete-many'/.test(source), 'the session list must batch-delete through /session-delete-many')
assert.ok(/request\('cleanup-many'/.test(source), 'selected tool scripts must go through /cleanup-many')
assert.ok(/onToggle: toggle/.test(source), 'SessionRow must receive the selection toggle')
assert.ok(/action\.deleteSelected/.test(source) && /confirm\.deleteSelected/.test(source), 'bulk delete i18n keys are used')
assert.ok(/action\.cleanToolsSelected/.test(source) && /confirm\.cleanToolsSelected/.test(source), 'bulk clean i18n keys are used')
assert.ok(/action\.sessionDeletedMany/.test(source), 'the batch toast must use action.sessionDeletedMany')

// --- F4 session-page area filter -------------------------------------------
assert.ok(/area\.all/.test(source), 'the area filter must offer the All compartment')
assert.ok(/areaFilter/.test(source), 'PanelPage must keep area-filter state')
assert.ok(/row\.areas\?\.\[areaFilter\]\?\.bytes/.test(source), 'an active area filter must sort/display by that compartment size')

// --- F2 recycle-bin expiry hint --------------------------------------------
assert.ok(/purge-stale/.test(source), 'the storage view must call the /purge-stale route')
assert.ok(/trash\.stale/.test(source), 'expired items must render the trash.stale pill')
assert.ok(/action\.purgeStale/.test(source), 'the purge-expired button must use action.purgeStale')

// --- UI interaction fixes ---------------------------------------------------
assert.ok(/event\.target !== event\.currentTarget/.test(source), 'SessionRow keydown must ignore bubbled key events from row children')
assert.ok(/batchBusy/.test(source), 'PanelPage bulk actions must guard against double clicks with batchBusy')
assert.ok(/previewCleanup\(\{ sessionIds: ids, area: 'tools' \}/.test(source), 'bulk tool-script cleanup must preview via previewCleanup')
assert.ok(/confirm\.skippedLive/.test(source), 'bulk delete confirmation must mention running sessions that will be skipped')

// --- session existence status (deleted in DSH) -----------------------------
assert.ok(/row\.dsh === 'deleted'/.test(source), 'SessionRow must recognise rows whose DSH session is deleted')
assert.ok(/badge\.deleted/.test(source), 'deleted-session rows must use the badge.deleted pill text')
assert.ok(/detail\.deletedHint/.test(source), 'SessionDetail must render the detail.deletedHint banner')
assert.ok(/stat\.deleted/.test(source), 'the stats bar must show the stat.deleted card')
assert.ok(/totals\.deletedSessions/.test(source) && /totals\.deletedBytes/.test(source), 'the stats and reconcile guard must read the deleted-session totals')
assert.ok(/function DshFilter\b/.test(source), 'the sessions toolbar must offer the DshFilter segment')
assert.ok(/dsh\.all/.test(source) && /dsh\.existing/.test(source) && /dsh\.deleted/.test(source), 'DshFilter must use its three i18n keys')
assert.ok(/session-reconcile-many/.test(source), 'recycling deleted-session folders must go through /session-reconcile-many')
assert.ok(/action\.reconcileDeleted/.test(source) && /confirm\.reconcileDeleted/.test(source), 'batch reconcile must use its button and confirm keys')
assert.ok(/action\.reconcileDone/.test(source) && /action\.reconcileFolder/.test(source), 'reconcile toast and per-row folder label keys must be used')
for (const key of ['badge.deleted', 'detail.deletedHint', 'stat.deleted', 'dsh.all', 'dsh.existing', 'dsh.deleted', 'action.reconcileDeleted', 'confirm.reconcileDeleted', 'action.reconcileDone', 'action.reconcileFolder']) {
  assert.ok(zhKeys.has(key) && enKeys.has(key), `i18n key ${key} must exist in both dictionaries`)
}

// --- footer index-location list removed ------------------------------------
assert.ok(!/footer\.dataDir/.test(source), 'the footer index-location hint (footer.dataDir) must stay removed')

// --- C-drive analysis is manual-only ---------------------------------------
assert.ok(/cdrive\.start/.test(source), 'the idle C-drive entry card must use the cdrive.start button label')
assert.ok(/cdrive\.scanning/.test(source), 'the C-drive re-analyze button must show cdrive.scanning while loading')
assert.ok(!/useEffect\(\(\) => \{\s*void load\(\)\s*\}, \[load\]\)\s*\n\s*const totalHome/.test(source), 'CDriveView must not auto-load on mount')
const cdriveStart = source.indexOf('function CDriveView')
const storageStart = source.indexOf('function StorageView')
assert.ok(cdriveStart > 0 && storageStart > cdriveStart, 'CDriveView and StorageView must both exist')
const cdriveSource = source.slice(cdriveStart, storageStart)
assert.ok(!/useEffect\(\(\) => \{[\s\S]{0,200}void load\(\)/.test(cdriveSource), 'the CDriveView fragment must not contain a mount-time void load() effect')
for (const key of ['cdrive.start', 'cdrive.scanning']) {
  assert.ok(zhKeys.has(key) && enKeys.has(key), `i18n key ${key} must exist in both dictionaries`)
}
assert.ok(!zhKeys.has('footer.dataDir') && !enKeys.has('footer.dataDir'), 'footer.dataDir must not be in either dictionary')

console.log('client smoke test passed: loader handshake, inject, settings seat, locale, styles, flat artifact list + batch delete, deleted-session status')
