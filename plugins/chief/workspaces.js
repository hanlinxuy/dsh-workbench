import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

function pathSegments(value) {
  return String(value ?? '').split(/[\\/]+/).filter(Boolean)
}

function normalizePath(value) {
  const normalized = String(value ?? '').replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  return /^[a-zA-Z]:\//.test(normalized) ? normalized.toLowerCase() : normalized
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

export function isChiefWorkspace(workspace, { activeWorkspaceId, projectPaths = new Set(), projectSessionIds = new Set() } = {}) {
  if (!workspace || typeof workspace.path !== 'string') return false
  if (activeWorkspaceId && workspace.id === activeWorkspaceId) return true
  const normalizedProjects = new Set([...projectPaths].map(normalizePath))
  if (normalizedProjects.has(normalizePath(workspace.path))) return false
  if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.some(id => projectSessionIds.has(id))) return false
  const segments = pathSegments(workspace.path)
  if (segments.at(-1)?.toLowerCase() !== 'workspace') return false
  return isChiefWorkspaceTitle(workspace.title)
}

async function isWorkspaceDirectoryPresent(workspace) {
  if (typeof workspace.status === 'function') return (await workspace.status()) === 'ok'
  try {
    return (await stat(workspace.path)).isDirectory()
  } catch {
    return false
  }
}

export async function backupWorkspaceRegistryFile(dshHome, now = () => new Date()) {
  if (!dshHome) return null
  const source = join(dshHome, 'storages', 'workspace.json')
  try {
    const info = await stat(source)
    if (!info.isFile()) return null
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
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

export async function reconcileChiefWorkspaces({ ctx, directory, activeWorkspaceId, dshHome, projectPaths = new Set(), projectSessionIds = new Set(), now = () => new Date() }) {
  const activeTitle = chiefWorkspaceTitle(directory)
  if (typeof ctx.workspaceRegistry?.list !== 'function') {
    return { activeWorkspaceId, activeTitle, removed: [], stale: [], backupPath: null }
  }
  const candidates = ctx.workspaceRegistry.list().filter(ws => isChiefWorkspace(ws, { activeWorkspaceId, projectPaths, projectSessionIds }))
  const missing = []
  const stale = []
  for (const ws of candidates) {
    if (ws.id === activeWorkspaceId) {
      if (ws.title !== activeTitle && typeof ws.setTitle === 'function') await ws.setTitle(activeTitle)
      continue
    }
    if (!await isWorkspaceDirectoryPresent(ws)) {
      missing.push(ws)
      continue
    }
    const staleTitle = staleChiefWorkspaceTitle(ws.path)
    if (ws.title !== staleTitle && typeof ws.setTitle === 'function') await ws.setTitle(staleTitle)
    stale.push(summarizeStale(ws, staleTitle))
  }
  const removed = []
  let backupPath = null
  if (missing.length > 0 && typeof ctx.workspaceRegistry.delete === 'function') {
    backupPath = await backupWorkspaceRegistryFile(dshHome, now)
    for (const ws of missing) {
      const snapshot = { id: ws.id, path: ws.path, title: ws.title, reason: 'missing-dir' }
      if (await ctx.workspaceRegistry.delete(snapshot.id)) {
        removed.push(snapshot)
      }
    }
  }
  return { activeWorkspaceId, activeTitle, removed, stale, backupPath }
}

export async function cleanupStaleChiefWorkspaces({ ctx, directory, activeWorkspaceId, dshHome, projectPaths = new Set(), projectSessionIds = new Set(), scope = 'empty', now = () => new Date() }) {
  if (scope !== 'empty' && scope !== 'stale') throw new Error('Invalid cleanup scope; expected empty or stale')
  if (typeof ctx.workspaceRegistry?.list !== 'function' || typeof ctx.workspaceRegistry?.delete !== 'function') {
    throw new Error('Workspace registry cleanup is unavailable in this host')
  }
  const activeTitle = chiefWorkspaceTitle(directory)
  const candidates = ctx.workspaceRegistry.list().filter(ws => ws.id !== activeWorkspaceId && isChiefWorkspace(ws, { activeWorkspaceId, projectPaths, projectSessionIds }))
  const targets = []
  const kept = []
  for (const ws of candidates) {
    const present = await isWorkspaceDirectoryPresent(ws)
    const sessionCount = Array.isArray(ws.sessionIds) ? ws.sessionIds.length : 0
    const shouldRemove = scope === 'stale' || !present || sessionCount === 0
    if (shouldRemove) {
      targets.push({ ws, reason: !present ? 'missing-dir' : sessionCount === 0 ? 'empty' : 'stale' })
    } else {
      kept.push(summarizeStale(ws, ws.title))
    }
  }
  if (targets.length === 0) {
    return { activeWorkspaceId, activeTitle, removed: [], stale: kept, backupPath: null }
  }
  const backupPath = await backupWorkspaceRegistryFile(dshHome, now)
  const removed = []
  for (const { ws, reason } of targets) {
    const snapshot = { id: ws.id, path: ws.path, title: ws.title, reason }
    if (await ctx.workspaceRegistry.delete(snapshot.id)) {
      removed.push(snapshot)
    }
  }
  const remaining = ctx.workspaceRegistry.list()
    .filter(ws => ws.id !== activeWorkspaceId && isChiefWorkspace(ws, { activeWorkspaceId, projectPaths, projectSessionIds }))
    .map(ws => summarizeStale(ws, ws.title))
  return { activeWorkspaceId, activeTitle, removed, stale: remaining, backupPath }
}
