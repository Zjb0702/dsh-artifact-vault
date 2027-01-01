// Artifact Vault — host half.
//
// Attributes workspace files to the DSH session that produced them by replaying
// each session log (sessionQuery / sessionPersistence), groups same-named files
// into versioned artifacts, keeps a small derived index under $DSH_HOME, and
// serves the panel over same-origin loopback routes.
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, rename, rm, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

import { extractToolPaths } from './lib/extract.js'
import {
  clip, displayName, expandUser, extOf, folderArea, formatBytes, groupKeyOf, isInside,
  kindOf, pathKey, readJson, sessionFolderName, shortSessionId, writeJsonAtomic,
} from './lib/util.js'

const PKG_NAME = 'dsh-artifact-vault'
const ROUTE_BASE = '/api/dsh-artifact-vault'
const MOUNT_FLAG = Symbol.for('dsh.artifact-vault.mounted')

export const name = 'artifact-vault'
// `connection` supplies requestRejection(): the Host/Origin fence defeats DNS
// rebinding and cross-site calls, and the login-token cookie authenticates the
// browser caller. Without it, any page open in the user's browser could POST
// to our loopback routes and recycle/purge files behind the user's back.
export const inject = ['webServer', 'connection']

const DEFAULTS = {
  enabled: true,
  autoScan: true,
  scanIntervalMinutes: 10,
  maxScanPerBatch: 6,
  includeSubagents: true,
  roots: [],
  maxUntrackedDepth: 4,
  maxUntrackedFiles: 6000,
  hashMaxBytes: 268435456,
  // Per-session workspaces: every session gets `sessions/<yyyyMMdd>-<id8>/`
  // with English `tools/` and `artifacts/` compartments, and a live agent's
  // working directory is moved into it. Set sessionFolders:false to keep the
  // old single flat project directory.
  sessionFolders: true,
  sessionsDirName: 'sessions',
  toolsDirName: 'tools',
  artifactsDirName: 'artifacts',
  sessionFolderRoot: '',
  autoAdoptSessions: true,
  // Automatic cleanup of a session deleted in DSH moves its whole workspace
  // folder to the recycle bin during a scan. Off by default so the panel can
  // show the "deleted in DSH, files still here" state; POST /reconcile and
  // POST /session-reconcile-many stay available for an explicit request.
  // Set reconcileDeletedOnScan:true to restore the old automatic behaviour.
  reconcileDeletedOnScan: false,
  // 0 means "this activation": only sessions created after the bundle mounts are
  // moved automatically; older ones wait for the panel's explicit opt-in.
  adoptSessionsCreatedAfter: 0,
  skipSessionIds: [],
  keepBaseWritable: true,
  promptRule: true,
  // Recycle bin: the manifest stays under $DSH_HOME, but the bytes are staged
  // on the SAME drive as the source file so `rename` is instant and needs no
  // free space. Cross-drive copy (the old behaviour) fails with ENOSPC when a
  // large artifact lands on a nearly-full home volume.
  trashOnSourceDrive: true,
  trashDirName: '.dsh-artifact-vault-trash',
  // Recycle-bin expiry hint: items older than this are flagged for the user and
  // can be purged in one action. Nothing is deleted automatically.
  trashMaxAgeDays: 30,
  // Dependency checkouts and tool caches only: an output folder named out/,
  // dist/ or build/ often holds the deliverables this panel exists to find, so
  // it is walked (and sized) rather than hidden.
  ignoreDirs: [
    'node_modules', '.git', '.hg', '.svn', '__pycache__', '.venv', 'venv', '.cache',
    '.next', '.nuxt', '.turbo', '.tox', 'vendor', '.idea', '.vscode', '.gradle', '.m2',
    '.pytest_cache', '.mypy_cache',
    // OS metadata directories, so a macOS or Windows workspace does not report
    // its own filesystem bookkeeping as untracked artifacts.
    '.spotlight-v100', '.trashes', '.fseventsd', '.documentrevisions-v100',
    '$recycle.bin', 'system volume information',
  ],
}

// Registered as a system-prompt section so every session writes its throwaway
// scripts and its deliverables into the two compartments instead of the shared
// project root.
const WORKSPACE_RULE = `## 会话工作区
每个会话在项目目录下的 \`sessions/<日期>-<会话ID>/\` 中拥有独立工作区，工作区内有两个英文命名的子目录：
- \`tools/\`：本次会话运行期间编写的临时脚本、探测代码、一次性命令脚本。
- \`artifacts/\`：交付给用户的产物（文档、表格、演示、图片、数据、压缩包）。

约定：临时脚本写入 \`tools/\`，交付产物写入 \`artifacts/\`，不要在工作区根目录或共享项目目录留下散落文件；若当前工作目录已经是这类工作区文件夹，用相对路径即可。`

const INDEX_VERSION = 1

// Per-OS filesystem bookkeeping: never an artifact, never worth listing.
const JUNK_FILE_NAMES = new Set([
  '.ds_store', 'thumbs.db', 'ehthumbs.db', 'desktop.ini', '.localized',
  'icon\r', '.spotlight-v100', '.fseventsd',
])

function isLoopback(req) {
  const address = req?.socket?.remoteAddress ?? ''
  return address === '' || address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function writeJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readBody(req, limit = 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  const parsed = JSON.parse(text)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('request body must be a JSON object')
  return parsed
}

function queryParam(url, key) {
  const value = url.searchParams.get(key)
  return value === null ? undefined : value
}

function asList(value) {
  return Array.isArray(value) ? value : []
}

function safeString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function newestFirst(a, b) {
  return Number(b?.createdAt ?? 0) - Number(a?.createdAt ?? 0)
}

function emptyIndex() {
  return {
    version: INDEX_VERSION,
    updatedAt: 0,
    sessions: {},
    trash: [],
    files: {},
    ignoredIds: [],
  }
}

/**
 * Create the vault service: index state, scanning, derived views, and the
 * destructive operations the routes expose.
 */
function createVault(ctx, config) {
  const settings = { ...DEFAULTS, ...(config ?? {}) }
  const dshHome = safeString(settings.dshHome) || process.env.DSH_HOME || path.join(homedir(), '.dsh')
  const dataDir = path.join(dshHome, 'artifact-vault')
  const indexFile = path.join(dataDir, 'index.json')
  const trashDir = path.join(dataDir, 'trash')
  const home = homedir()

  const index = emptyIndex()
  let loaded = false
  let saving = null
  let saveTimer = null
  let scanning = null
  let refreshing = null
  let trashCache = null

  const service = { index, settings, dataDir, indexFile, trashDir }

  // ---- per-session workspaces -------------------------------------------------

  /** Session ids already pointed at their folder during this process. */
  const adopted = new Set()

  function sessionsDirName() {
    return safeString(settings.sessionsDirName) || 'sessions'
  }

  function toolsDirName() {
    return safeString(settings.toolsDirName) || 'tools'
  }

  function artifactsDirName() {
    return safeString(settings.artifactsDirName) || 'artifacts'
  }

  function isSessionWorkspace(dir) {
    return /^\d{8}-[a-z2-9]{6,12}$/u.test(path.basename(String(dir ?? '')))
  }

  /** Project directory the session workspace belongs to. */
  function baseDirectoryFor(entry) {
    const configured = safeString(settings.sessionFolderRoot)
    if (configured) return path.resolve(expandUser(configured, home))
    const cwd = safeString(entry?.cwd)
    if (cwd) {
      const resolved = path.resolve(expandUser(cwd, home))
      // A session adopted earlier already sits in its own folder.
      if (!isSessionWorkspace(resolved)) return resolved
      return path.dirname(path.dirname(resolved))
    }
    return rootsForScan()[0] ?? process.cwd()
  }

  function workspaceIdOf(entry) {
    return safeString(entry?.shortId) || shortSessionId(entry?.id)
  }

  /** Absolute folder for one session; remembers the computed shape on the entry. */
  function folderOf(entry) {
    if (safeString(entry?.folder)) return entry.folder
    const shortId = workspaceIdOf(entry)
    const folder = path.join(baseDirectoryFor(entry), sessionsDirName(), sessionFolderName(entry?.createdAt, shortId))
    entry.shortId = shortId
    entry.folder = folder
    return folder
  }

  async function ensureSessionFolder(entry, { create = true } = {}) {
    if (!settings.sessionFolders || !entry) return null
    const folder = folderOf(entry)
    if (!create) return folder
    const tools = path.join(folder, toolsDirName())
    const artifacts = path.join(folder, artifactsDirName())
    if (!existsSync(tools) || !existsSync(artifacts)) {
      await mkdir(tools, { recursive: true })
      await mkdir(artifacts, { recursive: true })
      scheduleSave()
    }
    return folder
  }

  function workspaceInfo(entry) {
    if (!settings.sessionFolders || !entry) return null
    // A subagent writes into its parent's workspace; it never owns a folder of
    // its own, so it must not report a workspace either.
    if (entry.origin === 'subagent') return null
    const folder = folderOf(entry)
    return {
      folder,
      shortId: workspaceIdOf(entry),
      toolsDir: path.join(folder, toolsDirName()),
      artifactsDir: path.join(folder, artifactsDirName()),
      exists: existsSync(folder),
      adopted: Boolean(entry.adoptedAt) || (entry.folder != null && pathKey(entry.cwd ?? '') === pathKey(entry.folder)),
    }
  }

  /** A session the user removed from the panel (or skipped via config). */
  function isIgnoredId(id) {
    if (asList(settings.skipSessionIds).includes(id)) return true
    return asList(index.ignoredIds).includes(id)
  }

  function shouldAdopt(entry) {
    if (!settings.sessionFolders) return false
    if (settings.autoAdoptSessions === false && entry?.wantFolder !== true) return false
    if (!entry?.id) return false
    if (entry.origin === 'subagent') return false
    if (isIgnoredId(entry.id)) return false
    // A session that was already running has a cwd its processes still rely on;
    // only sessions created after this activation move automatically. The panel
    // can still opt an older session in explicitly (wantFolder).
    const floor = Number(settings.adoptSessionsCreatedAfter) || Number(settings.activatedAt) || 0
    if (floor > 0 && Number(entry.createdAt ?? 0) < floor && entry.wantFolder !== true) return false
    return true
  }

  /**
   * Point one live Agent at its own workspace folder. The session cwd is also
   * the sandbox write boundary, so the project directory is granted back:
   * harness file tools keep reaching shared files while everything the session
   * writes has one obvious home.
   */
  async function adoptAgent(agent) {
    const id = String(agent?.id ?? '')
    if (id === '' || !settings.sessionFolders) return null
    if (adopted.has(id)) return index.sessions[id]?.folder ?? null
    let entry = index.sessions[id]
    const session = sessions()?.get?.(id)
    if (!entry) {
      const record = (await corpus()).find((candidate) => candidate.id === id)
      entry = {
        id,
        createdAt: Number(session?.header?.createdAt ?? record?.createdAt ?? Date.now()),
        cwd: session?.header?.cwd ?? record?.cwd,
        parentSession: session?.header?.parentSession ?? record?.parentSession,
        origin: session?.header?.origin ?? record?.origin,
        agentPreset: session?.header?.agentPreset ?? record?.agentPreset,
        writes: [],
        manual: [],
      }
      index.sessions[id] = entry
    }
    if (!shouldAdopt(entry)) return null
    const folder = await ensureSessionFolder(entry)
    if (!folder) return null
    const wd = ctx.get('workingDirectory', false)
    if (typeof wd?.set !== 'function') return folder
    const current = typeof wd.get === 'function' && session ? safeString(wd.get(session)) : ''
    if (current) {
      if (pathKey(current) === pathKey(folder) || isInside(folder, current)) {
        adopted.add(id)
        entry.cwd = current
        entry.folder = folder
        entry.shortId = workspaceIdOf(entry)
        entry.adoptedAt = entry.adoptedAt ?? Date.now()
        save()
        return folder
      }
    }
    try {
      await wd.set(agent, folder)
    } catch (error) {
      ctx.logger?.warn?.(`[artifact-vault] workspace switch failed for ${id}: ${error?.message ?? error}`)
      return folder
    }
    adopted.add(id)
    if (settings.keepBaseWritable !== false && session) grantBaseWritable(session, baseDirectoryFor(entry))
    entry.cwd = folder
    entry.folder = folder
    entry.shortId = workspaceIdOf(entry)
    entry.adoptedAt = Date.now()
    scheduleSave()
    return folder
  }

  function grantBaseWritable(session, base) {
    try {
      const policy = ctx.get('sandboxPolicy', false)
      if (typeof policy?.registerWritableRoot !== 'function') return
      policy.registerWritableRoot(session, base)
    } catch (error) {
      ctx.logger?.warn?.(`[artifact-vault] base grant failed: ${error?.message ?? error}`)
    }
  }

  /** Mark sessions for workspace adoption; the switch itself happens on the next step. */
  async function adopt({ sessionId = '', all = false } = {}) {
    await load()
    const targets = all || !sessionId
      ? Object.keys(index.sessions)
      : [sessionId]
    let marked = 0
    for (const id of targets) {
      const entry = index.sessions[id]
      if (!entry) continue
      if (all && rootIdOf(id) !== id) continue
      entry.wantFolder = true
      await ensureSessionFolder(entry).catch(() => null)
      marked += 1
    }
    if (marked > 0) await flushSave()
    return { marked }
  }

  /**
   * Move workspace files into the recycle bin. `area` narrows to one
   * compartment (tools first, then artifacts); without it only the session
   * workspace is touched, never the shared project directory.
   */
  async function cleanup({ sessionId = '', area = '', all = false, sessionIds = [], dry = false } = {}) {
    await load()
    const explicit = asList(sessionIds).filter((id) => typeof id === 'string' && id.trim() !== '')
    const ids = explicit.length > 0
      ? [...new Set(explicit.map((id) => rootIdOf(id)))]
      : all || !sessionId
        ? Object.keys(index.sessions).filter((id) => rootIdOf(id) === id)
        : [sessionId]
    return cleanupIds(ids, area, { dry: dry === true })
  }

  /**
   * Shared compartment cleanup for an explicit list of session roots: the one
   * loop `cleanup` and `cleanupAll` both use, so a filtered batch behaves
   * exactly like the whole-workspace pass.
   */
  async function cleanupIds(ids, area = '', { dry = false } = {}) {
    const wanted = safeString(area)
    const seen = new Set()
    let moved = 0
    let bytes = 0
    let skipped = 0
    let pinnedCount = 0
    const files = []
    for (const id of asList(ids)) {
      const entry = index.sessions[id]
      if (!entry) continue
      const workspace = workspaceInfo(entry)
      if (!workspace) continue
      const merged = aggregateOf(membersOf(id))
      for (const item of merged.values()) {
        const itemArea = folderArea(item.p, workspace.folder)
        if (wanted && itemArea !== wanted) continue
        if (!wanted && itemArea === 'outside') continue
        const key = pathKey(item.p)
        if (seen.has(key)) continue
        seen.add(key)
        const info = await stat(item.p).catch(() => null)
        if (!info?.isFile()) {
          skipped += 1
          continue
        }
        if (isPinnedPath(item.p)) {
          pinnedCount += 1
          continue
        }
        if (dry) {
          files.push({ path: item.p, size: info.size })
          moved += 1
          bytes += info.size
          continue
        }
        const trashId = randomUUID()
        try {
          const { destination } = await stageTrashEntry(trashId, item.p, path.basename(item.p))
          index.trash.unshift({
            id: trashId,
            kind: 'file',
            p: item.p,
            size: info.size,
            at: Date.now(),
            sessionId: id,
            area: itemArea,
            staged: destination,
          })
          delete index.files[key]
          moved += 1
          bytes += info.size
        } catch (error) {
          ctx.logger?.warn?.(`[artifact-vault] cleanup failed for ${item.p}: ${error?.message ?? error}`)
          skipped += 1
        }
      }
    }
    if (dry) {
      files.sort((a, b) => Number(b.size) - Number(a.size))
      return {
        dry: true,
        area: wanted || 'workspace',
        files: files.slice(0, 50),
        count: moved,
        bytes,
        pinned: pinnedCount,
      }
    }
    if (moved > 0) await flushSave()
    return { moved, bytes, skipped, pinned: pinnedCount, area: wanted || 'workspace' }
  }

  /**
   * Compartment cleanup over an explicit session selection. An empty
   * `sessionIds` keeps the old "every session workspace" semantics.
   */
  async function cleanupAll({ area = '', sessionIds = [], dry = false } = {}) {
    await load()
    const list = asList(sessionIds).filter((id) => typeof id === 'string' && id.trim() !== '')
    if (list.length === 0) return cleanup({ all: true, area, dry })
    return cleanupIds([...new Set(list.map((id) => rootIdOf(id)))], area, { dry: dry === true })
  }

  /**
   * A session that no longer exists in the store and no longer has a log was
   * deleted in DSH; only then does its whole workspace folder go to the bin.
   * Memory (the session log) is never touched here — the panel only ever moves
   * files inside a session workspace.
   *
   * With no `ids`, every indexed session is considered (the scan-time
   * reconcile and POST /reconcile). With a non-empty `ids`, only those ids are
   * considered; an id that is not currently in the deleted state (not in the
   * index, still in the corpus, or still persisted) is reported in `skipped`
   * instead of being removed.
   */
  async function reconcileDeleted({ ids } = {}) {
    await load()
    // Only the complete logical corpus can prove a session is gone; the
    // in-memory fallback lists live sessions only and would look like a
    // mass deletion.
    if (typeof ctx.get('sessionQuery', false)?.listSessions !== 'function') return { removed: [], skipped: [] }
    const persistence = ctx.get('sessionPersistence', false)
    if (typeof persistence?.stat !== 'function') return { removed: [], skipped: [] }
    const records = await corpus()
    const known = new Set(records.map((record) => record.id))
    const requested = [...new Set(asList(ids).filter((id) => typeof id === 'string' && id.trim() !== ''))]
    const explicit = requested.length > 0
    const targets = explicit ? requested : Object.keys(index.sessions)
    const removed = []
    const skipped = []
    for (const id of targets) {
      const entry = index.sessions[id]
      if (!entry || entry.error) {
        if (explicit) skipped.push(id)
        continue
      }
      if (known.has(id)) {
        if (explicit) skipped.push(id)
        continue
      }
      let stored = false
      try {
        stored = Boolean(await persistence.stat(id))
      } catch {
        stored = false
      }
      if (stored) {
        if (explicit) skipped.push(id)
        continue
      }
      if (entry.folder && existsSync(entry.folder)) {
        const trashId = randomUUID()
        try {
          const { destination } = await stageTrashEntry(trashId, entry.folder, path.basename(entry.folder))
          index.trash.unshift({
            id: trashId,
            kind: 'folder',
            p: entry.folder,
            size: asList(entry.writes).reduce((sum, write) => sum + Number(index.files[write.key]?.size ?? 0), 0),
            at: Date.now(),
            sessionId: id,
            reason: 'session-deleted',
            staged: destination,
          })
          removed.push({ id, folder: entry.folder })
        } catch (error) {
          ctx.logger?.warn?.(`[artifact-vault] folder cleanup failed for ${id}: ${error?.message ?? error}`)
          skipped.push(id)
          continue
        }
      }
      for (const write of asList(entry.writes)) delete index.files[write.key]
      delete index.sessions[id]
    }
    if (removed.length > 0) await flushSave()
    return { removed, skipped }
  }

  /**
   * Remove one session from the panel on the user's explicit request and send
   * its workspace folder to the recycle bin in one move. The DSH session
   * memory (~/.dsh/sessions) is never touched — this forgets the panel record
   * and clears the folder. A session that is still running is refused; one
   * that still exists in the DSH store is remembered in index.ignoredIds so
   * the scanner does not silently re-index it and recreate the folder (the
   * ignore lifts automatically when the session is opened in DSH again).
   */
  async function deleteSession({ id } = {}) {
    await load()
    const target = String(id ?? '').trim()
    if (!target) throw new Error('id is required')
    const rootId = rootIdOf(target)
    if (sessions()?.get?.(rootId)) throw new Error('会话仍在 DSH 中运行，请先在 DSH 中删除或结束该会话')
    const rootEntry = index.sessions[rootId]
    const members = membersOf(rootId).filter((member) => index.sessions[member])
    if (!rootEntry && members.length === 0 && !index.ignoredIds?.includes?.(rootId)) throw new Error('session not found')
    let folder = safeString(rootEntry?.folder)
    if (folder) {
      // Only a session workspace folder may be removed wholesale; anything
      // else falls back to remembering the record without touching disk.
      if (!isSessionWorkspace(path.basename(folder))) folder = ''
    }
    let trashed = false
    let trashId = null
    let bytes = 0
    const pinnedPaths = new Set()
    for (const member of members) {
      for (const manual of asList(index.sessions[member]?.manual)) {
        if (manual?.pinned === true) pinnedPaths.add(manual.key ?? pathKey(manual.p))
      }
    }
    if (folder && existsSync(folder)) {
      bytes = await dirSize(folder)
      trashId = randomUUID()
      const { destination } = await stageTrashEntry(trashId, folder, path.basename(folder))
      index.trash.unshift({
        id: trashId, kind: 'folder', p: folder, size: bytes, at: Date.now(),
        sessionId: rootId, reason: 'session-removed', staged: destination,
      })
      if (index.trash.length > 5000) index.trash.length = 5000
      trashed = true
    }
    for (const member of members) {
      const entry = index.sessions[member]
      for (const write of asList(entry?.writes)) delete index.files[write.key ?? pathKey(write.p)]
      for (const manual of asList(entry?.manual)) delete index.files[manual.key ?? pathKey(manual.p)]
      delete index.sessions[member]
    }
    index.ignoredIds = [...new Set([...asList(index.ignoredIds), rootId, ...members])]
    await flushSave()
    return { ok: true, id: rootId, folder: folder || null, trashed, trashId, bytes, pinnedCount: pinnedPaths.size }
  }

  /**
   * Delete several sessions in one request. Each id goes through
   * `deleteSession` on its own; a refusal (a session still running in DSH, a
   * missing id) is recorded as a failure and the batch keeps going. `failed`
   * is the list of `{ id, error }` failures, `results` carries every outcome.
   */
  async function deleteSessions({ ids = [] } = {}) {
    const results = []
    const failed = []
    let moved = 0
    for (const id of asList(ids)) {
      if (typeof id !== 'string') continue
      try {
        const result = await deleteSession({ id })
        moved += 1
        results.push({ ok: true, id: result.id, trashed: result.trashed })
      } catch (error) {
        const message = error?.message ?? String(error)
        failed.push({ id, error: message })
        results.push({ ok: false, id, error: message })
      }
    }
    return { moved, failed, results }
  }

  async function load() {
    if (loaded) return
    loaded = true
    const stored = await readJson(indexFile, null)
    if (stored && typeof stored === 'object' && stored.version === INDEX_VERSION) {
      index.sessions = stored.sessions && typeof stored.sessions === 'object' ? stored.sessions : {}
      index.trash = asList(stored.trash)
      index.files = stored.files && typeof stored.files === 'object' ? stored.files : {}
      index.updatedAt = Number(stored.updatedAt ?? 0)
    }
    index.ignoredIds = asList(index.ignoredIds)
    return service
  }

  function scheduleSave() {
    if (saveTimer !== null) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      void flushSave()
      // eslint-disable-next-line no-unused-vars
    }, 400)
  }

  async function flushSave() {
    if (saving) {
      // A concurrent write (e.g. trash while a save is in flight) changes the
      // index after updatedAt was stamped, so drop any cached recycle-bin view.
      trashCache = null
      return saving
    }
    index.updatedAt = Date.now()
    trashCache = null
    saving = (async () => {
      try {
        await writeJsonAtomic(indexFile, {
          version: INDEX_VERSION,
          updatedAt: index.updatedAt,
          sessions: index.sessions,
          trash: index.trash,
          files: index.files,
          ignoredIds: asList(index.ignoredIds),
        })
      } catch (error) {
        ctx.logger?.warn?.(`[artifact-vault] save failed: ${error?.message ?? error}`)
      } finally {
        saving = null
      }
    })()
    return saving
  }

  function save() {
    scheduleSave()
    return Promise.resolve()
  }

  function sessions() {
    try {
      return ctx.get('sessions', false)
    } catch {
      return undefined
    }
  }

  /** Cheap (no log read) corpus of every known session, newest first. */
  async function corpus() {
    const query = ctx.get('sessionQuery', false)
    if (typeof query?.listSessions === 'function') {
      try {
        const records = await query.listSessions()
        return asList(records).map((record) => ({
          id: String(record?.header?.id ?? record?.id ?? ''),
          createdAt: Number(record?.header?.createdAt ?? record?.createdAt ?? 0),
          cwd: record?.header?.cwd ?? record?.cwd,
          parentSession: record?.header?.parentSession ?? record?.parentSession,
          origin: record?.header?.origin ?? record?.origin,
          agentPreset: record?.header?.agentPreset ?? record?.agentPreset,
          live: Boolean(record?.live),
          persisted: Boolean(record?.persisted),
        })).filter((record) => record.id !== '')
      } catch (error) {
        ctx.logger?.warn?.(`[artifact-vault] listSessions failed: ${error?.message ?? error}`)
      }
    }
    const store = sessions()
    if (typeof store?.list === 'function') {
      try {
        return store.list().map((session) => ({
          id: String(session?.header?.id ?? session?.id ?? ''),
          createdAt: Number(session?.header?.createdAt ?? 0),
          cwd: session?.header?.cwd,
          parentSession: session?.header?.parentSession,
          origin: session?.header?.origin,
          agentPreset: session?.header?.agentPreset,
          live: true,
          persisted: true,
        })).filter((record) => record.id !== '')
      } catch {
        /* fall through */
      }
    }
    const persistence = ctx.get('sessionPersistence', false)
    if (typeof persistence?.list === 'function') {
      try {
        return (await persistence.list()).map((snapshot) => ({
          id: String(snapshot?.header?.id ?? ''),
          createdAt: Number(snapshot?.header?.createdAt ?? 0),
          cwd: snapshot?.header?.cwd,
          parentSession: snapshot?.header?.parentSession,
          origin: snapshot?.header?.origin,
          agentPreset: snapshot?.header?.agentPreset,
          live: false,
          persisted: true,
        })).filter((record) => record.id !== '')
      } catch {
        /* fall through */
      }
    }
    return []
  }

  /** True when corpus() can list every session, not just the live ones. */
  function hasCompleteCorpus() {
    if (typeof ctx.get('sessionQuery', false)?.listSessions === 'function') return true
    const persistence = ctx.get('sessionPersistence', false)
    return typeof persistence?.list === 'function'
  }

  /**
   * DSH existence status for an indexed session:
   * - 'live': the session is running in memory;
   * - 'deleted': absent from the complete corpus and not persisted (with no
   *   stat() at all, the corpus alone decides);
   * - 'existing': still known to DSH, just not running.
   * A subagent follows its parent's status when the parent is indexed instead
   * of being stat'ed on its own. `known` is the corpus id set and `statCache`
   * memoizes persistence.stat() across the rows of one overview.
   */
  async function dshStatusOf(id, known, statCache) {
    let current = id
    const seen = new Set()
    for (let depth = 0; depth < 32; depth += 1) {
      if (sessions()?.get?.(current)) return 'live'
      const entry = index.sessions[current]
      const parent = safeString(entry?.parentSession)
      if (!parent || parent === current || seen.has(parent) || !index.sessions[parent]) break
      seen.add(parent)
      current = parent
    }
    if (!hasCompleteCorpus()) return 'existing'
    if (known.has(current)) return 'existing'
    const persistence = ctx.get('sessionPersistence', false)
    if (typeof persistence?.stat !== 'function') return 'deleted'
    let stored = false
    if (statCache?.has?.(current)) {
      stored = statCache.get(current)
    } else {
      try {
        stored = Boolean(await persistence.stat(current))
      } catch {
        stored = false
      }
      statCache?.set?.(current, stored)
    }
    return stored ? 'existing' : 'deleted'
  }

  /** revision map id → {revision, eventCount, sizeBytes} without reading logs. */
  async function revisionMap() {
    const map = new Map()
    const persistence = ctx.get('sessionPersistence', false)
    if (typeof persistence?.list !== 'function') return map
    try {
      for (const snapshot of await persistence.list()) {
        const id = String(snapshot?.header?.id ?? '')
        if (id === '') continue
        map.set(id, {
          revision: typeof snapshot?.revision === 'string' ? snapshot.revision : String(snapshot?.revision ?? ''),
          eventCount: Number(snapshot?.eventCount ?? 0),
          sizeBytes: Number(snapshot?.sizeBytes ?? 0),
        })
      }
    } catch {
      /* revisions are an optimization */
    }
    return map
  }

  /** Full replay-validated log for one session, via whichever service exists. */
  async function readSessionLog(id) {
    const query = ctx.get('sessionQuery', false)
    if (typeof query?.readSession === 'function') {
      const snapshot = await query.readSession(id)
      if (snapshot && Array.isArray(snapshot.events)) return { header: snapshot.session, events: snapshot.events }
    }
    const persistence = ctx.get('sessionPersistence', false)
    if (typeof persistence?.open === 'function') {
      const handle = await persistence.open(id, 'read')
      try {
        const result = await handle.read()
        return { header: handle.header, events: asList(result?.events) }
      } finally {
        await handle.close?.().catch?.(() => {})
      }
    }
    const store = sessions()
    const live = store?.get?.(id)
    if (live) return { header: live.header, events: asList(live.ownEvents?.()) }
    throw new Error(`session ${id} is not readable`)
  }

  function isIgnoredPath(absPath) {
    if (isInside(dataDir, absPath)) return true
    if (isTrashStaging(absPath)) return true
    const normalized = absPath.split(path.sep).join('/')
    if (normalized.includes('/.artifact-vault/')) return true
    // Filesystem bookkeeping is never an artifact, whichever OS wrote it.
    if (JUNK_FILE_NAMES.has(path.basename(absPath).toLowerCase())) return true
    // `ignoreDirs` is a walking heuristic for the untracked scan: a path a
    // session actually wrote stays visible even inside build/ or dist/, because
    // the attribution came from the log, not from guessing directories.
    return false
  }

  /** Resolve a tool-provided path against the session cwd. */
  function resolveCandidate(raw, cwd) {
    let text = String(raw ?? '').trim()
    if (text === '') return undefined
    text = text.replace(/^["'`](.*)["'`]$/su, '$1').trim()
    if (text === '' || /[\r\n]/u.test(text)) return undefined
    // Code punctuation means the token came out of a script, not a path argument.
    if (/[{};|`]/u.test(text)) return undefined
    if (/^(?:https?|data|file):/iu.test(text)) return undefined
    text = expandUser(text, home)
    let abs
    try {
      abs = path.isAbsolute(text) ? path.normalize(text) : path.resolve(cwd ?? process.cwd(), text)
    } catch {
      return undefined
    }
    if (abs.length > 1024) return undefined
    return abs
  }

  /**
   * The durable title is the last `session/title` record in the log. A fresh
   * session has none until the title provider runs, so its opening user message
   * is the readable fallback — never the id.
   */
  function titleFromEvents(events) {
    let titled = null
    for (const event of events) {
      if (event?.type !== 'session/title') continue
      const text = safeString(event?.data?.title).trim()
      if (text !== '') titled = text
    }
    if (titled) return titled
    for (const event of events) {
      if (event?.type !== 'user/message') continue
      const content = event?.data?.message?.content
      const text = typeof content === 'string'
        ? content
        : asList(content).map((block) => (block?.type === 'text' ? safeString(block.text) : '')).join(' ')
      const cleaned = text.replace(/\s+/gu, ' ').trim()
      if (cleaned !== '') return clip(cleaned, 40)
    }
    return null
  }

  async function scanOne(record) {
    // A session the user removed from the panel stays removed — unless it is
    // open in DSH again, in which case the ignore lifts and tracking resumes.
    if (isIgnoredId(record.id)) {
      if (sessions()?.get?.(record.id)) {
        index.ignoredIds = asList(index.ignoredIds).filter((item) => item !== record.id)
        save()
      } else {
        return
      }
    }
    const existing = index.sessions[record.id]
    const manual = asList(existing?.manual)
    const title = existing?.title ?? null
    let header = null
    let events = []
    try {
      const log = await readSessionLog(record.id)
      header = log.header
      events = log.events
    } catch (error) {
      index.sessions[record.id] = {
        ...(existing ?? {}),
        id: record.id,
        createdAt: record.createdAt,
        cwd: record.cwd,
        parentSession: record.parentSession,
        origin: record.origin,
        agentPreset: record.agentPreset,
        title,
        manual,
        scannedAt: Date.now(),
        revision: null,
        error: clip(error?.message ?? String(error), 200),
        writes: asList(existing?.writes),
      }
      save()
      return
    }
    // A session that moved into its workspace keeps writing relative paths, but
    // its header still reports the directory it started in. The authoritative
    // value is the live working directory; for a finished session the folder it
    // was adopted into is what its relative paths referred to.
    let cwd = header?.cwd ?? record.cwd ?? process.cwd()
    const liveSession = sessions()?.get?.(record.id)
    if (liveSession) {
      const wd = ctx.get('workingDirectory', false)
      try {
        const current = typeof wd?.get === 'function' ? wd.get(liveSession) : ''
        if (typeof current === 'string' && current !== '') cwd = current
      } catch {
        // Keep the header value when the session service cannot answer.
      }
    } else if (existing?.adoptedAt && existing?.folder) {
      cwd = existing.folder
    }
    const failedCalls = new Set()
    let turns = 0
    let lastTime = Number(header?.createdAt ?? 0)
    for (const event of events) {
      if (event?.type === 'turn/start') turns += 1
      if (event?.type === 'tool/result') {
        const callId = event?.data?.message?.toolCallId
        if (callId && (event?.data?.error !== undefined || event?.data?.message?.isError === true)) failedCalls.add(String(callId))
      }
      const time = Number(event?.time ?? 0)
      if (time > lastTime) lastTime = time
    }

    /** @type {Map<string, any>} */
    const aggregate = new Map()
    for (const event of events) {
      if (event?.type !== 'tool/call') continue
      const callId = String(event?.data?.callId ?? '')
      if (callId !== '' && failedCalls.has(callId)) continue
      const toolName = String(event?.data?.name ?? '')
      const candidates = extractToolPaths({ name: toolName, arguments: event?.data?.arguments }, { cwd, home })
      for (const candidate of candidates) {
        const abs = resolveCandidate(candidate.raw, cwd)
        if (!abs || isIgnoredPath(abs)) continue
        const key = pathKey(abs)
        const previous = aggregate.get(key)
        if (previous) {
          previous.lastTime = Math.max(previous.lastTime, Number(event?.time ?? 0))
          previous.count += 1
          if (candidate.declared) {
            previous.declared = true
            previous.label = candidate.label ?? previous.label
          }
          if (candidate.conf === 'high') previous.conf = 'high'
          continue
        }
        aggregate.set(key, {
          p: abs,
          key,
          firstTime: Number(event?.time ?? 0),
          lastTime: Number(event?.time ?? 0),
          count: 1,
          tool: toolName,
          conf: candidate.conf,
          declared: Boolean(candidate.declared),
          label: candidate.label,
        })
      }
    }

    // A path that no longer exists and carries no artifact extension is noise
    // (failed writes, mktemp probes); everything else stays visible as "missing".
    const writes = []
    for (const entry of aggregate.values()) {
      const exists = await stat(entry.p).then((s) => s.isFile()).catch(() => false)
      // A vanished path is a real deletion only when the log was explicit about
      // writing it; shell guesses would otherwise flood the list with paths that
      // never existed.
      if (!exists && !(entry.conf === 'high' || entry.declared)) continue
      writes.push({ ...entry, exists })
    }
    writes.sort((a, b) => a.firstTime - b.firstTime)

    index.sessions[record.id] = {
      id: record.id,
      createdAt: record.createdAt,
      cwd,
      parentSession: record.parentSession ?? header?.parentSession,
      origin: record.origin ?? header?.origin,
      agentPreset: record.agentPreset ?? header?.agentPreset,
      title: titleFromEvents(events) ?? title,
      revision: null,
      scannedAt: Date.now(),
      eventCount: events.length,
      turns,
      lastTime,
      writes,
      manual,
      // Workspace adoption is state about the session, not something the log can
      // reproduce; a rescan must not forget the folder it was moved into.
      folder: existing?.folder ?? null,
      shortId: existing?.shortId ?? null,
      adoptedAt: existing?.adoptedAt ?? null,
      wantFolder: existing?.wantFolder === true,
    }
    save()
    // Indexing a session creates its workspace even before any agent runs in it,
    // so the id in the panel always resolves to a real folder on disk.
    // Subagents share their parent's workspace and are never adopted into their
    // own folder, so indexing one must not create an empty shell for it.
    if (settings.sessionFolders && index.sessions[record.id].origin !== 'subagent') {
      try {
        await ensureSessionFolder(index.sessions[record.id])
      } catch (error) {
        ctx.logger?.warn?.(`[artifact-vault] workspace folder failed for ${record.id}: ${error?.message ?? error}`)
      }
    }
  }

  /**
   * The stat cache is keyed by every path ever resolved, including shell tokens
   * that turned out not to be artifacts. Keeping it aligned with the writes the
   * index still references bounds the file and lets stale guesses disappear.
   */
  function pruneFilesCache() {
    const referenced = new Set()
    for (const entry of Object.values(index.sessions)) {
      for (const write of entry.writes ?? []) referenced.add(write.key)
      for (const manual of entry.manual ?? []) referenced.add(manual.key)
    }
    for (const key of Object.keys(index.files)) {
      if (!referenced.has(key)) delete index.files[key]
    }
  }

  async function scanNow({ max = settings.maxScanPerBatch, force = false, budgetMs = 20000 } = {}) {
    if (scanning) return scanning
    scanning = (async () => {
      await load()
      const records = await corpus()
      const revisions = await revisionMap()
      const cachedTitles = index.sessions
      const candidates = records
        .map((record) => ({ ...record, writeTime: Number(cachedTitles[record.id]?.lastTime ?? record.createdAt) }))
        .sort(newestFirst)
      const todo = candidates.filter((record) => {
        if (isIgnoredId(record.id) && !sessions()?.get?.(record.id)) return false
        const cached = index.sessions[record.id]
        if (!cached) return true
        if (force) return true
        const revision = revisions.get(record.id)
        if (revision && cached.revision && revision.revision === cached.revision) return false
        if (revision && cached.revision && revision.revision !== cached.revision) return true
        return Date.now() - Number(cached.scannedAt ?? 0) > 10 * 60_000
      })
      const started = Date.now()
      let scanned = 0
      for (const record of todo) {
        if (scanned >= max) break
        if (scanned > 0 && Date.now() - started > budgetMs) break
        await scanOne(record)
        const revision = revisions.get(record.id)
        if (revision && index.sessions[record.id]) index.sessions[record.id].revision = revision.revision
        if (revision && index.sessions[record.id]) {
          index.sessions[record.id].logBytes = revision.sizeBytes
          index.sessions[record.id].logEvents = revision.eventCount
        }
        scanned += 1
      }
      pruneFilesCache()
      // Deleting a session in DSH does not move its workspace automatically:
      // the panel keeps showing it (dsh === 'deleted') until the user asks via
      // /reconcile or /session-reconcile-many. Opt into the old automatic
      // cleanup with reconcileDeletedOnScan: true.
      if (settings.sessionFolders && settings.reconcileDeletedOnScan === true) {
        try {
          await reconcileDeleted()
        } catch (error) {
          ctx.logger?.warn?.(`[artifact-vault] reconcile failed: ${error?.message ?? error}`)
        }
      }
      // Old versions created an empty workspace shell for every subagent they
      // indexed. Sweep those shells away so a scan after an upgrade cleans up.
      try {
        await pruneSubagentFolders()
      } catch (error) {
        ctx.logger?.warn?.(`[artifact-vault] subagent prune failed: ${error?.message ?? error}`)
      }
      await flushSave()
      return { scanned, remaining: Math.max(0, todo.length - scanned), pending: todo.length, total: records.length }
    })().finally(() => {
      scanning = null
    })
    return scanning
  }

  /**
   * Remove the empty workspace shells older versions created for subagent
   * sessions. A shell holds nothing but an empty `tools/` + `artifacts/` pair
   * (or is itself empty); a subagent folder that still carries any file is
   * kept and reported. Returns the count removed and the ids kept.
   */
  async function pruneSubagentFolders() {
    await load()
    let removed = 0
    const kept = []
    for (const [id, entry] of Object.entries(index.sessions)) {
      if (entry?.origin !== 'subagent') continue
      const folder = safeString(entry.folder)
      if (!folder || !existsSync(folder)) continue
      let shell = false
      try {
        const children = await readdir(folder, { withFileTypes: true })
        if (children.length === 0) {
          shell = true
        } else {
          const compartments = new Set([toolsDirName(), artifactsDirName()])
          if (children.every((child) => child.isDirectory() && compartments.has(child.name))) {
            let empty = true
            for (const child of children) {
              const inside = await readdir(path.join(folder, child.name))
              if (inside.length > 0) {
                empty = false
                break
              }
            }
            shell = empty
          }
        }
      } catch {
        shell = false
      }
      if (!shell) {
        kept.push(id)
        continue
      }
      try {
        await rm(folder, { recursive: true, force: true })
        entry.folder = null
        entry.shortId = null
        removed += 1
      } catch (error) {
        ctx.logger?.warn?.(`[artifact-vault] subagent folder prune failed for ${id}: ${error?.message ?? error}`)
        kept.push(id)
      }
    }
    await flushSave()
    return { removed, kept }
  }

  /** Refresh cached size/mtime for the given paths, at most once every 5 minutes. */
  function touchStats(paths, { force = false } = {}) {
    const now = Date.now()
    const pending = []
    for (const abs of paths) {
      const key = pathKey(abs)
      const cached = index.files[key]
      if (!force && cached && now - Number(cached.at ?? 0) < 5 * 60_000) continue
      pending.push({ abs, key })
    }
    if (pending.length === 0) return Promise.resolve(0)
    if (refreshing) return refreshing
    refreshing = (async () => {
      let updated = 0
      for (const { abs, key } of pending) {
        try {
          const info = await stat(abs)
          index.files[key] = { size: info.size, mtimeMs: info.mtimeMs, at: now, existing: info.isFile() }
          updated += 1
        } catch {
          index.files[key] = { size: 0, mtimeMs: 0, at: now, existing: false }
        }
      }
      if (updated > 0) save()
      return updated
    })().finally(() => {
      refreshing = null
    })
    return refreshing
  }

  function statOf(abs) {
    const cached = index.files[pathKey(abs)]
    if (!cached) return { size: 0, mtimeMs: 0, known: false, existing: true }
    return { size: Number(cached.size ?? 0), mtimeMs: Number(cached.mtimeMs ?? 0), known: true, existing: cached.existing !== false }
  }

  function rootIdOf(id) {
    let current = id
    const seen = new Set()
    for (let depth = 0; depth < 32; depth += 1) {
      const entry = index.sessions[current]
      if (!entry) return current
      const parent = entry.parentSession
      if (!parent || seen.has(parent)) return current
      seen.add(parent)
      current = parent
    }
    return current
  }

  function membersOf(id) {
    if (!settings.includeSubagents) return [id]
    const root = rootIdOf(id)
    const members = [root]
    for (const [candidateId, entry] of Object.entries(index.sessions)) {
      if (candidateId === root) continue
      if (rootIdOf(candidateId) === root) members.push(candidateId)
    }
    return members
  }

  /** Merge writes from a session and its subagent descendants by path. */
  function aggregateOf(ids) {
    const merged = new Map()
    for (const id of ids) {
      const entry = index.sessions[id]
      if (!entry) continue
      for (const write of asList(entry.writes)) {
        const key = write.key ?? pathKey(write.p)
        const previous = merged.get(key)
        if (previous) {
          previous.sessions.add(id)
          previous.firstTime = Math.min(previous.firstTime, Number(write.firstTime ?? 0))
          previous.lastTime = Math.max(previous.lastTime, Number(write.lastTime ?? 0))
          previous.count += Number(write.count ?? 1)
          if (write.declared) {
            previous.declared = true
            previous.label = write.label ?? previous.label
          }
          if (write.conf === 'high') previous.conf = 'high'
          continue
        }
        merged.set(key, {
          p: write.p,
          key,
          firstTime: Number(write.firstTime ?? 0),
          lastTime: Number(write.lastTime ?? 0),
          count: Number(write.count ?? 1),
          tool: write.tool,
          conf: write.conf ?? 'high',
          declared: Boolean(write.declared),
          label: write.label,
          pinned: false,
          sessions: new Set([id]),
        })
      }
      for (const manual of asList(entry.manual)) {
        const key = manual.key ?? pathKey(manual.p)
        merged.set(key, {
          p: manual.p,
          key,
          firstTime: Number(manual.at ?? 0),
          lastTime: Number(manual.at ?? 0),
          count: 1,
          tool: 'manual',
          conf: 'high',
          declared: true,
          label: manual.label,
          manual: true,
          pinned: Boolean(manual.pinned),
          sessions: new Set([id]),
        })
      }
    }
    return merged
  }

  /** Path keys pinned by any session's manual (declared) artifact entry. */
  function pinnedPathSet() {
    const pinned = new Set()
    for (const entry of Object.values(index.sessions)) {
      for (const manual of asList(entry?.manual)) {
        if (manual?.pinned === true) pinned.add(manual.key ?? pathKey(manual.p))
      }
    }
    return pinned
  }

  /** True when ANY session's manual entry marks this path as pinned. */
  function isPinnedPath(abs) {
    const key = pathKey(abs)
    for (const entry of Object.values(index.sessions)) {
      for (const manual of asList(entry?.manual)) {
        if (manual?.pinned === true && (manual.key ?? pathKey(manual.p)) === key) return true
      }
    }
    return false
  }

  function rootsForScan() {
    const configured = asList(settings.roots).filter((root) => typeof root === 'string' && root.trim() !== '')
    if (configured.length > 0) return configured.map((root) => path.resolve(expandUser(root, home)))
    const roots = new Set()
    for (const [id, entry] of Object.entries(index.sessions)) {
      if (rootIdOf(id) !== id) continue
      if (entry.cwd && !isInside(dataDir, entry.cwd)) roots.add(path.resolve(entry.cwd))
    }
    return [...roots]
  }

  async function overview({ fresh = false } = {}) {
    await load()
    const records = await corpus()
    const known = new Set(records.map((record) => record.id))
    const statCache = new Map()
    const roots = rootsForScan()
    const allPaths = new Set()
    const rows = []
    for (const [id, entry] of Object.entries(index.sessions)) {
      if (rootIdOf(id) !== id) continue
      const members = membersOf(id)
      const merged = aggregateOf(members)
      for (const item of merged.values()) allPaths.add(item.p)
      rows.push({ id, entry, merged, members })
    }
    if (fresh) await touchStats([...allPaths], { force: true })
    else void touchStats([...allPaths])

    const sessionsOut = (await Promise.all(rows.map(async ({ id, entry, merged, members }) => {
      const workspace = workspaceInfo(entry)
      const areas = {
        tools: { count: 0, bytes: 0 },
        artifacts: { count: 0, bytes: 0 },
        loose: { count: 0, bytes: 0 },
        outside: { count: 0, bytes: 0 },
      }
      let bytes = 0
      let missing = 0
      let declared = 0
      for (const item of merged.values()) {
        const info = statOf(item.p)
        bytes += info.size
        if (info.known && info.existing === false) missing += 1
        if (item.declared) declared += 1
        const area = workspace ? folderArea(item.p, workspace.folder) : 'outside'
        const bucket = areas[area] ?? areas.outside
        bucket.count += 1
        bucket.bytes += info.size
      }
      const dsh = await dshStatusOf(id, known, statCache)
      return {
        id,
        shortId: workspace?.shortId ?? null,
        folder: workspace?.folder ?? null,
        workspace,
        areas,
        title: entry.title ?? null,
        createdAt: Number(entry.createdAt ?? 0),
        lastActivity: Number(entry.lastTime ?? entry.scannedAt ?? entry.createdAt ?? 0),
        cwd: entry.cwd ?? null,
        agentPreset: entry.agentPreset ?? null,
        artifacts: merged.size,
        bytes,
        missing,
        declared,
        subagents: Math.max(0, members.length - 1),
        logBytes: Number(entry.logBytes ?? 0),
        live: Boolean(sessions()?.get?.(id)),
        dsh,
        scannedAt: Number(entry.scannedAt ?? 0),
        error: entry.error ?? null,
      }
    }))).sort((a, b) => b.lastActivity - a.lastActivity)

    const totals = sessionsOut.reduce((acc, row) => {
      acc.sessions += 1
      acc.artifacts += row.artifacts
      acc.bytes += row.bytes
      acc.missing += row.missing
      acc.declared += row.declared
      acc.toolsBytes += row.areas.tools.bytes
      acc.artifactsBytes += row.areas.artifacts.bytes
      acc.looseBytes += row.areas.loose.bytes
      if (row.dsh === 'deleted') {
        acc.deletedSessions += 1
        acc.deletedBytes += row.bytes
      }
      return acc
    }, { sessions: 0, artifacts: 0, bytes: 0, missing: 0, declared: 0, toolsBytes: 0, artifactsBytes: 0, looseBytes: 0, deletedSessions: 0, deletedBytes: 0 })
    totals.trashBytes = index.trash.reduce((sum, item) => sum + Number(item.size ?? 0), 0)
    totals.trashCount = index.trash.length

    return {
      roots,
      sessions: sessionsOut,
      totals,
      trash: index.trash.slice(0, 200).map((item) => ({
        id: item.id,
        kind: item.kind ?? 'file',
        path: item.p,
        display: displayName(item.p, roots),
        size: Number(item.size ?? 0),
        at: Number(item.at ?? 0),
        sessionId: item.sessionId ?? null,
        area: item.area ?? null,
        reason: item.reason ?? null,
        staged: item.staged ?? null,
      })),
      indexUpdatedAt: index.updatedAt,
      scanning: Boolean(scanning),
    }
  }

  async function sessionDetail(id, { fresh = false } = {}) {
    await load()
    let entry = index.sessions[id]
    if (!entry) {
      const record = (await corpus()).find((candidate) => candidate.id === id)
      if (!record) return undefined
      await scanOne(record)
      entry = index.sessions[id]
      if (!entry) return undefined
    }
    if (!entry.title) {
      try {
        const query = ctx.get('sessionQuery', false)
        if (typeof query?.readTitle === 'function') {
          const snapshot = await query.readTitle(id)
          // SessionTitleSnapshot.title is the string itself.
          if (typeof snapshot?.title === 'string' && snapshot.title.trim() !== '') {
            entry.title = snapshot.title.trim()
            save()
          }
        }
      } catch {
        /* title is cosmetic */
      }
    }
    const workspace = workspaceInfo(entry)
    const known = new Set((await corpus()).map((record) => record.id))
    const dsh = await dshStatusOf(id, known, new Map())
    const areas = {
      tools: { count: 0, bytes: 0 },
      artifacts: { count: 0, bytes: 0 },
      loose: { count: 0, bytes: 0 },
      outside: { count: 0, bytes: 0 },
    }
    const members = membersOf(id)
    const merged = aggregateOf(members)
    const roots = rootsForScan()
    const pinnedKeys = pinnedPathSet()
    if (fresh) await touchStats([...merged.values()].map((item) => item.p), { force: true })
    else void touchStats([...merged.values()].map((item) => item.p))

    const groups = new Map()
    for (const item of merged.values()) {
      const groupKey = groupKeyOf(item.p)
      const info = statOf(item.p)
      const area = workspace ? folderArea(item.p, workspace.folder) : 'outside'
      const areaBucket = areas[area] ?? areas.outside
      areaBucket.count += 1
      areaBucket.bytes += info.size
      const lastActivity = Number(entry.lastTime ?? 0)
      const status = []
      if (info.known && info.existing === false) status.push('missing')
      else if (info.mtimeMs > 0 && lastActivity > 0 && info.mtimeMs > lastActivity + 3000) status.push('modified')
      if (item.declared) status.push('declared')
      if (item.manual) status.push('manual')
      if (item.conf === 'low') status.push('inferred')
      const pinned = pinnedKeys.has(pathKey(item.p))
      if (pinned) status.push('pinned')
      const version = {
        path: item.p,
        display: displayName(item.p, roots),
        name: path.basename(item.p),
        area,
        size: info.size,
        mtimeMs: info.mtimeMs,
        exists: info.existing !== false,
        known: info.known,
        time: item.lastTime,
        firstTime: item.firstTime,
        tool: item.tool,
        conf: item.conf,
        declared: item.declared,
        pinned,
        label: item.label ?? null,
        writtenBy: [...item.sessions],
        status,
      }
      const bucket = groups.get(groupKey)
      if (bucket) bucket.versions.push(version)
      else {
        groups.set(groupKey, {
          key: groupKey,
          name: path.basename(item.p, path.extname(item.p)),
          ext: extOf(item.p),
          kind: kindOf(item.p),
          dir: path.dirname(item.p),
          area,
          versions: [version],
          declared: false,
          label: null,
        })
      }
      const group = groups.get(groupKey)
      if (item.declared) {
        group.declared = true
        group.label = item.label ?? group.label
      }
    }

    const list = [...groups.values()].map((group) => {
      group.versions.sort((a, b) => a.firstTime - b.firstTime || a.mtimeMs - b.mtimeMs)
      group.versions = group.versions.map((version, position) => ({ ...version, version: position + 1 }))
      group.bytes = group.versions.reduce((sum, version) => sum + Number(version.size ?? 0), 0)
      group.latest = group.versions[group.versions.length - 1]
      group.lastTime = group.latest?.time ?? 0
      return group
    }).sort((a, b) => Number(b.lastTime) - Number(a.lastTime))

    return {
      session: {
        id,
        shortId: workspace?.shortId ?? null,
        folder: workspace?.folder ?? null,
        workspace,
        title: entry.title ?? null,
        createdAt: Number(entry.createdAt ?? 0),
        cwd: entry.cwd ?? null,
        agentPreset: entry.agentPreset ?? null,
        parentSession: entry.parentSession ?? null,
        subagents: Math.max(0, members.length - 1),
        turns: Number(entry.turns ?? 0),
        eventCount: Number(entry.eventCount ?? 0),
        logBytes: Number(entry.logBytes ?? 0),
        scannedAt: Number(entry.scannedAt ?? 0),
        live: Boolean(sessions()?.get?.(id)),
        dsh,
        error: entry.error ?? null,
      },
      groups: list,
      areas,
      totals: {
        groups: list.length,
        versions: list.reduce((sum, group) => sum + group.versions.length, 0),
        bytes: list.reduce((sum, group) => sum + group.bytes, 0),
        declared: list.filter((group) => group.declared).length,
      },
      roots,
    }
  }

  async function walkRoots({ includeTracked = false } = {}) {
    const roots = rootsForScan()
    const tracked = new Set()
    for (const entry of Object.values(index.sessions)) {
      for (const write of asList(entry.writes)) tracked.add(write.key ?? pathKey(write.p))
      for (const manual of asList(entry.manual)) tracked.add(manual.key ?? pathKey(manual.p))
    }
    const depthLimit = Math.max(1, Number(settings.maxUntrackedDepth ?? 4))
    const fileLimit = Math.max(100, Number(settings.maxUntrackedFiles ?? 6000))
    const ignoreDirs = new Set(asList(settings.ignoreDirs).filter(Boolean).map((dir) => String(dir).toLowerCase()))
    const files = []
    const startedAt = Date.now()
    for (const root of roots) {
      if (files.length >= fileLimit || Date.now() - startedAt > 8000) break
      const queue = [{ dir: root, depth: 0 }]
      while (queue.length > 0) {
        if (files.length >= fileLimit || Date.now() - startedAt > 8000) break
        const { dir, depth } = queue.shift()
        let entries
        try {
          entries = await readdir(dir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const dirent of entries) {
          const abs = path.join(dir, dirent.name)
          if (isIgnoredPath(abs)) continue
          if (dirent.isSymbolicLink()) continue
          if (dirent.isDirectory()) {
            if (depth + 1 <= depthLimit && !ignoreDirs.has(dirent.name.toLowerCase())) queue.push({ dir: abs, depth: depth + 1 })
            continue
          }
          if (!dirent.isFile()) continue
          const isTracked = tracked.has(pathKey(abs))
          if (isTracked && !includeTracked) continue
          let info
          try {
            info = await stat(abs)
          } catch {
            continue
          }
          files.push({
            path: abs,
            display: displayName(abs, roots),
            size: info.size,
            mtimeMs: info.mtimeMs,
            kind: kindOf(abs),
            ext: extOf(abs),
            root,
            depth,
            tracked: isTracked,
          })
          if (files.length >= fileLimit) break
        }
      }
    }
    return { roots, files, tracked }
  }

  async function untracked() {
    await load()
    const { roots, files } = await walkRoots()
    const groups = new Map()
    for (const file of files) {
      const relative = displayName(file.path, roots)
      const segments = relative.split('/')
      const bucketName = segments.length > 1 ? segments[0] : '（根目录散落文件）'
      // The bucket's real directory, so the UI can offer "delete this folder"
      // instead of asking the user to tick 128 rows one by one.
      const bucketDir = segments.length > 1 ? path.join(file.root, segments[0]) : file.root
      const bucket = groups.get(bucketName) ?? {
        label: bucketName,
        dir: bucketDir,
        deletable: segments.length > 1,
        files: [],
        bytes: 0,
        count: 0,
      }
      bucket.files.push(file)
      bucket.bytes += file.size
      bucket.count += 1
      groups.set(bucketName, bucket)
    }
    const list = [...groups.values()]
      .map((group) => {
        group.files.sort((a, b) => b.size - a.size)
        return group
      })
      .sort((a, b) => b.bytes - a.bytes)
    return {
      roots,
      groups: list,
      totals: {
        files: files.length,
        bytes: files.reduce((sum, file) => sum + file.size, 0),
        groups: list.length,
      },
    }
  }

  /**
   * Trash many paths in one call — the untracked view's checkbox selection.
   * Each item goes through the same per-path staging as `trash`, so a partial
   * failure leaves the successful ones recyclable instead of losing the batch.
   */
  async function trashMany({ paths = [], sessionId } = {}) {
    await load()
    const results = []
    let moved = 0
    let bytes = 0
    for (const rawPath of asList(paths).slice(0, 5000)) {
      const abs = path.resolve(String(rawPath ?? ''))
      if (isPinnedPath(abs)) {
        results.push({ path: rawPath, ok: false, error: '已锁定' })
        continue
      }
      try {
        const result = await trash({ path: rawPath, sessionId })
        const entry = index.trash.find((item) => item.id === result.id)
        moved += 1
        bytes += Number(entry?.size ?? 0)
        results.push({ path: rawPath, ok: true, id: result.id })
      } catch (error) {
        const message = error?.message ?? String(error)
        results.push({ path: rawPath, ok: false, error: message === '该产物已锁定，请先解除锁定' ? '已锁定' : message })
      }
    }
    return { moved, bytes, failed: results.filter((item) => !item.ok).length, results }
  }

  async function hashFile(abs) {
    const key = pathKey(abs)
    const cached = index.files[key]
    const info = await stat(abs)
    if (cached?.hash && cached.hashMtimeMs === info.mtimeMs && cached.hashSize === info.size) return cached.hash
    const digest = await new Promise((resolve, reject) => {
      const hash = createHash('sha256')
      const stream = createReadStream(abs)
      stream.on('data', (chunk) => hash.update(chunk))
      stream.on('error', reject)
      stream.on('end', () => resolve(hash.digest('hex')))
    })
    index.files[key] = { ...(index.files[key] ?? {}), size: info.size, mtimeMs: info.mtimeMs, at: Date.now(), existing: true, hash: digest, hashMtimeMs: info.mtimeMs, hashSize: info.size }
    return digest
  }

  async function duplicates({ includeUntracked = false } = {}) {
    await load()
    const candidates = new Map()
    for (const [id, entry] of Object.entries(index.sessions)) {
      for (const write of asList(entry.writes)) {
        const key = write.key ?? pathKey(write.p)
        const bucket = candidates.get(key) ?? { path: write.p, sessions: new Set() }
        bucket.sessions.add(rootIdOf(id))
        candidates.set(key, bucket)
      }
    }
    if (includeUntracked) {
      const { files } = await walkRoots()
      for (const file of files) {
        const key = pathKey(file.path)
        if (!candidates.has(key)) candidates.set(key, { path: file.path, sessions: new Set() })
      }
    }
    const bySize = new Map()
    for (const [key, entry] of candidates) {
      let info
      try {
        info = await stat(entry.path)
      } catch {
        continue
      }
      if (!info.isFile() || info.size <= 0 || info.size > Number(settings.hashMaxBytes ?? DEFAULTS.hashMaxBytes)) continue
      const bucket = bySize.get(info.size) ?? []
      bucket.push({ path: entry.path, size: info.size, sessions: [...entry.sessions], key })
      bySize.set(info.size, bucket)
    }
    const groups = []
    let hashed = 0
    // Hashing is the expensive half of this view: an untracked walk over a
    // multi-gigabyte workspace must stop early rather than stall the request.
    let budget = 512 * 1024 * 1024
    for (const bucket of bySize.values()) {
      if (bucket.length < 2) continue
      const byHash = new Map()
      for (const file of bucket) {
        if (budget <= 0 || hashed >= 4000) break
        try {
          const hash = await hashFile(file.path)
          budget -= file.size
          hashed += 1
          const list = byHash.get(hash) ?? []
          list.push(file)
          byHash.set(hash, list)
        } catch {
          /* unreadable file is not a duplicate candidate */
        }
      }
      for (const [hash, files] of byHash) {
        if (files.length < 2) continue
        groups.push({
          hash,
          size: files[0].size,
          wasted: files[0].size * (files.length - 1),
          files: files.map((file) => ({
            path: file.path,
            display: displayName(file.path, rootsForScan()),
            sessions: file.sessions,
          })),
        })
      }
    }
    groups.sort((a, b) => b.wasted - a.wasted)
    save()
    return {
      groups: groups.slice(0, 200),
      totals: {
        groups: groups.length,
        wasted: groups.reduce((sum, group) => sum + group.wasted, 0),
        hashed,
      },
    }
  }

  async function declare({ sessionId, path: rawPath, label, note, pinned }) {
    await load()
    const sessionEntry = sessionId ? index.sessions[sessionId] : undefined
    const cwd = sessionEntry?.cwd ?? process.cwd()
    const abs = resolveCandidate(rawPath, cwd)
    if (!abs) throw new Error('invalid path')
    const roots = rootsForScan()
    const tracked = [...roots].some((root) => isInside(root, abs)) || Object.values(index.sessions).some((entry) => asList(entry.writes).some((write) => write.key === pathKey(abs)))
    if (!tracked) throw new Error('path is outside the managed roots and was never produced by a session')
    const info = await stat(abs).catch(() => undefined)
    if (!info?.isFile()) throw new Error('not a regular file')
    const targetId = sessionId && index.sessions[sessionId] ? sessionId : rootIdOfForPath(abs)
    if (!targetId) throw new Error('no session to attach this artifact to')
    const entry = index.sessions[targetId] ?? (index.sessions[targetId] = {
      id: targetId,
      createdAt: 0,
      cwd,
      title: null,
      manual: [],
      writes: [],
      scannedAt: 0,
    })
    const existing = asList(entry.manual).find((item) => pathKey(item.p) === pathKey(abs))
    const pinnedValue = typeof pinned === 'boolean' ? pinned : Boolean(existing?.pinned)
    entry.manual = asList(entry.manual).filter((item) => pathKey(item.p) !== pathKey(abs))
    entry.manual.push({
      p: abs,
      key: pathKey(abs),
      at: Date.now(),
      label: safeString(label) || undefined,
      note: safeString(note) || undefined,
      pinned: pinnedValue,
    })
    await flushSave()
    return { ok: true, sessionId: targetId, path: abs }
  }

  /**
   * Pin or unpin one artifact path. The flag lives on the session's manual
   * (declared) entry so every cleanup/recycle path can consult it; a path with
   * no manual entry yet gets an empty-label one first.
   */
  async function setPinned({ sessionId, path: rawPath, pinned }) {
    await load()
    const sessionEntry = sessionId ? index.sessions[sessionId] : undefined
    const cwd = sessionEntry?.cwd ?? process.cwd()
    const abs = resolveCandidate(rawPath, cwd)
    if (!abs) throw new Error('invalid path')
    const key = pathKey(abs)
    let targetId = sessionId && index.sessions[sessionId] ? sessionId : undefined
    if (!targetId) {
      for (const [id, entry] of Object.entries(index.sessions)) {
        if (asList(entry?.manual).some((item) => (item.key ?? pathKey(item.p)) === key)) {
          targetId = id
          break
        }
      }
    }
    if (!targetId) targetId = rootIdOfForPath(abs)
    if (!targetId) {
      for (const [id, entry] of Object.entries(index.sessions)) {
        const workspace = workspaceInfo(entry)
        if (workspace && isInside(workspace.folder, abs)) {
          targetId = id
          break
        }
      }
    }
    if (!targetId) throw new Error('no session to attach this artifact to')
    const entry = index.sessions[targetId] ?? (index.sessions[targetId] = {
      id: targetId,
      createdAt: 0,
      cwd,
      title: null,
      manual: [],
      writes: [],
      scannedAt: 0,
    })
    entry.manual = asList(entry.manual)
    let manual = entry.manual.find((item) => (item.key ?? pathKey(item.p)) === key)
    if (!manual) {
      manual = { p: abs, key, at: Date.now(), label: undefined, note: undefined }
      entry.manual.push(manual)
    }
    manual.pinned = pinned === true
    await flushSave()
    return { ok: true, sessionId: targetId, path: abs, pinned: manual.pinned }
  }

  function rootIdOfForPath(abs) {
    const key = pathKey(abs)
    for (const [id, entry] of Object.entries(index.sessions)) {
      if (asList(entry.writes).some((write) => (write.key ?? pathKey(write.p)) === key)) return rootIdOf(id)
    }
    return undefined
  }

  /**
   * F3 "open所在文件夹": reveal a managed file in the OS file manager. The
   * path must stay inside the managed roots (assertManaged) and must exist;
   * the spawned process is fire-and-forget so the panel never waits on the
   * OS shell. execFile (never exec) keeps the path out of any shell.
   */
  async function revealPath(rawPath) {
    const abs = path.resolve(String(rawPath ?? ''))
    await assertManaged(abs)
    const info = await stat(abs).catch(() => undefined)
    if (!info) throw new Error('path does not exist')
    let child
    if (process.platform === 'win32') {
      child = execFile('explorer.exe', [`/select,${abs}`], { windowsHide: true })
    } else if (process.platform === 'darwin') {
      child = execFile('open', ['-R', abs], { windowsHide: true })
    } else {
      child = execFile('xdg-open', [path.dirname(abs)], { windowsHide: true })
    }
    // Fire-and-forget: swallow spawn errors (missing binary is not a panel
    // error) and never let the child hold the event loop open.
    child.on('error', () => {})
    child.unref?.()
    return { ok: true, path: abs }
  }

  /**
   * Where the BYTES of a trashed entry live. The manifest (index.json) stays
   * under $DSH_HOME, but a large file is staged on the SOURCE drive so that
   * `rename` is an instant metadata operation needing no extra free space.
   * A cross-drive copy used to fail with ENOSPC when an 8 GB artifact on D:
   * was trashed into a nearly-full C: home volume.
   */
  /** True when an absolute path sits inside any same-drive trash staging dir. */
  function isTrashStaging(absPath) {
    const name = safeString(settings.trashDirName) || '.dsh-artifact-vault-trash'
    return String(absPath ?? '').split(path.sep).join('/').split('/').includes(name)
  }

  function trashDirNameOf() {
    return safeString(settings.trashDirName) || '.dsh-artifact-vault-trash'
  }

  // The staging base must live OUTSIDE the source: renaming a folder into a
  // subfolder of itself fails (EPERM), and staging inside a session workspace
  // would let a later whole-session delete carry the recycle bin away with it.
  function trashBaseFor(sourceAbs) {
    if (settings.trashOnSourceDrive === false) return trashDir
    const trashName = trashDirNameOf()
    const source = path.resolve(sourceAbs)
    for (const root of rootsForScan()) {
      if (root === source) continue
      if (isSessionWorkspace(path.basename(root))) continue
      if (isInside(root, source) && !isInside(source, root)) return path.join(root, trashName)
    }
    // The source is a session workspace itself (deleteSession) or sits inside
    // one without a managed project root: stage beside the enclosing project.
    let dir = source
    if (isSessionWorkspace(path.basename(dir))) {
      return path.join(path.dirname(path.dirname(dir)), trashName)
    }
    while (true) {
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
      if (isSessionWorkspace(path.basename(dir))) {
        return path.join(path.dirname(path.dirname(dir)), trashName)
      }
    }
    // Not under any managed root or session workspace: stage on the source
    // volume itself, still a pure rename with no cross-drive copy.
    const parsed = path.parse(source)
    if (parsed.root) return path.join(parsed.root, trashName)
    return trashDir
  }

  /** Move one file/folder into the recycle bin; returns the real staged path. */
  async function stageTrashEntry(id, sourceAbs, basename) {
    const base = trashBaseFor(sourceAbs)
    const dir = path.join(base, id)
    await mkdir(dir, { recursive: true })
    const destination = path.join(dir, basename)
    try {
      await moveFile(sourceAbs, destination)
    } catch (caught) {
      // Roll back the empty staging dir so a failed move never leaves a
      // stray '.dsh-artifact-vault-trash' behind the real source.
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw caught
    }
    return { dir, destination }
  }

  /** Old entries have no `.staged`; they still live under the Home trash dir. */
  function stagedFileOf(entry) {
    if (entry?.staged) return entry.staged
    return path.join(trashDir, entry.id, path.basename(entry.p ?? ''))
  }

  function stagedDirOf(entry) {
    if (entry?.staged) return path.dirname(entry.staged)
    return path.join(trashDir, entry?.id ?? '')
  }

  /**
   * The index lives under the DSH home while the workspace can sit on another
   * drive, so a rename across devices fails with EXDEV; the copy path makes the
   * recycle bin work in both directions.
   */
  async function moveFile(from, to) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      if (error?.code !== 'EXDEV') throw error
    }
    await copyFile(from, to)
    await unlink(from)
  }

  async function assertManaged(abs) {
    const roots = rootsForScan()
    if (roots.some((root) => isInside(root, abs))) return
    const tracked = Object.values(index.sessions).some((entry) => asList(entry.writes).some((write) => (write.key ?? pathKey(write.p)) === pathKey(abs)))
    if (!tracked) throw new Error('path is outside the managed roots')
  }

  /** Recursively sum real on-disk bytes under a path (files only). */
  async function dirSize(abs) {
    let total = 0
    const stack = [abs]
    while (stack.length > 0) {
      const current = stack.pop()
      let entries
      try {
        entries = await readdir(current, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const child = path.join(current, entry.name)
        if (entry.isDirectory()) stack.push(child)
        else if (entry.isFile()) {
          const info = await stat(child).catch(() => null)
          if (info) total += info.size
        }
      }
    }
    return total
  }

  /**
   * Trash a file OR a whole folder. Folders are staged with one rename on the
   * same drive, so deleting a session's tool folder costs no extra space and
   * keeps every file restorable as one unit. `kind` marks the entry so the UI
   * can render it distinctly.
   */
  async function trash({ path: rawPath, sessionId, kind } = {}) {
    await load()
    const abs = path.resolve(String(rawPath ?? ''))
    if (!abs) throw new Error('invalid path')
    await assertManaged(abs)
    if (isInside(trashDir, abs) || isTrashStaging(abs)) throw new Error('already in the recycle bin')
    if (isPinnedPath(abs)) throw new Error('该产物已锁定，请先解除锁定')
    const info = await stat(abs).catch(() => undefined)
    if (!info) throw new Error('path does not exist')
    // Never let a user trash the session workspace root itself by accident:
    // that would remove the folder the panel uses to attribute everything.
    const isRootWorkspace = isSessionWorkspace(abs)
    const entryKind = kind === 'folder' || (info.isDirectory() && !isRootWorkspace) ? 'folder' : info.isDirectory() ? 'folder' : 'file'
    if (info.isDirectory() && isRootWorkspace) {
      // Allowed only via the explicit cleanup/reconcile paths, never the single
      // file-level trash action; keep the workspace but trash its contents.
      throw new Error('请使用“清理”按分区删除会话工作区内容，或删除整个会话')
    }
    const size = info.isDirectory() ? await dirSize(abs) : info.size
    const id = randomUUID()
    const { destination } = await stageTrashEntry(id, abs, path.basename(abs))
    index.trash.unshift({
      id, kind: entryKind, p: abs, size, mtimeMs: info.mtimeMs, at: Date.now(),
      sessionId: sessionId ?? null, staged: destination,
    })
    if (index.trash.length > 5000) index.trash.length = 5000
    if (info.isFile()) delete index.files[pathKey(abs)]
    await flushSave()
    return { ok: true, id, kind: entryKind }
  }

  /**
   * Recycle-bin listing used by the dedicated route. Each item carries its
   * real size and staged location; a missing staged file is marked so the UI
   * can show it instead of crashing the whole panel. Every item is also flagged
   * `stale` when its recycling time is older than `trashMaxAgeDays`, and the
   * payload summarises those entries so the UI can offer a bulk purge.
   */
  const trashMaxAgeDays = () => {
    const value = Number(settings.trashMaxAgeDays ?? DEFAULTS.trashMaxAgeDays)
    return Number.isFinite(value) && value >= 0 ? value : DEFAULTS.trashMaxAgeDays
  }
  const trashStaleBefore = () => Date.now() - trashMaxAgeDays() * 86400000

  async function listTrash({ sort = 'at', order = 'desc' } = {}) {
    await load()
    if (
      trashCache
      && trashCache.updatedAt === index.updatedAt
      && trashCache.sort === sort
      && trashCache.order === order
    ) {
      return trashCache.payload
    }
    const before = trashStaleBefore()
    const roots = rootsForScan()
    const items = []
    for (const item of index.trash) {
      const staged = stagedFileOf(item)
      let present = false
      let actualSize = 0
      let mtime = 0
      const at = Number(item.at ?? 0)
      const stale = at < before
      try {
        const st = await stat(staged)
        present = true
        actualSize = item.kind === 'folder'
          ? (Number(item.size) > 0 ? Number(item.size) : await dirSize(staged))
          : st.size
        mtime = st.mtimeMs
      } catch {
        present = false
      }
      items.push({
        id: item.id,
        kind: item.kind ?? 'file',
        path: item.p,
        display: displayName(item.p, roots),
        size: present ? actualSize : Number(item.size ?? 0),
        mtimeMs: mtime || Number(item.mtimeMs ?? 0),
        at,
        stale,
        sessionId: item.sessionId ?? null,
        area: item.area ?? null,
        reason: item.reason ?? null,
        staged,
        present,
      })
    }
    const field = ['at', 'mtimeMs', 'size', 'display'].includes(sort) ? sort : 'at'
    const direction = order === 'asc' ? 1 : -1
    items.sort((a, b) => {
      const left = field === 'display' ? String(a[field] ?? '') : Number(a[field] ?? 0)
      const right = field === 'display' ? String(b[field] ?? '') : Number(b[field] ?? 0)
      return (left < right ? -1 : left > right ? 1 : 0) * direction
    })
    const payload = {
      items,
      totals: {
        count: items.length,
        bytes: items.reduce((sum, item) => sum + Number(item.size ?? 0), 0),
        files: items.filter((item) => item.kind === 'file').length,
        folders: items.filter((item) => item.kind === 'folder').length,
      },
      stale: {
        count: items.filter((item) => item.stale).length,
        bytes: items.filter((item) => item.stale).reduce((sum, item) => sum + Number(item.size ?? 0), 0),
        before,
        days: trashMaxAgeDays(),
      },
    }
    // Cache a deep copy so later mutations of the returned object cannot
    // corrupt the cached payload; the index itself is never touched here.
    trashCache = {
      updatedAt: index.updatedAt,
      sort,
      order,
      payload: JSON.parse(JSON.stringify(payload)),
    }
    return payload
  }

  async function restore({ id }) {
    const entry = index.trash.find((item) => item.id === id)
    if (!entry) throw new Error('trash entry not found')
    const source = stagedFileOf(entry)
    if (!existsSync(source)) throw new Error('回收项文件已丢失，无法还原')
    const exists = await stat(entry.p).then(() => true).catch(() => false)
    if (exists) throw new Error('original path already exists')
    await mkdir(path.dirname(entry.p), { recursive: true })
    await moveFile(source, entry.p)
    index.trash = index.trash.filter((item) => item.id !== id)
    await rm(stagedDirOf(entry), { recursive: true, force: true }).catch(() => {})
    await flushSave()
    return { ok: true, path: entry.p, kind: entry.kind ?? 'file' }
  }

  async function purge({ id } = {}) {
    if (id) {
      const entry = index.trash.find((item) => item.id === id)
      if (!entry) throw new Error('trash entry not found')
      await rm(stagedDirOf(entry), { recursive: true, force: true })
      index.trash = index.trash.filter((item) => item.id !== id)
    } else {
      for (const entry of index.trash) {
        await rm(stagedDirOf(entry), { recursive: true, force: true }).catch(() => {})
      }
      index.trash = []
    }
    await flushSave()
    return { ok: true, remaining: index.trash.length }
  }

  /**
   * Bulk-purge every recycle-bin entry older than `trashMaxAgeDays`. This is
   * strictly opt-in: the listing only flags stale items, nothing is deleted on
   * a timer. Reuses the single-entry `purge` so the staged bytes are removed and
   * the manifest stays consistent.
   */
  async function purgeStale() {
    await load()
    const before = trashStaleBefore()
    let purged = 0
    let freed = 0
    for (const entry of index.trash) {
      if (Number(entry.at ?? 0) >= before) continue
      freed += Number(entry.size ?? 0)
      await purge({ id: entry.id })
      purged += 1
    }
    return { ok: true, purged, freed }
  }

  async function downloadPath(rawPath) {
    const abs = path.resolve(String(rawPath ?? ''))
    await assertManaged(abs)
    const info = await stat(abs)
    if (!info.isFile()) throw new Error('not a regular file')
    return { abs, info }
  }

  async function refreshAll() {
    const paths = new Set()
    for (const entry of Object.values(index.sessions)) {
      for (const write of asList(entry.writes)) paths.add(write.p)
      for (const manual of asList(entry.manual)) paths.add(manual.p)
    }
    await touchStats([...paths], { force: true })
    await flushSave()
    return { ok: true, files: paths.size }
  }

  // ---------------------------------------------------------------------------
  // C-drive (DSH home) usage analysis & safe cleanup
  //
  // The DSH app is installed on D:, but its *home* (~/.dsh) is on C:. Session
  // logs, plugin caches and projection caches all accumulate there. Nothing in
  // here touches workspace artifacts, tool scripts, or live session logs.
  // ---------------------------------------------------------------------------

  const CLEANABLE_CACHE_DIRS = [
    { id: 'rea-cache', rel: 'plugins/rea-bundle/cache', label: 'REA 下载缓存', reason: '可重新下载的 zip/jar 安装包', fileOnly: true },
    { id: 'projcache', rel: 'storages/session_projcache', label: '会话投影缓存', reason: '可从会话日志重建的派生缓存', dir: true },
  ]

  function isHomeOnC() {
    return /^[a-zA-Z]:[\\/]/u.test(dshHome) && dshHome[0].toUpperCase() === 'C'
  }

  /** Sum bytes of files directly inside a directory (optionally recursive). */
  async function folderBytes(abs, recursive = true) {
    if (!recursive) {
      let total = 0
      const entries = await readdir(abs, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (!entry.isFile()) continue
        const info = await stat(path.join(abs, entry.name)).catch(() => null)
        if (info) total += info.size
      }
      return total
    }
    return dirSize(abs)
  }

  /** List stale session log directories whose session no longer exists anywhere. */
  async function staleSessionLogs() {
    await load()
    const records = await corpus()
    const known = new Set(records.map((record) => record.id))
    const persistence = ctx.get('sessionPersistence', false)
    const result = []
    const sessionsRoot = path.join(dshHome, 'sessions')
    const projects = await readdir(sessionsRoot, { withFileTypes: true }).catch(() => [])
    for (const project of projects) {
      if (!project.isDirectory()) continue
      const projectDir = path.join(sessionsRoot, project.name)
      const entries = await readdir(projectDir, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const match = /^session-(.+)$/u.exec(entry.name)
        if (!match) continue
        const id = `session-${match[1]}`
        if (known.has(id)) continue
        let stored = false
        if (typeof persistence?.stat === 'function') {
          try {
            stored = Boolean(await persistence.stat(id))
          } catch {
            stored = false
          }
        }
        if (stored) continue
        const dir = path.join(projectDir, entry.name)
        const size = await dirSize(dir)
        const files = await readdir(dir).catch(() => [])
        result.push({ kind: 'session-log', id, path: dir, size, files, label: `已删除会话日志 ${match[1].slice(0, 12)}` })
      }
    }
    return result
  }

  // Snapshot of the last previewed clean plan: execution may only act on what
  // the user actually previewed, re-validated right before every delete.
  let previewedPlans = null

  /** Full C-drive usage breakdown + a conservative, clearly scoped clean plan. */
  async function cDriveUsage() {
    await load()
    const categories = []
    for (const name of ['sessions', 'plugins', 'profiles', 'storages', 'attachments', 'dsh-runtimes', 'electron', 'skills']) {
      const abs = path.join(dshHome, name)
      const size = await folderBytes(abs)
      categories.push({ id: name, label: name, path: abs, size, bytes: size })
    }
    const stale = await staleSessionLogs()
    const plans = []
    for (const item of stale) {
      plans.push({ id: `session:${item.id}`, kind: 'session-log', label: item.label, path: item.path, size: item.size, impact: '已删除会话的日志目录；会话不存在，无工作台产物', reversible: false })
    }
    for (const cache of CLEANABLE_CACHE_DIRS) {
      const abs = path.join(dshHome, cache.rel)
      let entries = []
      if (cache.dir) {
        entries = (await readdir(abs, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isFile()).map((entry) => path.join(abs, entry.name))
      } else {
        entries = (await readdir(abs, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isFile()).map((entry) => path.join(abs, entry.name))
      }
      let size = 0
      for (const file of entries) {
        const info = await stat(file).catch(() => null)
        if (info) size += info.size
      }
      if (size > 0) {
        plans.push({ id: cache.id, kind: 'cache', label: cache.label, path: abs, size, files: entries.length, impact: cache.reason, reversible: false })
      }
    }
    previewedPlans = plans.map((plan) => ({ ...plan }))
    return {
      home: dshHome,
      homeOnC: isHomeOnC(),
      categories: categories.sort((a, b) => b.size - a.size),
      plans,
      totals: {
        homeBytes: categories.reduce((sum, cat) => sum + cat.size, 0),
        reclaimable: plans.reduce((sum, plan) => sum + plan.size, 0),
        staleSessions: stale.length,
      },
      generatedAt: Date.now(),
    }
  }

  /** Execute a previously-previewed clean plan, with explicit ids only. */
  async function cDriveClean({ ids = [] } = {}) {
    const wanted = asList(ids)
    for (const id of wanted) {
      if (typeof id !== 'string' || id === '') throw new Error('不允许清理: 非法 id')
    }
    // A substituted planner (tests / diagnostics) always wins; otherwise act
    // on the last previewed plan and fall back to a fresh scan when none exists.
    const usage = service.cDriveUsage !== cDriveUsage
      ? await service.cDriveUsage()
      : (previewedPlans ? { plans: previewedPlans } : await service.cDriveUsage())
    const allowed = new Map(asList(usage?.plans).map((plan) => [plan.id, plan]))
    let freed = 0
    const done = []
    const skipped = []
    for (const id of wanted) {
      const plan = allowed.get(id)
      if (!plan) throw new Error(`不允许清理: ${id}`)
      if (typeof plan.path !== 'string' || !isInside(dshHome, plan.path) || pathKey(plan.path) === pathKey(dshHome)) {
        throw new Error('不允许清理: 路径越界')
      }
      const isSessionLog = plan.kind === 'session-log'
      if (isSessionLog) {
        // The session may have come back between preview and execution: never
        // delete a log whose session is known or still persisted.
        const sessionId = plan.id.slice('session:'.length)
        const records = await corpus()
        let alive = records.some((record) => record.id === sessionId)
        if (!alive) {
          const persistence = ctx.get('sessionPersistence', false)
          if (typeof persistence?.stat === 'function') {
            try {
              alive = Boolean(await persistence.stat(sessionId))
            } catch {
              alive = false
            }
          }
        }
        if (alive) {
          skipped.push(id)
          continue
        }
      }
      // Measure real on-disk bytes right before deleting; a failed delete
      // contributes nothing to `freed`.
      const before = isSessionLog ? await dirSize(plan.path) : await folderBytes(plan.path, false)
      let released = 0
      try {
        if (isSessionLog) {
          await rm(plan.path, { recursive: true, force: true })
          released = before
        } else if (plan.kind === 'cache') {
          const entries = (await readdir(plan.path, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isFile())
          for (const entry of entries) {
            const file = path.join(plan.path, entry.name)
            const info = await stat(file).catch(() => null)
            const size = info?.size ?? 0
            try {
              await rm(file, { force: true })
              released += size
            } catch {
              /* a file that could not be removed stays and is not counted */
            }
          }
        }
      } catch {
        released = 0
      }
      freed += released
      done.push({ id, path: plan.path, freed: released })
    }
    // The preview is consumed: a later clean must re-preview first.
    previewedPlans = null
    return { ok: true, freed, done, skipped }
  }

  Object.assign(service, {
    load, save, flushSave, scanNow, overview, sessionDetail, untracked, duplicates,
    declare, setPinned, revealPath, trash, trashMany, restore, purge, downloadPath, refreshAll, corpus, rootsForScan,
    isIgnoredPath, settings, dataDir, indexFile, trashDir, statOf,
    listTrash, purgeStale, dirSize, cDriveUsage, cDriveClean,
    // per-session workspaces
    adoptAgent, adopt, cleanup, cleanupAll, reconcileDeleted, deleteSession, deleteSessions, workspaceInfo, ensureSessionFolder, pruneSubagentFolders,
    folderOf, workspaceRule: WORKSPACE_RULE,
  })
  return service
}

/** Make the routes; every route enforces the connection fence + loopback + method. */
function makeRoutes(ctx, service) {
  // The composition's connection service owns the security boundary. Its
  // requestRejection() checks Host/Origin (blocking DNS rebinding and CSRF from
  // any page the user has open) and requires an authenticated browser peer.
  // It returns a status code to reject with, or undefined to admit. Look it up
  // defensively so headless tests without a live Cordis graph still work.
  const connection = ctx?.connection ?? (typeof ctx?.get === 'function' ? ctx.get('connection', false) : undefined)
  const requestRejection = typeof connection?.requestRejection === 'function'
    ? (req) => connection.requestRejection(req)
    : () => undefined

  const guard = (req, res, method) => {
    // DSH's own access check first: untrusted or unauthenticated callers never
    // reach any file operation. The loopback test stays as defence in depth.
    const rejection = requestRejection(req)
    if (rejection !== undefined) {
      writeJson(res, Number(rejection) || 403, { error: 'forbidden: untrusted or unauthenticated request' })
      return false
    }
    if (!isLoopback(req)) {
      writeJson(res, 403, { error: 'forbidden: loopback only' })
      return false
    }
    if (method && req.method !== method) {
      writeJson(res, 405, { error: `method not allowed: ${req.method}` })
      return false
    }
    return true
  }
  const fail = (res, error) => writeJson(res, 400, { error: error?.message ?? String(error) })

  return [
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/health`,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET')) return
        writeJson(res, 200, { ok: true, dataDir: service.dataDir, roots: service.rootsForScan() })
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/overview`,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET')) return
        try {
          const url = new URL(req.url ?? '/', 'http://x')
          const payload = await service.overview({ fresh: queryParam(url, 'fresh') === '1' })
          writeJson(res, 200, payload)
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/session`,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET')) return
        try {
          const url = new URL(req.url ?? '/', 'http://x')
          const id = queryParam(url, 'id')
          if (!id) throw new Error('id is required')
          const payload = await service.sessionDetail(id, { fresh: queryParam(url, 'fresh') === '1' })
          if (!payload) throw new Error('session not found')
          writeJson(res, 200, payload)
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/scan`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          const result = await service.scanNow({
            max: Number(body.max ?? service.settings.maxScanPerBatch) || service.settings.maxScanPerBatch,
            force: body.force === true,
          })
          writeJson(res, 200, result)
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/untracked`,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET')) return
        try {
          writeJson(res, 200, await service.untracked())
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/duplicates`,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET')) return
        try {
          const url = new URL(req.url ?? '/', 'http://x')
          writeJson(res, 200, await service.duplicates({ includeUntracked: queryParam(url, 'untracked') === '1' }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/declare`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          if (typeof body.path !== 'string' || body.path.trim() === '') throw new Error('path is required')
          writeJson(res, 200, await service.declare({
            sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
            path: body.path,
            label: typeof body.label === 'string' ? body.label : undefined,
            note: typeof body.note === 'string' ? body.note : undefined,
            pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
          }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/reveal`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          if (typeof body.path !== 'string' || body.path.trim() === '') throw new Error('path is required')
          writeJson(res, 200, await service.revealPath(body.path))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/claim`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          if (typeof body.path !== 'string' || body.path.trim() === '') throw new Error('path is required')
          if (typeof body.sessionId !== 'string' || body.sessionId.trim() === '') throw new Error('sessionId is required')
          writeJson(res, 200, await service.declare({ sessionId: body.sessionId, path: body.path, label: undefined }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/trash`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          if (typeof body.path !== 'string' || body.path.trim() === '') throw new Error('path is required')
          writeJson(res, 200, await service.trash({
            path: body.path,
            sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
            kind: body.kind === 'folder' ? 'folder' : undefined,
          }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/trash-many`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          writeJson(res, 200, await service.trashMany({
            paths: asList(body.paths).filter((item) => typeof item === 'string' && item.trim() !== ''),
            sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
          }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/trash-list`,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET')) return
        try {
          const url = new URL(req.url ?? '/', 'http://x')
          writeJson(res, 200, await service.listTrash({
            sort: queryParam(url, 'sort') ?? 'at',
            order: queryParam(url, 'order') ?? 'desc',
          }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/c-drive-usage`,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET')) return
        try {
          writeJson(res, 200, await service.cDriveUsage())
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/c-drive-clean`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          writeJson(res, 200, await service.cDriveClean({ ids: asList(body.ids) }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/restore`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          if (typeof body.id !== 'string') throw new Error('id is required')
          writeJson(res, 200, await service.restore({ id: body.id }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/purge`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          writeJson(res, 200, await service.purge({ id: typeof body.id === 'string' ? body.id : undefined }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/purge-stale`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          // No body: the cutoff comes from the vault's own trashMaxAgeDays.
          writeJson(res, 200, await service.purgeStale())
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/refresh`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          writeJson(res, 200, await service.refreshAll())
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/folder`,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET')) return
        try {
          const url = new URL(req.url ?? '/', 'http://x')
          const id = queryParam(url, 'id')
          if (!id) throw new Error('id is required')
          const detail = await service.sessionDetail(id)
          if (!detail) throw new Error('session not found')
          writeJson(res, 200, {
            session: detail.session,
            workspace: detail.session.workspace ?? null,
            areas: detail.areas ?? null,
          })
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/adopt`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          writeJson(res, 200, await service.adopt({
            sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
            all: body.all === true,
          }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/cleanup`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          const area = typeof body.area === 'string' ? body.area : ''
          if (area !== '' && !['tools', 'artifacts', 'loose'].includes(area)) {
            throw new Error('area must be tools, artifacts or loose')
          }
          writeJson(res, 200, await service.cleanup({
            sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
            area,
            all: body.all === true,
            sessionIds: asList(body.sessionIds).filter((x) => typeof x === 'string'),
            dry: body.dry === true,
          }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/cleanup-preview`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          const area = typeof body.area === 'string' ? body.area : ''
          if (area !== '' && !['tools', 'artifacts', 'loose'].includes(area)) {
            throw new Error('area must be tools, artifacts or loose')
          }
          writeJson(res, 200, await service.cleanup({
            sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
            area,
            all: body.all === true,
            sessionIds: asList(body.sessionIds).filter((x) => typeof x === 'string'),
            dry: true,
          }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/pin`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          if (typeof body.path !== 'string' || body.path.trim() === '') throw new Error('path is required')
          writeJson(res, 200, await service.setPinned({
            sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
            path: body.path,
            pinned: body.pinned === true,
          }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/cleanup-many`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          const area = typeof body.area === 'string' ? body.area : ''
          if (area !== '' && !['tools', 'artifacts', 'loose'].includes(area)) {
            throw new Error('area must be tools, artifacts or loose')
          }
          writeJson(res, 200, await service.cleanupAll({
            sessionIds: asList(body.sessionIds).filter((x) => typeof x === 'string'),
            area,
            dry: body.dry === true,
          }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/session-delete`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          writeJson(res, 200, await service.deleteSession({ id: typeof body.id === 'string' ? body.id : '' }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/session-delete-many`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          const ids = asList(body.ids).filter((x) => typeof x === 'string')
          if (ids.length === 0) {
            writeJson(res, 200, { moved: 0 })
            return
          }
          writeJson(res, 200, await service.deleteSessions({ ids }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/reconcile`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          writeJson(res, 200, await service.reconcileDeleted())
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/session-reconcile-many`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readBody(req)
          const ids = asList(body.ids).filter((id) => typeof id === 'string')
          writeJson(res, 200, await service.reconcileDeleted({ ids }))
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/prune-subagent-folders`,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        try {
          writeJson(res, 200, await service.pruneSubagentFolders())
        } catch (error) {
          fail(res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_BASE}/file`,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET')) return
        try {
          const url = new URL(req.url ?? '/', 'http://x')
          const rawPath = queryParam(url, 'path')
          if (!rawPath) throw new Error('path is required')
          const { abs, info } = await service.downloadPath(rawPath)
          const name = path.basename(abs)
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': info.size,
            'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
            'cache-control': 'no-store',
          })
          createReadStream(abs).pipe(res)
        } catch (error) {
          writeJson(res, 404, { error: error?.message ?? String(error) })
        }
      },
    },
  ]
}

function registerTool(ctx, service) {
  const tools = ctx.get('tools', false)
  if (typeof tools?.register !== 'function') return () => {}
  try {
    return tools.register({
      name: 'artifact_declare',
      description:
        'Declare a workspace file as this session\'s deliverable artifact. The Artifact Vault panel groups declared artifacts first, shows their label/version, and never deletes them silently. Use it for final outputs the user will look for later (documents, slides, decks, spreadsheets, images, archives).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path, or a path relative to the session workspace.' },
          label: { type: 'string', description: 'Short human label shown in the panel, e.g. "客户版方案".' },
          note: { type: 'string', description: 'Optional note about this artifact.' },
          pinned: { type: 'boolean', description: 'Pin this artifact so cleanup and recycle actions skip it.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            path: { type: 'string' },
            sessionId: { type: 'string' },
          },
        },
        render(args, value) {
          const path = typeof value?.path === 'string' ? value.path : String(args?.path ?? '')
          return [{ type: 'text', text: value?.ok ? `Declared artifact: ${path}` : `Artifact declaration failed: ${path}` }]
        },
      },
      async execute(args, exec) {
        const sessionId = String(exec?.agent?.id ?? '')
        const result = await service.declare({
          sessionId: sessionId === '' ? undefined : sessionId,
          path: String(args?.path ?? ''),
          label: typeof args?.label === 'string' ? args.label : undefined,
          note: typeof args?.note === 'string' ? args.note : undefined,
          pinned: typeof args?.pinned === 'boolean' ? args.pinned : undefined,
        })
        return { ok: result.ok, path: result.path, sessionId: result.sessionId }
      },
    })
  } catch (error) {
    ctx.logger?.warn?.(`[artifact-vault] tool registration failed: ${error?.message ?? error}`)
    return () => {}
  }
}

export function apply(ctx, config) {
  // DSH hot-reloads a plugin by applying the NEW instance before disposing the
  // OLD one. Release whatever instance still owns the mount slot first, so the
  // new instance is never skipped; the teardown is idempotent, so the old
  // ctx's later disposal is harmless.
  const previous = globalThis[MOUNT_FLAG]
  if (typeof previous === 'function') {
    try {
      previous()
    } catch {
      /* a stale teardown must never keep the new instance from mounting */
    }
  }

  // `activatedAt` is the safety floor for automatic adoption: a session that
  // already existed keeps its working directory until the user opts in.
  const service = createVault(ctx, { ...config, activatedAt: Date.now() })
  let timer
  let bootTimer
  let disposed = false
  const cleanups = new Set()

  // Every effect still hands its own disposer back to DSH (called when the
  // plugin stops), but also joins `cleanups` so the shared teardown can release
  // the previous instance immediately on hot reload. `cleanups` holds the exact
  // function ctx.effect returned, so teardown and DSH call the same disposer;
  // the inner guard makes every cleanup run at most once.
  const effect = (fn, label) => {
    let cleanup
    let ran = false
    let entry
    const dispose = () => {
      if (ran) return
      ran = true
      cleanups.delete(entry)
      if (typeof cleanup === 'function') {
        try {
          cleanup()
        } catch {
          /* a partially released effect must not block the rest */
        }
      }
    }
    const returned = ctx.effect(() => {
      cleanup = fn()
      return dispose
    }, label)
    entry = typeof returned === 'function' ? returned : dispose
    cleanups.add(entry)
  }

  // Shared teardown, stored as the mount guard: the next instance calls it
  // before mounting, and the last effect disposer calls it on normal
  // deactivation. Safe to call any number of times.
  const teardown = () => {
    if (disposed) return
    disposed = true
    for (const dispose of [...cleanups]) {
      cleanups.delete(dispose)
      try {
        dispose()
      } catch {
        /* already released */
      }
    }
    cleanups.clear()
    if (timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
    if (bootTimer !== undefined) {
      clearTimeout(bootTimer)
      bootTimer = undefined
    }
    void service.flushSave()
    if (globalThis[MOUNT_FLAG] === teardown) globalThis[MOUNT_FLAG] = null
  }
  globalThis[MOUNT_FLAG] = teardown

  effect(() => {
    const routes = makeRoutes(ctx, service)
    const disposers = routes.map((route) => ctx.webServer.register(route))
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* already released */
        }
      }
    }
  }, 'artifact-vault: routes')

  effect(() => {
    const dispose = registerTool(ctx, service)
    return () => dispose()
  }, 'artifact-vault: tool')

  // Every entered agent gets its own workspace folder. `agent/created` covers
  // the normal path; `agent/pre-step` is the safety net for an agent that was
  // already running when the bundle activated (the switch is memoized).
  effect(() => {
    if (service.settings.sessionFolders === false) return () => {}
    const disposers = []
    const onCreated = (payload) => {
      const agent = payload?.agent ?? payload
      void service.adoptAgent(agent).catch((error) => {
        ctx.logger?.warn?.(`[artifact-vault] adopt failed: ${error?.message ?? error}`)
      })
    }
    disposers.push(ctx.on('agent/created', onCreated))
    disposers.push(ctx.on('agent/pre-step', async (payload, next) => {
      try {
        await service.adoptAgent(payload?.agent)
      } catch {
        /* a directory problem must never break the turn */
      }
      return next()
    }))
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* already released */
        }
      }
    }
  }, 'artifact-vault: session workspaces')

  // Tell the model where its own files belong, so tools/ and artifacts/ fill up
  // without the user having to repeat the convention every session.
  effect(() => {
    if (service.settings.sessionFolders === false || service.settings.promptRule === false) return () => {}
    const prompt = ctx.get('systemPrompt', false)
    if (typeof prompt?.section !== 'function') return () => {}
    try {
      return prompt.section({
        name: 'artifact-vault.session-workspace',
        order: 1000,
        text: WORKSPACE_RULE,
      })
    } catch (error) {
      ctx.logger?.warn?.(`[artifact-vault] prompt rule failed: ${error?.message ?? error}`)
      return () => {}
    }
  }, 'artifact-vault: prompt rule')

  if (service.settings.autoScan !== false) {
    bootTimer = setTimeout(() => {
      void service.load().then(() => service.scanNow({ max: 25, budgetMs: 45000 })).catch((error) => {
        ctx.logger?.warn?.(`[artifact-vault] initial scan failed: ${error?.message ?? error}`)
      })
    }, 6000)
    const minutes = Math.max(1, Number(service.settings.scanIntervalMinutes ?? 10))
    timer = setInterval(() => {
      void service.scanNow({ max: 20, budgetMs: 30000 }).catch(() => {})
    }, minutes * 60_000)
  }

  // Normal deactivation goes through the same shared teardown.
  effect(() => () => teardown(), 'artifact-vault: timers')
}

// Runtime options come from the bundle's patch row or from a manual install
// config; see DEFAULTS above and README.md.
export const meta = { name: PKG_NAME, routes: ROUTE_BASE }

/** Test seam: the headless suite builds a vault without a live Cordis graph. */
export const __internals = { createVault, makeRoutes, apply, ROUTE_BASE, WORKSPACE_RULE }
