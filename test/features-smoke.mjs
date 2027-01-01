// Focused tests for the new features: whole-folder trash, recycle-bin
// listing with sorting, and C-drive usage/cleanup (with a fake ~/.dsh).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, rm, stat, readdir } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import os from 'node:os'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const { __internals } = await import(pathToFileURL(path.join(here, '..', 'index.js')).href)
const { createVault } = __internals

const root = await mkdtemp(path.join(os.tmpdir(), 'artifact-vault-features-'))
const home = path.join(root, 'home')
const work = path.join(root, 'work')
await mkdir(home, { recursive: true })
await mkdir(work, { recursive: true })

const T0 = 1_700_000_000_000
const header = { version: 1, id: 'session-feat', createdAt: T0, cwd: work, isSeeded: false }
const records = [{ header, live: false, persisted: true }]
const revisions = [{ header, revision: 12, eventCount: 2, sizeBytes: 1024 }]
const ctx = {
  logger: { warn() {} },
  get(key) {
    if (key === 'sessionQuery') return {
      listSessions: async () => records,
      readSession: async (id) => (id === header.id ? { session: header, inheritedEventCount: 0, events: [{ type: 'turn/start', data: { turn: 1 }, time: T0 }] } : undefined),
      readTitle: async () => undefined,
    }
    if (key === 'sessionPersistence') return { list: async () => revisions, stat: async () => undefined }
    if (key === 'sessions') return { list: () => [], get: () => undefined }
    if (key === 'tools') return null
    return undefined
  },
}

const vault = createVault(ctx, { dshHome: home, roots: [work], autoScan: false })
await vault.load()
await vault.scanNow({ force: true, max: 5 })

// --- whole-folder trash ---------------------------------------------------
const folder = path.join(work, 'out', 'nested')
await mkdir(folder, { recursive: true })
await writeFile(path.join(folder, 'a.txt'), 'aaa')
await writeFile(path.join(folder, 'b.txt'), 'bbbb')
await vault.declare({ sessionId: header.id, path: path.join(folder, 'a.txt') })
await vault.declare({ sessionId: header.id, path: path.join(folder, 'b.txt') })

const trashed = await vault.trash({ path: folder, sessionId: header.id, kind: 'folder' })
assert.equal(trashed.ok, true)
assert.equal(trashed.kind, 'folder', 'the trash records the entry as a folder')
assert.equal(existsSync(folder), false, 'the folder leaves its original path')

const listed = await vault.listTrash({ sort: 'size', order: 'desc' })
assert.equal(listed.items.some((item) => item.kind === 'folder'), true, 'recycle-bin listing shows the folder')
assert.equal(listed.totals.folders >= 1, true)
const folderEntry = listed.items.find((item) => item.kind === 'folder')
assert.equal(folderEntry.present, true, 'the staged folder exists')
assert.equal(folderEntry.size, 7, 'size is the sum of the folder bytes')
const ascending = await vault.listTrash({ sort: 'size', order: 'asc' })
assert.ok(ascending.items[0].size <= ascending.items[ascending.items.length - 1].size, 'ascending sort is applied')

// restore the whole folder
const restored = await vault.restore({ id: folderEntry.id })
assert.equal(restored.ok, true)
assert.equal(existsSync(path.join(folder, 'a.txt')), true, 'restore brings the whole folder back')
assert.equal((await vault.listTrash({})).items.some((item) => item.id === folderEntry.id), false, 'and clears the manifest entry')

// --- untracked buckets expose a deletable dir + batch delete --------------
const strayDir = path.join(work, 'bulk-folder')
await mkdir(strayDir, { recursive: true })
for (let i = 0; i < 5; i += 1) await writeFile(path.join(strayDir, `f${i}.bin`), `data-${i}`)
const untracked = await vault.untracked()
const bucket = untracked.groups.find((group) => group.label === 'bulk-folder')
assert.ok(bucket, 'the untracked view groups by folder')
assert.equal(bucket.dir, strayDir, 'each bucket carries its real directory for whole-folder delete')
assert.equal(bucket.deletable, true, 'a nested bucket is deletable as a folder')
assert.equal(bucket.count, 5)

// Batch delete only two of them, leaving the rest.
const two = bucket.files.slice(0, 2).map((file) => file.path)
const batch = await vault.trashMany({ paths: two })
assert.equal(batch.moved, 2, 'trash-many recycles the selected files')
assert.equal(batch.failed, 0)
assert.equal(existsSync(two[0]), false)
assert.equal(existsSync(path.join(strayDir, 'f4.bin')), true, 'unselected files stay put')

// The rest go as one folder.
const folderResult = await vault.trash({ path: strayDir, kind: 'folder' })
assert.equal(folderResult.kind, 'folder')
assert.equal(existsSync(strayDir), false, 'whole-folder delete removes the directory itself')
assert.equal((await vault.listTrash({})).items.some((item) => item.display.includes('bulk-folder')), true)

// A bad id in the batch is reported, not thrown.
const mixed = await vault.trashMany({ paths: [path.join(work, 'does-not-exist.bin')] })
assert.equal(mixed.failed, 1, 'a missing path fails individually instead of aborting the batch')

// --- C-drive usage + safe cleanup ----------------------------------------
// Fake a ~/.dsh layout: a stale session log, a live session log, and a cache.
const homeSessions = path.join(home, 'sessions', '--project--')
const staleId = 'session-gone-123'
const stale = path.join(homeSessions, staleId)
await mkdir(stale, { recursive: true })
await writeFile(path.join(stale, 'session.v4.jsonl.zstd'), 'stale-log')
const liveSid = 'session-live'
const liveDir = path.join(homeSessions, liveSid)
await mkdir(liveDir, { recursive: true })
await writeFile(path.join(liveDir, 'session.v4.jsonl.zstd'), 'live-log')
records.push({ header: { ...header, id: liveSid }, live: true, persisted: true })
const cacheDir = path.join(home, 'plugins', 'rea-bundle', 'cache')
await mkdir(cacheDir, { recursive: true })
await writeFile(path.join(cacheDir, 'big.zip'), 'cached-zip')

const usage = await vault.cDriveUsage()
assert.equal(usage.homeOnC, home[0].toUpperCase() === 'C', 'homeOnC reflects the real drive of the fake home')
assert.equal(usage.categories.some((cat) => cat.id === 'sessions'), true, 'usage shows the sessions category')
const planIds = usage.plans.map((plan) => plan.id)
assert.equal(planIds.some((id) => id === 'rea-cache'), true, 'the rea cache is a cleanup plan')
assert.equal(planIds.some((id) => id === `session:${staleId}`), true, 'the stale session log is a cleanup plan')
assert.equal(planIds.some((id) => id === `session:${liveSid}`), false, 'a live session log is NEVER a cleanup plan')

const cleaned = await vault.cDriveClean({ ids: ['rea-cache'] })
assert.equal(cleaned.ok, true)
assert.equal(existsSync(path.join(cacheDir, 'big.zip')), false, 'the selected cache is removed')
assert.equal(existsSync(path.join(liveDir, 'session.v4.jsonl.zstd')), true, 'the live session log is untouched')
assert.equal(existsSync(work), true, 'the workspace root is untouched')

await assert.rejects(() => vault.cDriveClean({ ids: [`session:${liveSid}`] }), 'cleaning a non-plan id is refused')

// --- C-drive clean guards: id validation, path boundary, session revival ---
assert.equal(cleaned.freed, 'cached-zip'.length, 'freed reports the actual removed bytes')
assert.deepEqual(cleaned.skipped, [], 'a clean with no revived session skips nothing')

// a) non-string and empty ids are rejected before any plan lookup
await assert.rejects(() => vault.cDriveClean({ ids: [123] }), /非法 id/, 'a non-string id is refused')
await assert.rejects(() => vault.cDriveClean({ ids: [''] }), /非法 id/, 'an empty id is refused')

// b) a plan whose path escapes dshHome is refused and nothing is touched
const homeGuard = path.join(root, 'home-guard')
await mkdir(homeGuard, { recursive: true })
const vaultGuard = createVault(ctx, { dshHome: homeGuard, roots: [], autoScan: false })
await vaultGuard.load()
const outsideDir = path.join(root, 'outside-victim')
await mkdir(outsideDir, { recursive: true })
await writeFile(path.join(outsideDir, 'keep.txt'), 'keep')
vaultGuard.cDriveUsage = async () => ({
  plans: [{ id: 'evil-plan', kind: 'cache', path: outsideDir, size: 4, files: 1 }],
})
await assert.rejects(() => vaultGuard.cDriveClean({ ids: ['evil-plan'] }), /路径越界/, 'a plan outside dshHome is refused')
assert.equal(existsSync(path.join(outsideDir, 'keep.txt')), true, 'the outside path is untouched')

// c) a session that becomes known after the preview is skipped, not deleted
const preview = await vault.cDriveUsage()
assert.equal(preview.plans.some((plan) => plan.id === `session:${staleId}`), true, 'the stale session log is planned before it revives')
records.push({ header: { ...header, id: staleId }, live: true, persisted: true })
const revivedClean = await vault.cDriveClean({ ids: [`session:${staleId}`] })
assert.equal(revivedClean.ok, true)
assert.equal(revivedClean.skipped.includes(`session:${staleId}`), true, 'a session known again is skipped')
assert.equal(revivedClean.freed, 0, 'a skipped plan frees nothing')
assert.equal(revivedClean.done.length, 0, 'a skipped plan is not reported as done')
assert.equal(existsSync(path.join(stale, 'session.v4.jsonl.zstd')), true, 'the revived session log stays on disk')

// --- delete session: folder to the recycle bin, record ignored -----------
const delRoot = path.join(root, 'work2')
await mkdir(delRoot, { recursive: true })
const goneId = 'session-gone'
const live2Id = 'session-live2'
const delHeader = { version: 1, id: goneId, createdAt: T0, cwd: delRoot, isSeeded: false }
const delHeader2 = { version: 1, id: live2Id, createdAt: T0, cwd: delRoot, isSeeded: false }
const records2 = [
  { header: delHeader, live: false, persisted: true },
  { header: delHeader2, live: false, persisted: true },
]
const liveSet = new Set()
const ctx2 = {
  logger: { warn() {} },
  get(key) {
    if (key === 'sessionQuery') return {
      listSessions: async () => records2,
      readSession: async (id) => (id === goneId
        ? { session: delHeader, inheritedEventCount: 0, events: [{ type: 'turn/start', data: { turn: 1 }, time: T0 }] }
        : id === live2Id
          ? { session: delHeader2, inheritedEventCount: 0, events: [{ type: 'turn/start', data: { turn: 1 }, time: T0 }] }
          : undefined),
      readTitle: async () => undefined,
    }
    if (key === 'sessionPersistence') return { list: async () => [], stat: async () => undefined }
    if (key === 'sessions') return { list: () => [...liveSet], get: (id) => (liveSet.has(id) ? { id } : undefined) }
    if (key === 'tools') return null
    return undefined
  },
}
const vault2 = createVault(ctx2, { dshHome: home, roots: [delRoot], autoScan: false })
await vault2.load()
await vault2.scanNow({ force: true, max: 5 })

const detail2 = await vault2.sessionDetail(goneId)
const sessFolder = detail2?.session?.folder
assert.ok(sessFolder, 'the adopted session has a workspace folder')
assert.equal(existsSync(sessFolder), true, 'the workspace folder exists before the delete')

// a file inside the session folder stages OUTSIDE it (never inside the tree
// a later whole-session delete would carry away)
const latePath = path.join(sessFolder, 'artifacts', 'late.txt')
await writeFile(latePath, 'late')
await vault2.declare({ sessionId: goneId, path: latePath })
const fileTrash = await vault2.trash({ path: latePath, sessionId: goneId })
const fileEntry = (await vault2.listTrash({})).items.find((item) => item.id === fileTrash.id)
assert.ok(fileEntry?.staged, 'the file trash records its staged path')
assert.equal(fileEntry.staged.toLowerCase().startsWith(sessFolder.toLowerCase()), false, 'file staging stays outside the session folder')

const delRes = await vault2.deleteSession({ id: goneId })
assert.equal(delRes.ok, true)
assert.equal(delRes.trashed, true, 'the workspace folder is staged to the recycle bin')
assert.equal(existsSync(sessFolder), false, 'the workspace folder leaves its path')
const delTrash = await vault2.listTrash({})
const delEntry = delTrash.items.find((item) => item.id === delRes.trashId)
assert.ok(delEntry, 'the recycle bin holds the deleted session folder')
assert.equal(delEntry.kind, 'folder')
assert.equal(delEntry.reason, 'session-removed')

const afterDel = await vault2.overview()
assert.equal(afterDel.sessions.some((s) => s.id === goneId), false, 'the panel no longer lists the deleted session')

// the scanner must not resurrect a deleted session that still exists in DSH
await vault2.scanNow({ force: true, max: 5 })
assert.equal(existsSync(sessFolder), false, 'rescan does not recreate the deleted folder')
const afterRescan = await vault2.overview()
assert.equal(afterRescan.sessions.some((s) => s.id === goneId), false, 'the deleted session stays ignored')

// restoring brings the workspace folder back
await vault2.restore({ id: delRes.trashId })
assert.equal(existsSync(sessFolder), true, 'restore brings the session workspace back')

// deleting twice is idempotent: nothing left to stage
const delAgain = await vault2.deleteSession({ id: goneId })
assert.equal(delAgain.ok, true)
assert.equal(delAgain.trashed, false, 'a second delete has nothing to stage')

// a live session refuses deletion
liveSet.add(live2Id)
await assert.rejects(
  () => vault2.deleteSession({ id: live2Id }),
  /仍在 DSH 中运行/,
  'a live session refuses deletion',
)

// an ignored session that goes live again is un-ignored and re-indexed
liveSet.add(goneId)
await vault2.scanNow({ force: true, max: 5 })
const revived = await vault2.overview()
assert.equal(revived.sessions.some((s) => s.id === goneId), true, 'an ignored session is re-indexed once it is live again')
// --- regression: deleting a session whose folder is its own scan root ----
const selfRoot = path.join(root, 'work3')
await mkdir(selfRoot, { recursive: true })
const selfId = 'session-selfroot'
const selfHeader = { version: 1, id: selfId, createdAt: T0, cwd: selfRoot, isSeeded: false }
const selfLive = { id: selfId, header: selfHeader }
let selfLiveVisible = true
const records3 = [{ header: selfHeader, live: true, persisted: true }]
const ctx3 = {
  logger: { warn() {} },
  get(key) {
    if (key === 'sessionQuery') return {
      listSessions: async () => records3,
      readSession: async (id) => (id === selfId
        ? { session: selfHeader, inheritedEventCount: 0, events: [{ type: 'turn/start', data: { turn: 1 }, time: T0 }] }
        : undefined),
      readTitle: async () => undefined,
    }
    if (key === 'sessionPersistence') return { list: async () => [], stat: async () => undefined }
    if (key === 'sessions') return { list: () => (selfLiveVisible ? [selfLive] : []), get: (id) => (id === selfId && selfLiveVisible ? selfLive : undefined) }
    if (key === 'workingDirectory') return {
      get: () => selfLive.cwd ?? selfRoot,
      set: async (agent, dir) => { selfLive.cwd = dir; return dir },
    }
    if (key === 'sandboxPolicy') return { registerWritableRoot: () => () => {} }
    if (key === 'tools') return null
    return undefined
  },
}
const home3 = path.join(root, 'home3')
await mkdir(home3, { recursive: true })
const vault3 = createVault(ctx3, { dshHome: home3, roots: [], autoScan: false })
await vault3.load()
await vault3.scanNow({ force: true, max: 5 })

// The session was adopted while live, then disposed; its workspace remains.
selfLiveVisible = false

const selfDetail = await vault3.sessionDetail(selfId)
const selfFolder = selfDetail?.session?.folder
assert.ok(selfFolder, 'the adopted session has a workspace folder')
assert.ok(selfFolder.toLowerCase().startsWith(selfRoot.toLowerCase()), 'the folder lives under the project root')

const delSelf = await vault3.deleteSession({ id: selfId })
assert.equal(delSelf.ok, true)
assert.equal(delSelf.trashed, true, 'deleting a self-rooted session must not hit EPERM')
assert.equal(existsSync(selfFolder), false, 'the folder left its path')
const selfEntry = (await vault3.listTrash({})).items.find((item) => item.id === delSelf.trashId)
assert.ok(selfEntry?.staged, 'the recycle bin records the staged path')
assert.equal(selfEntry.staged.toLowerCase().startsWith(selfFolder.toLowerCase()), false, 'staging must never live inside the deleted folder itself')
assert.ok(selfEntry.staged.toLowerCase().startsWith(selfRoot.toLowerCase()), 'staging lands beside the enclosing project (same volume)')

// --- recycle-bin listing cache: hot reads skip the per-entry fs stat ------
const work4 = path.join(root, 'work4')
const home4 = path.join(root, 'home4')
await mkdir(work4, { recursive: true })
await mkdir(home4, { recursive: true })
const ctx4 = {
  logger: { warn() {} },
  get(key) {
    if (key === 'sessionQuery') return {
      listSessions: async () => [],
      readSession: async () => undefined,
      readTitle: async () => undefined,
    }
    if (key === 'sessionPersistence') return { list: async () => [], stat: async () => undefined }
    if (key === 'sessions') return { list: () => [], get: () => undefined }
    if (key === 'tools') return null
    return undefined
  },
}
const vault4 = createVault(ctx4, { dshHome: home4, roots: [work4], autoScan: false })
await vault4.load()

const cacheFiles = []
for (let i = 0; i < 3; i += 1) {
  const file = path.join(work4, `cache-${i}.txt`)
  await writeFile(file, `payload-${i}`)
  cacheFiles.push(file)
  await vault4.trash({ path: file })
}

const trashStart1 = performance.now()
const trashFirst = await vault4.listTrash({ sort: 'at', order: 'desc' })
const trashElapsed1 = performance.now() - trashStart1
assert.equal(trashFirst.totals.count, 3, 'three recycled files are listed')

const trashStart2 = performance.now()
const trashSecond = await vault4.listTrash({ sort: 'at', order: 'desc' })
const trashElapsed2 = performance.now() - trashStart2
assert.equal(trashSecond.totals.count, 3, 'the cached listing keeps the same count')
assert.ok(trashElapsed2 < trashElapsed1 || trashElapsed2 === 0, `cached listTrash is faster (cold=${trashElapsed1.toFixed(3)}ms hot=${trashElapsed2.toFixed(3)}ms)`)

// Any write to index.trash (via flushSave) must invalidate the cached view.
const cacheFile4 = path.join(work4, 'cache-3.txt')
await writeFile(cacheFile4, 'payload-3')
await vault4.trash({ path: cacheFile4 })
const trashAfterWrite = await vault4.listTrash({ sort: 'at', order: 'desc' })
assert.equal(trashAfterWrite.totals.count, 4, 'trashing another file invalidates the cache and bumps the count')

// Performance probe: 300 recycled files, cold vs hot listTrash.
const benchDir = path.join(work4, 'bench')
await mkdir(benchDir, { recursive: true })
const benchPaths = []
for (let i = 0; i < 300; i += 1) {
  const file = path.join(benchDir, `b${i}.txt`)
  await writeFile(file, `bench-${i}`)
  benchPaths.push(file)
}
await vault4.trashMany({ paths: benchPaths })

const benchStart1 = performance.now()
const benchCold = await vault4.listTrash({ sort: 'size', order: 'desc' })
const benchColdMs = performance.now() - benchStart1
const benchStart2 = performance.now()
const benchHot = await vault4.listTrash({ sort: 'size', order: 'desc' })
const benchHotMs = performance.now() - benchStart2
assert.equal(benchCold.totals.count, 304, 'cold listing includes all recycled entries')
assert.equal(benchHot.totals.count, 304, 'hot listing returns the cached entries')
assert.ok(benchHotMs < benchColdMs || benchHotMs === 0, `hot listing is faster (cold=${benchColdMs.toFixed(3)}ms hot=${benchHotMs.toFixed(3)}ms)`)
console.log(`listTrash 300-file benchmark: cold=${benchColdMs.toFixed(3)}ms hot=${benchHotMs.toFixed(3)}ms`)

await rm(root, { recursive: true, force: true })
console.log('feature smoke test passed: folder trash, sorted recycle bin, restore folder, C-drive usage plan, safe cache cleanup')
