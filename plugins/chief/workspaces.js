import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

function pathSegments(value) {
  return String(value ?? '').split(/[\\/]+/).filter(Boolean)
}

function normalizePath(value) {
  const normalized = String(value ?? '').replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  return /^[a-zA-Z]:\//.test(normalized) ? normalized.toLowerCase() : normalized
}

export function resolveDshHomePath(raw = process.env.DSH_HOME, home = homedir()) {
  if (!raw || !raw.trim()) return join(home, '.dsh')
  const trimmed = raw.trim()
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(home, trimmed.slice(2))
  return resolve(trimmed)
}

function isInsideDirectory(candidate, parent) {
  if (!candidate || !parent) return false
  const normCandidate = normalizePath(candidate)
  const normParent = normalizePath(parent)
  if (!normParent) return false
  return normCandidate.startsWith(`${normParent}/`)
}

export function chiefHomeLabel(directory) {
  const segments = pathSegments(directory)
  return segments.at(-1) || 'default'
}

export function chiefWorkspaceTitle(directory) {
  return `Chief (${chiefHomeLabel(directory)})`
}

export function staleChiefWorkspaceTitle(workspacePath) {
  const segments = pathSegments(workspacePath)
  const last = segments.at(-1)?.toLowerCase()
  const label = last === 'workspace' && segments.length >= 2 ? segments.at(-2) : segments.at(-1) || 'default'
  return `Chief (${label} · 旧)`
}

export function isChiefWorkspaceTitle(title) {
  return title === 'Chief' || (typeof title === 'string' && /^Chief \(.+\)$/.test(title))
}

export function chiefWorkspaceLedgerPath(dshHome) {
  return join(resolveDshHomePath(dshHome), 'independent-chief-workspaces.json')
}

export async function readKnownChiefWorkspaceIds(dshHome) {
  const filePath = chiefWorkspaceLedgerPath(dshHome)
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    const ids = Array.isArray(parsed?.ids) ? parsed.ids.filter(id => typeof id === 'string' && id.length > 0) : []
    return new Set(ids)
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn('[Chief] Unable to read workspace ledger:', error?.message ?? String(error))
    }
    return new Set()
  }
}

export async function recordKnownChiefWorkspaceIds(dshHome, ids) {
  const incoming = [...ids].filter(id => typeof id === 'string' && id.length > 0)
  if (incoming.length === 0) return
  const filePath = chiefWorkspaceLedgerPath(dshHome)
  const existing = await readKnownChiefWorkspaceIds(dshHome)
  let changed = false
  for (const id of incoming) {
    if (!existing.has(id)) {
      existing.add(id)
      changed = true
    }
  }
  if (!changed) return
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(tempPath, `${JSON.stringify({ ids: [...existing].sort() }, null, 2)}\n`, 'utf8')
  await rename(tempPath, filePath)
}

export function classifyChiefWorkspace(workspace, {
  protectedWorkspaceIds = new Set(),
  knownWorkspaceIds = new Set(),
  dshHome,
  projectPaths = new Set(),
  projectSessionIds = new Set(),
} = {}) {
  if (!workspace || typeof workspace.path !== 'string') return null
  if (protectedWorkspaceIds.has(workspace.id)) return 'protected'
  const normalizedProjects = new Set([...projectPaths].map(normalizePath))
  if (normalizedProjects.has(normalizePath(workspace.path))) return null
  if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.some(id => projectSessionIds.has(id))) return null
  if (knownWorkspaceIds.has(workspace.id)) return 'confirmed'
  const segments = pathSegments(workspace.path)
  if (segments.at(-1)?.toLowerCase() !== 'workspace') return null
  if (!isChiefWorkspaceTitle(workspace.title)) return null
  // Without an explicit Chief-owned workspace ID, only legacy Chief workspaces located
  // under DSH_HOME are eligible; ordinary repositories elsewhere are never modified.
  return isInsideDirectory(workspace.path, dshHome) ? 'legacy' : null
}

export function isChiefWorkspace(workspace, options = {}) {
  return classifyChiefWorkspace(workspace, options) !== null
}

async function probeWorkspaceDirectory(workspace) {
  try {
    const info = await stat(workspace.path)
    return info.isDirectory() ? { state: 'present' } : { state: 'missing' }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { state: 'missing' }
    }
    return { state: 'unreadable', error: error?.message ?? String(error) }
  }
}

export async function backupWorkspaceRegistryFile(dshHome, now = () => new Date()) {
  const resolvedHome = resolveDshHomePath(dshHome)
  const source = join(resolvedHome, 'storages', 'workspace.json')
  let info
  try {
    info = await stat(source)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`Cannot back up workspace registry before cleanup: ${source} not found`)
    }
    throw error
  }
  if (!info.isFile()) {
    throw new Error(`Cannot back up workspace registry before cleanup: ${source} is not a regular file`)
  }
  const stamp = now().toISOString().replace(/[:.]/g, '-')
  const primary = `${source}.chief-backup-${stamp}.bak`
  try {
    await copyFile(source, primary, constants.COPYFILE_EXCL)
    return primary
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
    const fallback = `${source}.chief-backup-${stamp}-${randomUUID().slice(0, 8)}.bak`
    await copyFile(source, fallback, constants.COPYFILE_EXCL)
    return fallback
  }
}

function summarizeStale(workspace, title, { confirmed = false, missingDir = false } = {}) {
  const sessionCount = Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0
  return {
    id: workspace.id,
    path: workspace.path,
    title,
    sessionCount,
    empty: sessionCount === 0,
    ...(confirmed ? { confirmed: true } : { confirmed: false }),
    ...(missingDir ? { missingDir: true } : {}),
  }
}

function formatUnreadableError(unreadable) {
  return unreadable.length > 0
    ? `Skipped ${unreadable.length} unreadable Chief workspace(s): ${unreadable.map(u => `${u.path} (${u.error})`).join('; ')}`
    : undefined
}

export async function reconcileChiefWorkspaces({
  ctx,
  directory,
  activeWorkspaceId,
  protectedWorkspaceIds = new Set(),
  knownWorkspaceIds = new Set(),
  dshHome,
  projectPaths = new Set(),
  projectSessionIds = new Set(),
  now = () => new Date(),
}) {
  const activeTitle = chiefWorkspaceTitle(directory)
  const protectedIds = new Set(protectedWorkspaceIds)
  if (activeWorkspaceId) protectedIds.add(activeWorkspaceId)
  if (typeof ctx.workspaceRegistry?.list !== 'function') {
    return { activeWorkspaceId, activeTitle, removed: [], stale: [], unreadable: [], backupPath: null }
  }
  const resolvedHome = resolveDshHomePath(dshHome)
  const classifyOpts = {
    protectedWorkspaceIds: protectedIds,
    knownWorkspaceIds,
    dshHome: resolvedHome,
    projectPaths,
    projectSessionIds,
  }
  const candidates = []
  for (const ws of ctx.workspaceRegistry.list()) {
    const ownership = classifyChiefWorkspace(ws, classifyOpts)
    if (ownership) candidates.push({ ws, ownership })
  }
  const missingConfirmed = []
  const stale = []
  const unreadable = []
  for (const { ws, ownership } of candidates) {
    if (ownership === 'protected') {
      if (ws.id === activeWorkspaceId && ws.title !== activeTitle && typeof ws.setTitle === 'function') {
        await ws.setTitle(activeTitle)
      }
      continue
    }
    const probe = await probeWorkspaceDirectory(ws)
    if (probe.state === 'missing') {
      // Only auto-remove missing directories when Chief ownership is confirmed via recorded
      // workspace IDs; heuristic legacy matches are surfaced for explicit user review.
      if (ownership === 'confirmed') {
        missingConfirmed.push(ws)
      } else {
        stale.push(summarizeStale(ws, ws.title, { confirmed: false, missingDir: true }))
      }
      continue
    }
    if (probe.state === 'unreadable') {
      unreadable.push({ id: ws.id, path: ws.path, title: ws.title, error: probe.error })
      continue
    }
    const staleTitle = staleChiefWorkspaceTitle(ws.path)
    if (ws.title !== staleTitle && typeof ws.setTitle === 'function') await ws.setTitle(staleTitle)
    stale.push(summarizeStale(ws, staleTitle, { confirmed: ownership === 'confirmed', missingDir: false }))
  }
  const removed = []
  let backupPath = null
  if (missingConfirmed.length > 0 && typeof ctx.workspaceRegistry.delete === 'function') {
    backupPath = await backupWorkspaceRegistryFile(resolvedHome, now)
    for (const ws of missingConfirmed) {
      const snapshot = { id: ws.id, path: ws.path, title: ws.title, reason: 'missing-dir' }
      if (await ctx.workspaceRegistry.delete(snapshot.id)) {
        removed.push(snapshot)
      }
    }
  }
  const error = formatUnreadableError(unreadable)
  return {
    activeWorkspaceId,
    activeTitle,
    removed,
    stale,
    unreadable,
    backupPath,
    ...(error ? { error } : {}),
  }
}

export async function cleanupStaleChiefWorkspaces({
  ctx,
  directory,
  activeWorkspaceId,
  protectedWorkspaceIds = new Set(),
  knownWorkspaceIds = new Set(),
  dshHome,
  projectPaths = new Set(),
  projectSessionIds = new Set(),
  scope = 'empty',
  targetIds,
  now = () => new Date(),
}) {
  if (scope !== 'empty' && scope !== 'stale' && scope !== 'missing') {
    throw new Error('Invalid cleanup scope; expected empty, missing, or stale')
  }
  if (typeof ctx.workspaceRegistry?.list !== 'function' || typeof ctx.workspaceRegistry?.delete !== 'function') {
    throw new Error('Workspace registry cleanup is unavailable in this host')
  }
  const activeTitle = chiefWorkspaceTitle(directory)
  const protectedIds = new Set(protectedWorkspaceIds)
  if (activeWorkspaceId) protectedIds.add(activeWorkspaceId)
  const resolvedHome = resolveDshHomePath(dshHome)
  const allowedIds = targetIds !== undefined ? new Set(targetIds) : null
  const classifyOpts = {
    protectedWorkspaceIds: protectedIds,
    knownWorkspaceIds,
    dshHome: resolvedHome,
    projectPaths,
    projectSessionIds,
  }
  const candidates = []
  for (const ws of ctx.workspaceRegistry.list()) {
    const ownership = classifyChiefWorkspace(ws, classifyOpts)
    if (ownership && ownership !== 'protected') {
      candidates.push({ ws, ownership })
    }
  }
  const targets = []
  const kept = []
  const unreadable = []
  for (const { ws, ownership } of candidates) {
    const probe = await probeWorkspaceDirectory(ws)
    if (probe.state === 'unreadable') {
      unreadable.push({ id: ws.id, path: ws.path, title: ws.title, error: probe.error })
      continue
    }
    const summary = summarizeStale(ws, ws.title, {
      confirmed: ownership === 'confirmed',
      missingDir: probe.state === 'missing',
    })
    if (allowedIds !== null && !allowedIds.has(ws.id)) {
      kept.push(summary)
      continue
    }
    const sessionCount = summary.sessionCount
    if (scope === 'empty') {
      if (sessionCount === 0) targets.push({ ws, reason: 'empty' })
      else kept.push(summary)
      continue
    }
    if (scope === 'missing') {
      if (probe.state === 'missing') targets.push({ ws, reason: 'missing-dir' })
      else kept.push(summary)
      continue
    }
    targets.push({ ws, reason: sessionCount === 0 ? 'empty' : 'stale' })
  }
  if (targets.length === 0) {
    const error = formatUnreadableError(unreadable)
    return { activeWorkspaceId, activeTitle, removed: [], stale: kept, unreadable, backupPath: null, ...(error ? { error } : {}) }
  }
  const backupPath = await backupWorkspaceRegistryFile(resolvedHome, now)
  const removed = []
  for (const { ws, reason } of targets) {
    const snapshot = { id: ws.id, path: ws.path, title: ws.title, reason }
    if (await ctx.workspaceRegistry.delete(snapshot.id)) {
      removed.push(snapshot)
    }
  }
  const remainingStale = []
  const remainingUnreadable = []
  for (const ws of ctx.workspaceRegistry.list()) {
    const ownership = classifyChiefWorkspace(ws, classifyOpts)
    if (!ownership || ownership === 'protected') continue
    const probe = await probeWorkspaceDirectory(ws)
    if (probe.state === 'unreadable') {
      remainingUnreadable.push({ id: ws.id, path: ws.path, title: ws.title, error: probe.error })
    } else {
      remainingStale.push(summarizeStale(ws, ws.title, {
        confirmed: ownership === 'confirmed',
        missingDir: probe.state === 'missing',
      }))
    }
  }
  const error = formatUnreadableError(remainingUnreadable)
  return {
    activeWorkspaceId,
    activeTitle,
    removed,
    stale: remainingStale,
    unreadable: remainingUnreadable,
    backupPath,
    ...(error ? { error } : {}),
  }
}
