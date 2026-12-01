import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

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

export function isChiefWorkspace(workspace, {
  protectedWorkspaceIds = new Set(),
  knownWorkspaceIds = new Set(),
  dshHome,
  projectPaths = new Set(),
  projectSessionIds = new Set(),
} = {}) {
  if (!workspace || typeof workspace.path !== 'string') return false
  if (protectedWorkspaceIds.has(workspace.id)) return true
  const normalizedProjects = new Set([...projectPaths].map(normalizePath))
  if (normalizedProjects.has(normalizePath(workspace.path))) return false
  if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.some(id => projectSessionIds.has(id))) return false
  if (knownWorkspaceIds.has(workspace.id)) return true
  const segments = pathSegments(workspace.path)
  if (segments.at(-1)?.toLowerCase() !== 'workspace') return false
  if (!isChiefWorkspaceTitle(workspace.title)) return false
  // Without an explicit Chief-owned workspace ID, only legacy Chief workspaces located
  // under DSH_HOME are eligible; ordinary repositories elsewhere are never modified.
  return isInsideDirectory(workspace.path, dshHome)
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

function summarizeStale(workspace, title) {
  const sessionCount = Array.isArray(workspace.sessionIds) ? workspace.sessionIds.length : 0
  return { id: workspace.id, path: workspace.path, title, sessionCount, empty: sessionCount === 0 }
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
  const candidates = ctx.workspaceRegistry.list().filter(ws => isChiefWorkspace(ws, {
    protectedWorkspaceIds: protectedIds,
    knownWorkspaceIds,
    dshHome: resolvedHome,
    projectPaths,
    projectSessionIds,
  }))
  const missing = []
  const stale = []
  const unreadable = []
  for (const ws of candidates) {
    if (protectedIds.has(ws.id)) {
      if (ws.id === activeWorkspaceId && ws.title !== activeTitle && typeof ws.setTitle === 'function') {
        await ws.setTitle(activeTitle)
      }
      continue
    }
    const probe = await probeWorkspaceDirectory(ws)
    if (probe.state === 'missing') {
      missing.push(ws)
      continue
    }
    if (probe.state === 'unreadable') {
      unreadable.push({ id: ws.id, path: ws.path, title: ws.title, error: probe.error })
      continue
    }
    const staleTitle = staleChiefWorkspaceTitle(ws.path)
    if (ws.title !== staleTitle && typeof ws.setTitle === 'function') await ws.setTitle(staleTitle)
    stale.push(summarizeStale(ws, staleTitle))
  }
  const removed = []
  let backupPath = null
  if (missing.length > 0 && typeof ctx.workspaceRegistry.delete === 'function') {
    backupPath = await backupWorkspaceRegistryFile(resolvedHome, now)
    for (const ws of missing) {
      const snapshot = { id: ws.id, path: ws.path, title: ws.title, reason: 'missing-dir' }
      if (await ctx.workspaceRegistry.delete(snapshot.id)) {
        removed.push(snapshot)
      }
    }
  }
  return {
    activeWorkspaceId,
    activeTitle,
    removed,
    stale,
    unreadable,
    backupPath,
    ...(unreadable.length > 0 ? { error: `Skipped ${unreadable.length} unreadable Chief workspace(s): ${unreadable.map(u => `${u.path} (${u.error})`).join('; ')}` } : {}),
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
  const candidates = ctx.workspaceRegistry.list().filter(ws => !protectedIds.has(ws.id) && isChiefWorkspace(ws, {
    protectedWorkspaceIds: protectedIds,
    knownWorkspaceIds,
    dshHome: resolvedHome,
    projectPaths,
    projectSessionIds,
  }))
  const targets = []
  const kept = []
  for (const ws of candidates) {
    const sessionCount = Array.isArray(ws.sessionIds) ? ws.sessionIds.length : 0
    if (scope === 'empty') {
      if (sessionCount === 0) targets.push({ ws, reason: 'empty' })
      else kept.push(summarizeStale(ws, ws.title))
      continue
    }
    if (scope === 'missing') {
      const probe = await probeWorkspaceDirectory(ws)
      if (probe.state === 'missing') targets.push({ ws, reason: 'missing-dir' })
      else kept.push(summarizeStale(ws, ws.title))
      continue
    }
    targets.push({ ws, reason: sessionCount === 0 ? 'empty' : 'stale' })
  }
  if (targets.length === 0) {
    return { activeWorkspaceId, activeTitle, removed: [], stale: kept, backupPath: null }
  }
  const backupPath = await backupWorkspaceRegistryFile(resolvedHome, now)
  const removed = []
  for (const { ws, reason } of targets) {
    const snapshot = { id: ws.id, path: ws.path, title: ws.title, reason }
    if (await ctx.workspaceRegistry.delete(snapshot.id)) {
      removed.push(snapshot)
    }
  }
  const remaining = ctx.workspaceRegistry.list()
    .filter(ws => !protectedIds.has(ws.id) && isChiefWorkspace(ws, {
      protectedWorkspaceIds: protectedIds,
      knownWorkspaceIds,
      dshHome: resolvedHome,
      projectPaths,
      projectSessionIds,
    }))
    .map(ws => summarizeStale(ws, ws.title))
  return { activeWorkspaceId, activeTitle, removed, stale: remaining, backupPath }
}
