import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  chiefHomeLabel,
  chiefWorkspaceTitle,
  staleChiefWorkspaceTitle,
  isChiefWorkspace,
  reconcileChiefWorkspaces,
  cleanupStaleChiefWorkspaces,
} from './workspaces.js'

function createJsonBackedRegistry(storageFile, initial) {
  let doc = structuredClone(initial)
  const persist = () => writeFile(storageFile, JSON.stringify(doc, null, 2))
  const makeEntity = id => ({
    get id() { return id },
    get path() { return doc.tables.workspaces[id].path },
    get title() { return doc.tables.workspaces[id].title },
    get sessionIds() { return doc.tables.workspaces[id].sessionIds },
    async setTitle(nextTitle) {
      doc.tables.workspaces[id].title = nextTitle
      await persist()
    },
    async status() {
      const { stat } = await import('node:fs/promises')
      try {
        return (await stat(doc.tables.workspaces[id].path)).isDirectory() ? 'ok' : 'missing-dir'
      } catch {
        return 'missing-dir'
      }
    },
  })
  return {
    async init() { await persist() },
    registry: {
      list() { return doc.global.workspaceIds.map(id => makeEntity(id)) },
      async resolveByPath(targetPath) {
        const id = doc.global.workspaceIds.find(entry => doc.tables.workspaces[entry].path === targetPath)
        return id ? makeEntity(id) : undefined
      },
      async delete(id) {
        if (!doc.tables.workspaces[id]) return false
        doc.global.workspaceIds = doc.global.workspaceIds.filter(entry => entry !== id)
        delete doc.tables.workspaces[id]
        await persist()
        return true
      },
    },
    async readPersisted() {
      return JSON.parse(await readFile(storageFile, 'utf8'))
    },
  }
}

test('home labels and titles handle POSIX and Windows paths cleanly', () => {
  assert.equal(chiefHomeLabel('/Users/alice/.dsh/chief-prod'), 'chief-prod')
  assert.equal(chiefHomeLabel('C:\\Users\\alice\\.dsh\\chief-prod\\'), 'chief-prod')
  assert.equal(chiefWorkspaceTitle('/tmp/chief-prod'), 'Chief (chief-prod)')
  assert.equal(staleChiefWorkspaceTitle('C:\\Users\\alice\\.dsh\\home-b\\workspace'), 'Chief (home-b · 旧)')
  assert.equal(staleChiefWorkspaceTitle('/var/dsh/home-a/workspace/'), 'Chief (home-a · 旧)')
})

test('reconcile removes missing Chief workspaces with backup, marks existing stale ones, and keeps user workspaces intact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'chief-ws-test-'))
  try {
    const storagesDir = join(root, 'storages')
    await mkdir(storagesDir, { recursive: true })
    const storageFile = join(storagesDir, 'workspace.json')

    const homeA = join(root, 'home-a') // missing on disk
    const homeB = join(root, 'home-b')
    const homeC = join(root, 'home-c')
    const userProject = join(root, 'my-app', 'workspace')
    await mkdir(join(homeB, 'workspace'), { recursive: true })
    await mkdir(join(homeC, 'workspace'), { recursive: true })
    await mkdir(userProject, { recursive: true })

    const backed = createJsonBackedRegistry(storageFile, {
      global: { workspaceIds: ['ws-a', 'ws-b', 'ws-c', 'ws-user'] },
      tables: {
        workspaces: {
          'ws-a': { path: join(homeA, 'workspace'), title: 'Chief', sessionIds: [] },
          'ws-b': { path: join(homeB, 'workspace'), title: 'Chief', sessionIds: ['old-sess-1'] },
          'ws-c': { path: join(homeC, 'workspace'), title: 'Chief', sessionIds: ['active-sess'] },
          'ws-user': { path: userProject, title: 'Chief', sessionIds: ['proj-sess'] },
        },
      },
    })
    await backed.init()

    const report = await reconcileChiefWorkspaces({
      ctx: { workspaceRegistry: backed.registry },
      directory: homeC,
      activeWorkspaceId: 'ws-c',
      dshHome: root,
      projectPaths: new Set([userProject]),
      projectSessionIds: new Set(['proj-sess']),
      now: () => new Date('2026-12-01T03:30:00.000Z'),
    })

    assert.equal(report.activeTitle, 'Chief (home-c)')
    assert.equal(report.removed.length, 1)
    assert.equal(report.removed[0].id, 'ws-a')
    assert.ok(report.backupPath?.includes('workspace.json.chief-backup-'))
    assert.equal(report.stale.length, 1)
    assert.deepEqual(report.stale[0], {
      id: 'ws-b',
      path: join(homeB, 'workspace'),
      title: 'Chief (home-b · 旧)',
      sessionCount: 1,
      empty: false,
    })

    // Backup holds the full pre-cleanup state (all 4 workspaces).
    const backupDoc = JSON.parse(await readFile(report.backupPath, 'utf8'))
    assert.deepEqual(backupDoc.global.workspaceIds, ['ws-a', 'ws-b', 'ws-c', 'ws-user'])

    // Live workspace.json keeps tables.workspaces and global.workspaceIds consistent.
    const liveDoc = await backed.readPersisted()
    assert.deepEqual(liveDoc.global.workspaceIds, ['ws-b', 'ws-c', 'ws-user'])
    assert.deepEqual(Object.keys(liveDoc.tables.workspaces).sort(), ['ws-b', 'ws-c', 'ws-user'])
    assert.equal(liveDoc.tables.workspaces['ws-c'].title, 'Chief (home-c)')
    assert.equal(liveDoc.tables.workspaces['ws-b'].title, 'Chief (home-b · 旧)')
    assert.equal(liveDoc.tables.workspaces['ws-user'].title, 'Chief')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('explicit cleanup distinguishes empty vs stale scopes and creates backups before deleting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'chief-ws-clean-'))
  try {
    const storagesDir = join(root, 'storages')
    await mkdir(storagesDir, { recursive: true })
    const storageFile = join(storagesDir, 'workspace.json')

    const homeActive = join(root, 'chief-active')
    const homeEmpty = join(root, 'chief-empty')
    const homeOld = join(root, 'chief-old')
    await mkdir(join(homeActive, 'workspace'), { recursive: true })
    await mkdir(join(homeEmpty, 'workspace'), { recursive: true })
    await mkdir(join(homeOld, 'workspace'), { recursive: true })

    const backed = createJsonBackedRegistry(storageFile, {
      global: { workspaceIds: ['ws-active', 'ws-empty', 'ws-old'] },
      tables: {
        workspaces: {
          'ws-active': { path: join(homeActive, 'workspace'), title: 'Chief (chief-active)', sessionIds: ['s-active'] },
          'ws-empty': { path: join(homeEmpty, 'workspace'), title: 'Chief (chief-empty · 旧)', sessionIds: [] },
          'ws-old': { path: join(homeOld, 'workspace'), title: 'Chief (chief-old · 旧)', sessionIds: ['s-old'] },
        },
      },
    })
    await backed.init()

    const emptyResult = await cleanupStaleChiefWorkspaces({
      ctx: { workspaceRegistry: backed.registry },
      directory: homeActive,
      activeWorkspaceId: 'ws-active',
      dshHome: root,
      scope: 'empty',
      now: () => new Date('2026-12-01T03:31:00.000Z'),
    })
    assert.deepEqual(emptyResult.removed.map(entry => entry.id), ['ws-empty'])
    assert.deepEqual(emptyResult.stale.map(entry => entry.id), ['ws-old'])
    assert.ok(emptyResult.backupPath)

    const afterEmpty = await backed.readPersisted()
    assert.deepEqual(afterEmpty.global.workspaceIds, ['ws-active', 'ws-old'])
    assert.deepEqual(Object.keys(afterEmpty.tables.workspaces).sort(), ['ws-active', 'ws-old'])

    const staleResult = await cleanupStaleChiefWorkspaces({
      ctx: { workspaceRegistry: backed.registry },
      directory: homeActive,
      activeWorkspaceId: 'ws-active',
      dshHome: root,
      scope: 'stale',
      now: () => new Date('2026-12-01T03:32:00.000Z'),
    })
    assert.deepEqual(staleResult.removed.map(entry => entry.id), ['ws-old'])
    assert.deepEqual(staleResult.stale, [])
    assert.ok(staleResult.backupPath)
    assert.notEqual(staleResult.backupPath, emptyResult.backupPath)

    const afterStale = await backed.readPersisted()
    assert.deepEqual(afterStale.global.workspaceIds, ['ws-active'])
    assert.deepEqual(Object.keys(afterStale.tables.workspaces), ['ws-active'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('isChiefWorkspace never matches ordinary workspaces outside DSH_HOME or with non-Chief names', () => {
  assert.equal(isChiefWorkspace({ id: '1', path: '/a/b/workspace', title: 'my-project', sessionIds: [] }, { dshHome: '/a' }), false)
  assert.equal(isChiefWorkspace({ id: '2', path: '/a/b/repo', title: 'Chief', sessionIds: [] }, { dshHome: '/a' }), false)
  // Ordinary repository outside DSH_HOME named "Chief" is never misclassified.
  assert.equal(isChiefWorkspace({ id: '3', path: '/repos/team/workspace', title: 'Chief', sessionIds: [] }, { dshHome: '/Users/alice/.dsh' }), false)
  // Legacy Chief workspace inside DSH_HOME is recognized.
  assert.equal(isChiefWorkspace({ id: '4', path: '/Users/alice/.dsh/home-a/workspace', title: 'Chief (home-a)', sessionIds: [] }, { dshHome: '/Users/alice/.dsh' }), true)
  // Explicit tracked Chief workspace ID outside DSH_HOME is recognized.
  assert.equal(isChiefWorkspace({ id: '5', path: '/custom/chief-home/workspace', title: 'Chief', sessionIds: [] }, { dshHome: '/Users/alice/.dsh', knownWorkspaceIds: new Set(['5']) }), true)
})

test('cleanup fails closed when workspace.json cannot be located for backup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'chief-ws-nobak-'))
  try {
    const homeActive = join(root, 'chief-active')
    const homeMissing = join(root, 'chief-missing')
    await mkdir(join(homeActive, 'workspace'), { recursive: true })
    let deleted = false
    const registry = {
      list: () => [
        { id: 'ws-active', path: join(homeActive, 'workspace'), title: 'Chief (chief-active)', sessionIds: [] },
        { id: 'ws-missing', path: join(homeMissing, 'workspace'), title: 'Chief', sessionIds: [] },
      ],
      delete: async () => { deleted = true; return true },
    }
    await assert.rejects(
      reconcileChiefWorkspaces({
        ctx: { workspaceRegistry: registry },
        directory: homeActive,
        activeWorkspaceId: 'ws-active',
        dshHome: root,
      }),
      /Cannot back up workspace registry before cleanup/,
    )
    assert.equal(deleted, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('empty cleanup never deletes non-empty workspaces even if their directory is missing, and unreadable dirs are never auto-deleted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'chief-ws-edge-'))
  const storagesDir = join(root, 'storages')
  const blockedParent = join(root, 'blocked-home')
  try {
    await mkdir(storagesDir, { recursive: true })
    const storageFile = join(storagesDir, 'workspace.json')
    const homeActive = join(root, 'chief-active')
    const homeMissingWithSessions = join(root, 'chief-old-sessions')
    await mkdir(join(homeActive, 'workspace'), { recursive: true })
    await mkdir(join(blockedParent, 'workspace'), { recursive: true })

    const backed = createJsonBackedRegistry(storageFile, {
      global: { workspaceIds: ['ws-active', 'ws-nonempty-missing', 'ws-blocked'] },
      tables: {
        workspaces: {
          'ws-active': { path: join(homeActive, 'workspace'), title: 'Chief (chief-active)', sessionIds: ['s1'] },
          'ws-nonempty-missing': { path: join(homeMissingWithSessions, 'workspace'), title: 'Chief (chief-old-sessions · 旧)', sessionIds: ['s-old'] },
          'ws-blocked': { path: join(blockedParent, 'workspace'), title: 'Chief', sessionIds: [] },
        },
      },
    })
    await backed.init()

    // scope='empty' must NOT delete ws-nonempty-missing because it has sessionCount > 0.
    const emptyRes = await cleanupStaleChiefWorkspaces({
      ctx: { workspaceRegistry: backed.registry },
      directory: homeActive,
      activeWorkspaceId: 'ws-active',
      dshHome: root,
      scope: 'empty',
    })
    assert.deepEqual(emptyRes.removed.map(r => r.id), ['ws-blocked'])
    assert.deepEqual(emptyRes.stale.map(s => s.id), ['ws-nonempty-missing'])

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      await chmod(blockedParent, 0o000)
      const backed2 = createJsonBackedRegistry(storageFile, {
        global: { workspaceIds: ['ws-active', 'ws-blocked'] },
        tables: {
          workspaces: {
            'ws-active': { path: join(homeActive, 'workspace'), title: 'Chief (chief-active)', sessionIds: ['s1'] },
            'ws-blocked': { path: join(blockedParent, 'workspace'), title: 'Chief', sessionIds: [] },
          },
        },
      })
      await backed2.init()
      const rec = await reconcileChiefWorkspaces({
        ctx: { workspaceRegistry: backed2.registry },
        directory: homeActive,
        activeWorkspaceId: 'ws-active',
        dshHome: root,
      })
      assert.equal(rec.removed.length, 0)
      assert.equal(rec.unreadable.length, 1)
      assert.ok(rec.error?.includes('unreadable'))
      assert.deepEqual((await backed2.readPersisted()).global.workspaceIds, ['ws-active', 'ws-blocked'])
    }
  } finally {
    await chmod(blockedParent, 0o755).catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})

test('cleanup aborts without deleting if workspace.json backup fails', async () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const root = await mkdtemp(join(tmpdir(), 'chief-ws-ro-'))
  const storagesDir = join(root, 'storages')
  try {
    await mkdir(storagesDir, { recursive: true })
    const storageFile = join(storagesDir, 'workspace.json')
    const homeActive = join(root, 'chief-active')
    const homeMissing = join(root, 'chief-missing')
    await mkdir(join(homeActive, 'workspace'), { recursive: true })
    const backed = createJsonBackedRegistry(storageFile, {
      global: { workspaceIds: ['ws-active', 'ws-missing'] },
      tables: {
        workspaces: {
          'ws-active': { path: join(homeActive, 'workspace'), title: 'Chief (chief-active)', sessionIds: [] },
          'ws-missing': { path: join(homeMissing, 'workspace'), title: 'Chief', sessionIds: [] },
        },
      },
    })
    await backed.init()
    await chmod(storagesDir, 0o555)
    await assert.rejects(
      reconcileChiefWorkspaces({
        ctx: { workspaceRegistry: backed.registry },
        directory: homeActive,
        activeWorkspaceId: 'ws-active',
        dshHome: root,
      }),
      /EACCES|EPERM/,
    )
    const liveDoc = await backed.readPersisted()
    assert.deepEqual(liveDoc.global.workspaceIds, ['ws-active', 'ws-missing'])
  } finally {
    await chmod(storagesDir, 0o755).catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})
