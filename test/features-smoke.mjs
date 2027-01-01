// Focused tests for the new features: whole-folder trash, recycle-bin
// listing with sorting, and C-drive usage/cleanup (with a fake ~/.dsh).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, writeFile, rm, stat, readdir } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import os from 'node:os'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const { __internals } = await import(pathToFileURL(path.join(here, '..', 'index.js')).href)
const { createVault, makeRoutes, ROUTE_BASE } = __internals

const root = await mkdtemp(path.join(os.tmpdir(), 'artifact-vault-features-'))
const home = path.join(root, 'home')
const work = path.join(root, 'work')
await mkdir(home, { recursive: true })
await mkdir(work, { recursive: true })

const T0 = 1_700_000_000_000
const header = { version: 1, id: 'session-feat', createdAt: T0, cwd: work, isSeeded: false }
// NOTE: `records` is shared across the C-drive and delete-session segments below
// (both push into it), so a later segment can change an earlier segment's corpus.
// Any NEW segment must build its own ctx + records array (see records2/records3).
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

// --- F5 pinned artifacts + F7 cleanup dry-run preview ----------------------
const work5 = path.join(root, 'work5')
const home5 = path.join(root, 'home5')
await mkdir(work5, { recursive: true })
await mkdir(home5, { recursive: true })
const pinId = 'session-pin'
const pinHeader = { version: 1, id: pinId, createdAt: T0, cwd: work5, isSeeded: false }
const pinRecords = [{ header: pinHeader, live: false, persisted: true }]
const ctx5 = {
  logger: { warn() {} },
  get(key) {
    if (key === 'sessionQuery') return {
      listSessions: async () => pinRecords,
      readSession: async (id) => (id === pinId
        ? { session: pinHeader, inheritedEventCount: 0, events: [{ type: 'turn/start', data: { turn: 1 }, time: T0 }] }
        : undefined),
      readTitle: async () => undefined,
    }
    if (key === 'sessionPersistence') return { list: async () => [], stat: async () => undefined }
    if (key === 'sessions') return { list: () => [], get: () => undefined }
    if (key === 'tools') return null
    return undefined
  },
}
const vault5 = createVault(ctx5, { dshHome: home5, roots: [work5], autoScan: false })
await vault5.load()
await vault5.scanNow({ force: true, max: 5 })
const pinDetail = await vault5.sessionDetail(pinId)
const pinFolder = pinDetail?.session?.folder
assert.ok(pinFolder, 'the pinned test session has a workspace folder')
const pinTools = path.join(pinFolder, 'tools')
await mkdir(pinTools, { recursive: true })
const pinFiles = []
for (let i = 0; i < 60; i += 1) {
  const file = path.join(pinTools, `tool-${String(i).padStart(2, '0')}.txt`)
  await writeFile(file, 'x'.repeat(i + 1))
  pinFiles.push(file)
  await vault5.declare({ sessionId: pinId, path: file })
}
const pinnedFile = pinFiles[0]
const pinRes = await vault5.setPinned({ sessionId: pinId, path: pinnedFile, pinned: true })
assert.equal(pinRes.pinned, true, 'setPinned stores the pin')
const pinnedDetail = await vault5.sessionDetail(pinId)
const pinnedVersion = pinnedDetail.groups.flatMap((group) => group.versions).find((version) => version.path === pinnedFile)
assert.equal(pinnedVersion.pinned, true, 'sessionDetail marks the pinned version')
assert.equal(pinnedVersion.status.includes('pinned'), true, 'sessionDetail adds the pinned status')

// (b) trash refuses a pinned file, and trash-many reports it per item
await assert.rejects(() => vault5.trash({ path: pinnedFile }), /该产物已锁定，请先解除锁定/, 'trash refuses a pinned artifact')
const pinnedMany = await vault5.trashMany({ paths: [pinnedFile] })
assert.equal(pinnedMany.results[0].ok, false, 'trash-many fails the pinned item')
assert.equal(pinnedMany.results[0].error, '已锁定', 'trash-many labels the pinned item as locked')
assert.equal(existsSync(pinnedFile), true, 'the pinned file stays on disk')

// (c) dry-run preview moves nothing, caps files at 50 and reports the true count
const dry = await vault5.cleanup({ sessionId: pinId, area: 'tools', dry: true })
assert.equal(dry.dry, true, 'dry-run preview is flagged as dry')
assert.equal(dry.count, 59, 'dry-run count excludes the pinned artifact')
assert.equal(dry.pinned, 1, 'dry-run reports pinned artifacts separately')
assert.ok(dry.bytes > 0, 'dry-run reports the bytes to move')
assert.equal(dry.files.length, 50, 'dry-run lists at most 50 files')
for (let i = 1; i < dry.files.length; i += 1) {
  assert.ok(dry.files[i - 1].size >= dry.files[i].size, 'dry-run files are sorted by size descending')
}
assert.equal(pinFiles.every((file) => existsSync(file)), true, 'dry-run moves no files')

// (a) cleanup skips the pinned artifact and counts it
const cleanedPinned = await vault5.cleanup({ sessionId: pinId, area: 'tools' })
assert.equal(cleanedPinned.pinned, 1, 'cleanup reports the skipped pinned artifact')
assert.equal(cleanedPinned.moved, 59, 'cleanup moves the unpinned artifacts')
assert.equal(existsSync(pinnedFile), true, 'cleanup skips the pinned artifact')
assert.equal(pinFiles.slice(1).some((file) => existsSync(file)), false, 'unpinned tools are moved')

// unpinning makes the artifact cleanable again
await vault5.setPinned({ sessionId: pinId, path: pinnedFile, pinned: false })
const cleanedUnpinned = await vault5.cleanup({ sessionId: pinId, area: 'tools' })
assert.equal(cleanedUnpinned.pinned, 0, 'the unpinned artifact no longer counts as pinned')
assert.equal(cleanedUnpinned.moved, 1, 'an unpinned artifact is cleaned')
assert.equal(existsSync(pinnedFile), false, 'the unpinned artifact leaves its path')

// deleteSession is not blocked by pins but reports pinnedCount
const keepPinned = path.join(pinFolder, 'artifacts', 'keep.txt')
await writeFile(keepPinned, 'keep')
await vault5.declare({ sessionId: pinId, path: keepPinned, pinned: true })
const deletedPinned = await vault5.deleteSession({ id: pinId })
assert.equal(deletedPinned.ok, true, 'deleteSession still removes a session with pinned artifacts')
assert.equal(deletedPinned.pinnedCount, 1, 'deleteSession reports how many pinned artifacts it carried away')

// --- F1 batch session delete + scoped selection cleanup --------------------
// Three sessions (one still live) share a project root: the two closed ones
// must leave together, the live one must be skipped rather than aborting the
// batch, and a scoped cleanup must only touch the session it names.
const work6 = path.join(root, 'work6')
const home6 = path.join(root, 'home6')
await mkdir(work6, { recursive: true })
await mkdir(home6, { recursive: true })
const batchA = 'session-batch-a'
const batchB = 'session-batch-b'
const batchLive = 'session-batch-live'
const batchIds = [batchA, batchB, batchLive]
const batchHeaders = new Map(batchIds.map((id) => [id, { version: 1, id, createdAt: T0, cwd: work6, isSeeded: false }]))
const batchRecords = batchIds.map((id) => ({ header: batchHeaders.get(id), live: id === batchLive, persisted: true }))
const batchLiveSet = new Set([batchLive])
const ctx6 = {
  logger: { warn() {} },
  get(key) {
    if (key === 'sessionQuery') return {
      listSessions: async () => batchRecords,
      readSession: async (id) => (batchHeaders.has(id)
        ? { session: batchHeaders.get(id), inheritedEventCount: 0, events: [{ type: 'turn/start', data: { turn: 1 }, time: T0 }] }
        : undefined),
      readTitle: async () => undefined,
    }
    if (key === 'sessionPersistence') return { list: async () => [], stat: async () => undefined }
    if (key === 'sessions') return { list: () => [...batchLiveSet].map((id) => ({ id })), get: (id) => (batchLiveSet.has(id) ? { id } : undefined) }
    if (key === 'tools') return null
    return undefined
  },
}
const vault6 = createVault(ctx6, { dshHome: home6, roots: [work6], autoScan: false })
await vault6.load()
await vault6.scanNow({ force: true, max: 5 })
await vault6.adopt({ all: true })
const batchFolders = {}
for (const id of batchIds) {
  const detail = await vault6.sessionDetail(id)
  batchFolders[id] = detail?.session?.folder
  assert.ok(batchFolders[id], `session ${id} has a workspace folder`)
}

// One tool script and one artifact per closed session, declared explicitly.
const seedArea = async (id, area, name) => {
  const file = path.join(batchFolders[id], area, name)
  await writeFile(file, `${id}-${area}`)
  await vault6.declare({ sessionId: id, path: file })
  return file
}
const aTool = await seedArea(batchA, 'tools', 'a-tool.txt')
const aArtifact = await seedArea(batchA, 'artifacts', 'a-artifact.txt')
const bTool = await seedArea(batchB, 'tools', 'b-tool.txt')
const bArtifact = await seedArea(batchB, 'artifacts', 'b-artifact.txt')

// (b) A scoped cleanup only touches the named session's tools compartment.
const scoped = await vault6.cleanupAll({ area: 'tools', sessionIds: [batchA] })
assert.equal(scoped.moved, 1, 'cleanupAll moves only the named session\'s tool scripts')
assert.equal(existsSync(aTool), false, 'the selected session\'s tool script is recycled')
assert.equal(existsSync(aArtifact), true, 'the selected session\'s artifacts survive area=tools')
assert.equal(existsSync(bTool), true, 'another session\'s tool script is untouched')
assert.equal(existsSync(bArtifact), true, 'another session\'s artifacts are untouched')

// An empty selection keeps the old whole-workspace semantics.
const scopedAll = await vault6.cleanupAll({ area: 'tools', sessionIds: [] })
assert.equal(scopedAll.area, 'tools', 'an empty selection falls back to the whole-workspace pass')
assert.equal(existsSync(bTool), false, 'the fallback pass cleans every session workspace')

// (a) The batch delete skips the live session and keeps its folder.
const batchDelete = await vault6.deleteSessions({ ids: batchIds })
assert.equal(batchDelete.moved, 2, 'deleteSessions removes the two closed sessions')
assert.equal(Array.isArray(batchDelete.failed), true, 'failed carries the per-session failures')
assert.equal(batchDelete.failed.length, 1, 'exactly one session is reported as failed')
assert.equal(batchDelete.failed[0].id, batchLive, 'the live session is the failure')
assert.match(batchDelete.failed[0].error, /仍在 DSH 中运行/, 'the failure carries deleteSession\'s refusal')
assert.equal(batchDelete.results.length, 3, 'results carries every requested id')
assert.equal(batchDelete.results.filter((item) => item.ok).length, 2, 'two results are successes')
assert.equal(batchDelete.results.some((item) => item.ok === false && item.id === batchLive), true, 'the live id is a failed result')
assert.equal(existsSync(batchFolders[batchA]), false, 'the first deleted folder is staged')
assert.equal(existsSync(batchFolders[batchB]), false, 'the second deleted folder is staged')
assert.equal(existsSync(batchFolders[batchLive]), true, 'the live session folder stays on disk')
const batchTrash = await vault6.listTrash({})
const stagedIds = batchTrash.items.filter((item) => item.reason === 'session-removed').map((item) => item.sessionId)
assert.equal(stagedIds.includes(batchA) && stagedIds.includes(batchB), true, 'both deleted folders reached the recycle bin')
assert.equal(stagedIds.includes(batchLive), false, 'the live session is never staged')
const batchOverview = await vault6.overview()
assert.equal(batchOverview.sessions.some((row) => row.id === batchA), false, 'a deleted session leaves the panel')
assert.equal(batchOverview.sessions.some((row) => row.id === batchLive), true, 'the live session stays in the panel')
assert.equal((await vault6.deleteSessions({ ids: [] })).moved, 0, 'an empty batch moves nothing')

// Both batch routes exist, sit behind the same guard, and an empty id list is
// answered without touching the service.
const bulkRoutes = makeRoutes({ connection: { requestRejection: () => undefined } }, vault6)
const deleteManyRoute = bulkRoutes.find((route) => route.path === `${ROUTE_BASE}/session-delete-many`)
assert.ok(deleteManyRoute, 'a /session-delete-many route must be registered')
const cleanupManyRoute = bulkRoutes.find((route) => route.path === `${ROUTE_BASE}/cleanup-many`)
assert.ok(cleanupManyRoute, 'a /cleanup-many route must be registered')
const routeRes = () => ({
  status: null,
  body: '',
  writeHead(status) { this.status = status; return this },
  end(body) { this.body = body ?? ''; return this },
})
const callPost = async (route, body) => {
  const res = routeRes()
  await route.handler({
    method: 'POST',
    url: route.path,
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
  }, res)
  return res
}
const emptyBatch = await callPost(deleteManyRoute, { ids: [] })
assert.equal(emptyBatch.status, 200, 'an empty session-delete-many is admitted')
assert.equal(JSON.parse(emptyBatch.body).moved, 0, 'an empty id list short-circuits with moved:0')
const badArea = await callPost(cleanupManyRoute, { sessionIds: [batchLive], area: 'bogus' })
assert.equal(badArea.status, 400, 'cleanup-many rejects an unknown area')

// Let any pending debounced save timers flush before removing the fake home.
await new Promise((resolve) => setTimeout(resolve, 500))
// --- F3 reveal + F6 claim --------------------------------------------------
// (a) A path outside the managed roots must never be revealed.
const outsideFile = path.join(root, 'outside-secret.txt')
await writeFile(outsideFile, 'not-managed')
await assert.rejects(() => vault.revealPath(outsideFile), /outside the managed roots/)
await assert.rejects(() => vault.revealPath(path.join(work, 'reveal-missing.txt')), /path does not exist/)

// (b) An existing managed file resolves to {ok:true} quickly. On Windows the
// fire-and-forget explorer.exe spawn is not asserted — only that the promise
// settles within 2s.
const revealFile = path.join(work, 'reveal-me.txt')
await writeFile(revealFile, 'reveal me')
const revealed = await Promise.race([
  vault.revealPath(revealFile),
  new Promise((resolve) => { const timer = setTimeout(() => resolve(null), 2000); if (typeof timer?.unref === 'function') timer.unref() }),
])
assert.ok(revealed, 'revealPath must settle within 2s')
assert.equal(revealed.ok, true)
assert.equal(revealed.path, path.resolve(revealFile))

// (c) POST /claim attributes an untracked file to a session: the handler
// admits the request and the session's manual list carries the path.
const claimRoutes = makeRoutes({ connection: { requestRejection: () => undefined } }, vault)
const claimRoute = claimRoutes.find((route) => route.path === `${ROUTE_BASE}/claim`)
assert.ok(claimRoute, 'a /claim route must be registered')
const fakeRes = () => ({
  status: null,
  body: '',
  writeHead(status) { this.status = status; return this },
  end(body) { this.body = body ?? ''; return this },
})
const callClaim = async (body) => {
  const res = fakeRes()
  await claimRoute.handler({
    method: 'POST',
    url: `${ROUTE_BASE}/claim`,
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
  }, res)
  return res
}

const claimFile = path.join(work, 'claimed-by-test.txt')
await writeFile(claimFile, 'claim me')
const claimRes = await callClaim({ path: claimFile, sessionId: header.id })
assert.equal(claimRes.status, 200, 'claim with path+sessionId returns HTTP 200')
const claimBody = JSON.parse(claimRes.body)
assert.equal(claimBody.ok, true)
const indexOnDisk = JSON.parse(await readFile(vault.indexFile, 'utf8'))
const manual = indexOnDisk.sessions[header.id]?.manual ?? []
const norm = (value) => String(value).replace(/\\/g, '/').toLowerCase()
assert.ok(manual.some((item) => norm(item.p) === norm(claimFile)), 'the claimed file lands in the session manual list')

const badRes = await callClaim({ path: claimFile })
assert.equal(badRes.status, 400, 'claim without sessionId is rejected')
assert.match(badRes.body, /sessionId is required/)

// --- recycle-bin expiry: stale entries are flagged, purging is explicit ---
const expireWork = path.join(root, 'expire-work')
const expireHome = path.join(root, 'expire-home')
await mkdir(expireWork, { recursive: true })
await mkdir(expireHome, { recursive: true })
const expireCtx = {
  logger: { warn() {} },
  get() { return undefined },
}
const expireVault = createVault(expireCtx, { dshHome: expireHome, roots: [expireWork], autoScan: false })
await expireVault.load()
const expireA = path.join(expireWork, 'expire-a.txt')
const expireB = path.join(expireWork, 'expire-b.txt')
await writeFile(expireA, 'aaaaaaa')
await writeFile(expireB, 'bbbbbbb')
const expiredTrash = await expireVault.trash({ path: expireA })
await expireVault.trash({ path: expireB })

// The vault keeps its manifest private, so age one entry exactly the way
// flushSave() persists it and reload through a fresh instance (load is memoized).
const expireIndexFile = expireVault.indexFile
const expireManifest = JSON.parse(await readFile(expireIndexFile, 'utf8'))
const expiredEntry = expireManifest.trash.find((item) => item.id === expiredTrash.id)
assert.ok(expiredEntry, 'the recycled file is in the persisted manifest')
expiredEntry.at = Date.now() - 40 * 86400000
expireManifest.updatedAt = Date.now()
await writeFile(expireIndexFile, JSON.stringify(expireManifest))

const reloaded = createVault(expireCtx, { dshHome: expireHome, roots: [expireWork], autoScan: false })
await reloaded.load()
const expireList = await reloaded.listTrash({})
assert.equal(expireList.stale.count, 1, 'one recycled file is past the 30-day cutoff')
assert.equal(expireList.stale.days, 30, 'stale.days forwards trashMaxAgeDays')
assert.equal(expireList.items.find((item) => item.id === expiredTrash.id).stale, true, 'the aged entry is flagged stale')
assert.equal(expireList.items.some((item) => item.stale && item.id !== expiredTrash.id), false, 'the fresh entry is not flagged')

const expireResult = await reloaded.purgeStale()
assert.equal(expireResult.ok, true)
assert.equal(expireResult.purged, 1, 'purgeStale removes only the expired entry')
assert.equal(expireResult.freed, 'aaaaaaa'.length, 'freed sums the expired entry sizes')
const expireRemaining = await reloaded.listTrash({})
assert.equal(expireRemaining.stale.count, 0, 'nothing is stale after the purge')
assert.equal(expireRemaining.items.length, 1, 'the fresh entry stays in the recycle bin')
assert.notEqual(expireRemaining.items[0].id, expiredTrash.id)

// --- cleanup only touches registered artifacts (design pin) ----------------
// A file that physically exists under tools/ but was never declared is NOT
// cleaned up: cleanup walks the index, not the directory. This test pins that
// design in place. If cleanup ever becomes directory-based, update the
// `unregistered` assertion below (it is expected to keep the file today).
const cleanWork = path.join(root, 'clean-work')
const cleanHome = path.join(root, 'clean-home')
await mkdir(cleanWork, { recursive: true })
await mkdir(cleanHome, { recursive: true })
const cleanId = 'session-cleanup-blindspot'
const cleanHeader = { version: 1, id: cleanId, createdAt: T0, cwd: cleanWork, isSeeded: false }
const cleanRecords = [{ header: cleanHeader, live: false, persisted: true }]
const ctxClean = {
  logger: { warn() {} },
  get(key) {
    if (key === 'sessionQuery') return {
      listSessions: async () => cleanRecords,
      readSession: async (id) => (id === cleanId
        ? { session: cleanHeader, inheritedEventCount: 0, events: [{ type: 'turn/start', data: { turn: 1 }, time: T0 }] }
        : undefined),
      readTitle: async () => undefined,
    }
    if (key === 'sessionPersistence') return { list: async () => [], stat: async () => undefined }
    if (key === 'sessions') return { list: () => [], get: () => undefined }
    if (key === 'tools') return null
    return undefined
  },
}
const cleanVault = createVault(ctxClean, { dshHome: cleanHome, roots: [cleanWork], autoScan: false })
await cleanVault.load()
await cleanVault.scanNow({ force: true, max: 5 })
const cleanDetail = await cleanVault.sessionDetail(cleanId)
const cleanFolder = cleanDetail?.session?.folder
assert.ok(cleanFolder, 'the cleanup-blindspot session has a workspace folder')
const cleanTools = path.join(cleanFolder, 'tools')
await mkdir(cleanTools, { recursive: true })
const registeredTool = path.join(cleanTools, 'registered.txt')
const unregisteredTool = path.join(cleanTools, 'unregistered.txt')
await writeFile(registeredTool, 'registered')
await writeFile(unregisteredTool, 'unregistered')
await cleanVault.declare({ sessionId: cleanId, path: registeredTool })

const blindCleanup = await cleanVault.cleanup({ sessionId: cleanId, area: 'tools' })
assert.equal(blindCleanup.moved, 1, 'cleanup moves exactly the one registered tool artifact')
assert.equal(existsSync(registeredTool), false, 'the registered tool artifact is moved to the recycle bin')
assert.equal(existsSync(unregisteredTool), true, 'a physically present but unregistered file stays: cleanup only touches indexed artifacts')

const blindDry = await cleanVault.cleanup({ sessionId: cleanId, area: 'tools', dry: true })
assert.equal(blindDry.count, 0, 'a dry-run after cleanup reports nothing left in the index to move')

// --- DSH existence status: deleted sessions stay visible until asked -------
// A is still in DSH (corpus) but not running; B was deleted in DSH (gone from
// the corpus and not persisted). This segment builds its own ctx + records.
const stateCtxFor = (list, headers) => ({
  logger: { warn() {} },
  get(key) {
    if (key === 'sessionQuery') return {
      listSessions: async () => list,
      readSession: async (id) => (headers[id]
        ? { session: headers[id], inheritedEventCount: 0, events: [{ type: 'turn/start', data: { turn: 1 }, time: T0 }] }
        : undefined),
      readTitle: async () => undefined,
    }
    if (key === 'sessionPersistence') return { list: async () => [], stat: async () => undefined }
    if (key === 'sessions') return { list: () => [], get: () => undefined }
    if (key === 'tools') return null
    return undefined
  },
})
const stateWork = path.join(root, 'state-work')
const stateHome = path.join(root, 'state-home')
await mkdir(stateWork, { recursive: true })
await mkdir(stateHome, { recursive: true })
const stateA = 'session-state-a'
const stateB = 'session-state-b'
const stateHeaders = {
  [stateA]: { version: 1, id: stateA, createdAt: T0, cwd: stateWork, isSeeded: false },
  [stateB]: { version: 1, id: stateB, createdAt: T0 + 1, cwd: stateWork, isSeeded: false },
}
const records7 = [
  { header: stateHeaders[stateA], live: false, persisted: true },
  { header: stateHeaders[stateB], live: false, persisted: true },
]
const stateVault = createVault(stateCtxFor(records7, stateHeaders), { dshHome: stateHome, roots: [stateWork], autoScan: false })
await stateVault.load()
await stateVault.scanNow({ force: true, max: 5 })
const folderA = (await stateVault.sessionDetail(stateA))?.session?.folder
const folderB = (await stateVault.sessionDetail(stateB))?.session?.folder
assert.ok(folderA && folderB, 'both state sessions have a workspace folder')
const stateFileB = path.join(folderB, 'artifacts', 'kept.txt')
await writeFile(stateFileB, 'still here')
await stateVault.declare({ sessionId: stateB, path: stateFileB })

// B disappears from DSH: gone from the corpus and not persisted.
records7.splice(records7.findIndex((record) => record.header.id === stateB), 1)

// (a) overview distinguishes existing vs deleted per row and in totals.
const stateOverview = await stateVault.overview()
const rowA = stateOverview.sessions.find((row) => row.id === stateA)
const rowB = stateOverview.sessions.find((row) => row.id === stateB)
assert.ok(rowA && rowB, 'a deleted session stays listed while its files remain')
assert.equal(rowA.dsh, 'existing', 'a session still known to DSH but not running is existing')
assert.equal(rowB.dsh, 'deleted', 'a session gone from corpus and persistence is deleted')
assert.equal(stateOverview.totals.deletedSessions, 1, 'totals counts the deleted root session')
assert.equal(stateOverview.totals.deletedBytes, rowB.bytes, 'totals sums the deleted session bytes')
assert.equal((await stateVault.sessionDetail(stateB)).session.dsh, 'deleted', 'sessionDetail carries the same dsh status')

// (b) scanNow no longer auto-recycles a deleted session by default.
await stateVault.scanNow({ force: true, max: 5 })
assert.equal(existsSync(folderB), true, 'a scan keeps the deleted session folder on disk by default')
assert.equal(existsSync(stateFileB), true, 'its artifacts stay put too')
assert.equal((await stateVault.overview()).sessions.some((row) => row.id === stateB), true, 'the deleted session stays visible after a scan')

// (c) explicit reconcile moves the folder to the recycle bin and drops the index entry.
const stateReconcile = await stateVault.reconcileDeleted()
assert.equal(stateReconcile.removed.length, 1, 'reconcileDeleted removes only the deleted session')
assert.equal(stateReconcile.removed[0].id, stateB)
assert.equal(existsSync(folderB), false, 'the deleted session folder leaves the project directory')
assert.equal(existsSync(folderA), true, 'the existing session folder is untouched')
const stateTrash = (await stateVault.listTrash({})).items.find((item) => item.reason === 'session-deleted')
assert.ok(stateTrash, 'the deleted session folder waits in the recycle bin')
assert.equal(stateTrash.sessionId, stateB)
assert.equal((await stateVault.overview()).sessions.some((row) => row.id === stateB), false, 'the deleted session leaves the index')

// (d) reconcileDeletedOnScan:true restores the automatic cleanup.
const autoWork = path.join(root, 'auto-work')
const autoHome = path.join(root, 'auto-home')
await mkdir(autoWork, { recursive: true })
await mkdir(autoHome, { recursive: true })
const autoA = 'session-auto-a'
const autoB = 'session-auto-b'
const autoHeaders = {
  [autoA]: { version: 1, id: autoA, createdAt: T0, cwd: autoWork, isSeeded: false },
  [autoB]: { version: 1, id: autoB, createdAt: T0 + 1, cwd: autoWork, isSeeded: false },
}
const records8 = [
  { header: autoHeaders[autoA], live: false, persisted: true },
  { header: autoHeaders[autoB], live: false, persisted: true },
]
const autoVault = createVault(stateCtxFor(records8, autoHeaders), {
  dshHome: autoHome, roots: [autoWork], autoScan: false, reconcileDeletedOnScan: true,
})
await autoVault.load()
await autoVault.scanNow({ force: true, max: 5 })
const autoFolderB = (await autoVault.sessionDetail(autoB))?.session?.folder
assert.ok(autoFolderB, 'the auto-recycle session has a workspace folder')
records8.splice(records8.findIndex((record) => record.header.id === autoB), 1)
await autoVault.scanNow({ force: true, max: 5 })
assert.equal(existsSync(autoFolderB), false, 'reconcileDeletedOnScan:true recycles the deleted folder during a scan')
assert.equal((await autoVault.overview()).sessions.some((row) => row.id === autoB), false, 'and removes it from the index')
assert.equal((await autoVault.overview()).sessions.some((row) => row.id === autoA), true, 'the existing session stays in the panel')

// (e) POST /session-reconcile-many only handles the requested deleted ids.
const manyWork = path.join(root, 'many-work')
const manyHome = path.join(root, 'many-home')
await mkdir(manyWork, { recursive: true })
await mkdir(manyHome, { recursive: true })
const manyIds = ['session-many-1', 'session-many-2', 'session-many-keep']
const manyHeaders = Object.fromEntries(manyIds.map((id, index) => [id, {
  version: 1, id, createdAt: T0 + index, cwd: manyWork, isSeeded: false,
}]))
const records9 = manyIds.map((id) => ({ header: manyHeaders[id], live: false, persisted: true }))
const manyVault = createVault(stateCtxFor(records9, manyHeaders), { dshHome: manyHome, roots: [manyWork], autoScan: false })
await manyVault.load()
await manyVault.scanNow({ force: true, max: 5 })
const manyFolders = {}
for (const id of manyIds) manyFolders[id] = (await manyVault.sessionDetail(id))?.session?.folder
assert.ok(manyFolders[manyIds[0]] && manyFolders[manyIds[1]] && manyFolders[manyIds[2]], 'all many sessions have workspace folders')
records9.splice(0, 2)
const reconcileManyRoute = makeRoutes({ connection: { requestRejection: () => undefined } }, manyVault)
  .find((route) => route.path === `${ROUTE_BASE}/session-reconcile-many`)
assert.ok(reconcileManyRoute, 'a /session-reconcile-many route must be registered')
const callReconcileMany = async (body) => {
  const res = fakeRes()
  await reconcileManyRoute.handler({
    method: 'POST',
    url: `${ROUTE_BASE}/session-reconcile-many`,
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
  }, res)
  return res
}
const manyRes = await callReconcileMany({ ids: [manyIds[0], manyIds[2], 'session-not-indexed'] })
assert.equal(manyRes.status, 200, 'session-reconcile-many answers HTTP 200')
const manyBody = JSON.parse(manyRes.body)
assert.deepEqual(manyBody.removed.map((item) => item.id), [manyIds[0]], 'only the requested deleted id is removed')
assert.equal(manyBody.removed[0].folder, manyFolders[manyIds[0]])
assert.deepEqual(manyBody.skipped, [manyIds[2], 'session-not-indexed'], 'ids that are not deleted (or not indexed) are skipped')
assert.equal(existsSync(manyFolders[manyIds[0]]), false, 'the requested deleted folder is recycled')
assert.equal(existsSync(manyFolders[manyIds[1]]), true, 'an unrequested deleted session keeps its folder')
assert.equal(existsSync(manyFolders[manyIds[2]]), true, 'an existing session keeps its folder')
const manyAll = await callReconcileMany({})
assert.equal(manyAll.status, 200)
assert.deepEqual(JSON.parse(manyAll.body).removed.map((item) => item.id), [manyIds[1]], 'an empty id list reconciles every deleted session')
assert.equal(existsSync(manyFolders[manyIds[1]]), false, 'the remaining deleted folder is recycled')

// --- subagent workspaces: no folder on scan, legacy empty shells pruned ----
// This segment builds its own ctx + records (see the note near the top).
const subWork = path.join(root, 'sub-work')
const subHome = path.join(root, 'sub-home')
await mkdir(subWork, { recursive: true })
await mkdir(subHome, { recursive: true })
const subRootId = 'session-sub-root'
const subChildId = 'session-sub-child'
const subKeepId = 'session-sub-keep'
const subRootHeader = { version: 1, id: subRootId, createdAt: T0, cwd: subWork, isSeeded: false }
const subChildHeader = { version: 1, id: subChildId, createdAt: T0 + 1, cwd: subWork, isSeeded: false, parentSession: subRootId, origin: 'subagent' }
const subKeepHeader = { version: 1, id: subKeepId, createdAt: T0 + 2, cwd: subWork, isSeeded: false, parentSession: subRootId, origin: 'subagent' }
const subHeaders = { [subRootId]: subRootHeader, [subChildId]: subChildHeader, [subKeepId]: subKeepHeader }
const subRecords = [subRootHeader, subChildHeader, subKeepHeader].map((h) => ({ header: h, live: false, persisted: true }))
const subVault = createVault(stateCtxFor(subRecords, subHeaders), { dshHome: subHome, roots: [subWork], autoScan: false })
await subVault.load()
await subVault.scanNow({ force: true, max: 10 })

// (a) a subagent gets no folder; its root still does.
const subRootFolder = (await subVault.sessionDetail(subRootId))?.session?.folder
assert.ok(subRootFolder && existsSync(subRootFolder), 'the root session still gets a workspace folder')
const subChildDetail = await subVault.sessionDetail(subChildId)
assert.equal(subChildDetail.session.folder, null, 'a subagent entry has no folder in the index')
assert.equal(subChildDetail.session.workspace, null, 'a subagent entry reports no workspace')
assert.equal(subVault.workspaceInfo({ id: subChildId, origin: 'subagent' }), null, 'workspaceInfo returns null for subagents')
assert.equal(existsSync(subVault.folderOf({ id: subChildId, createdAt: T0 + 1, cwd: subWork })), false, 'scanning a subagent creates no shell folder')

// (b) a legacy empty shell (tools/ + artifacts/, both empty) is pruned.
await subVault.adopt({ sessionId: subChildId })
const shellFolder = subVault.folderOf({ id: subChildId, createdAt: T0 + 1, cwd: subWork })
assert.equal(existsSync(path.join(shellFolder, 'tools')), true, 'the legacy shell has an empty tools compartment')
assert.equal(existsSync(path.join(shellFolder, 'artifacts')), true, 'the legacy shell has an empty artifacts compartment')
const pruned = await subVault.pruneSubagentFolders()
assert.equal(pruned.removed, 1, 'prune removes exactly the empty subagent shell')
assert.equal(existsSync(shellFolder), false, 'the empty shell folder leaves the disk')
assert.equal((await subVault.sessionDetail(subChildId)).session.folder, null, 'the pruned entry forgets its folder')

// (c) a subagent folder that holds a file is kept and reported.
await subVault.adopt({ sessionId: subKeepId })
const keepFolder = subVault.folderOf({ id: subKeepId, createdAt: T0 + 2, cwd: subWork })
await writeFile(path.join(keepFolder, 'artifacts', 'keep.txt'), 'keep')
const prunedKeep = await subVault.pruneSubagentFolders()
assert.equal(prunedKeep.removed, 0, 'prune removes nothing when the only shell holds a file')
assert.ok(prunedKeep.kept.includes(subKeepId), 'the kept subagent id is reported')
assert.equal(existsSync(keepFolder), true, 'a non-empty subagent folder stays on disk')
assert.equal(existsSync(path.join(keepFolder, 'artifacts', 'keep.txt')), true, 'its file is untouched')

// (d) POST /prune-subagent-folders exists, is fenced, and returns the result.
const pruneRoutePath = `${ROUTE_BASE}/prune-subagent-folders`
const rejectingPrune = makeRoutes({ connection: { requestRejection: () => 403 } }, subVault)
  .find((route) => route.path === pruneRoutePath)
assert.ok(rejectingPrune, 'a /prune-subagent-folders route must be registered')
const rejectedPruneRes = fakeRes()
await rejectingPrune.handler({ method: 'POST', url: pruneRoutePath, socket: { remoteAddress: '127.0.0.1' } }, rejectedPruneRes)
assert.equal(rejectedPruneRes.status, 403, 'a rejected caller gets HTTP 403 from /prune-subagent-folders')
const admittingPrune = makeRoutes({ connection: { requestRejection: () => undefined } }, subVault)
  .find((route) => route.path === pruneRoutePath)
const admittingPruneRes = fakeRes()
await admittingPrune.handler({ method: 'POST', url: pruneRoutePath, socket: { remoteAddress: '127.0.0.1' } }, admittingPruneRes)
assert.equal(admittingPruneRes.status, 200, 'the route answers HTTP 200 when admitted')
const admittingPruneBody = JSON.parse(admittingPruneRes.body)
assert.equal(admittingPruneBody.removed, 0)
assert.ok(admittingPruneBody.kept.includes(subKeepId), 'the route returns the kept list')

await rm(root, { recursive: true, force: true })
console.log('feature smoke test passed: folder trash, sorted recycle bin, restore folder, C-drive usage plan, safe cache cleanup, DSH status + explicit reconcile, subagent folder prune')
