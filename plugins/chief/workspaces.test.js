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
      knownWorkspaceIds: new Set(['ws-a', 'ws-b', 'ws-c']),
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
      confirmed: true,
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
        knownWorkspaceIds: new Set(['ws-missing']),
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
        knownWorkspaceIds: new Set(['ws-missing']),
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

test('unconfirmed legacy missing workspaces are surfaced for review instead of auto-deleted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'chief-ws-unconfirmed-'))
  try {
    const storagesDir = join(root, 'storages')
    await mkdir(storagesDir, { recursive: true })
    const storageFile = join(storagesDir, 'workspace.json')
    const homeActive = join(root, 'chief-active')
    const unmounted = join(root, 'ordinary-unmounted')
    await mkdir(join(homeActive, 'workspace'), { recursive: true })

    const backed = createJsonBackedRegistry(storageFile, {
      global: { workspaceIds: ['ws-active', 'ws-unmounted'] },
      tables: {
        workspaces: {
          'ws-active': { path: join(homeActive, 'workspace'), title: 'Chief (chief-active)', sessionIds: ['s-active'] },
          'ws-unmounted': { path: join(unmounted, 'workspace'), title: 'Chief', sessionIds: ['s-ordinary'] },
        },
      },
    })
    await backed.init()

    const report = await reconcileChiefWorkspaces({
      ctx: { workspaceRegistry: backed.registry },
      directory: homeActive,
      activeWorkspaceId: 'ws-active',
      knownWorkspaceIds: new Set(['ws-active']),
      dshHome: root,
    })

    assert.equal(report.removed.length, 0)
    assert.equal(report.backupPath, null)
    assert.equal(report.stale.length, 1)
    assert.deepEqual(report.stale[0], {
      id: 'ws-unmounted',
      path: join(unmounted, 'workspace'),
      title: 'Chief',
      sessionCount: 1,
      empty: false,
      confirmed: false,
      missingDir: true,
    })
    assert.deepEqual((await backed.readPersisted()).global.workspaceIds, ['ws-active', 'ws-unmounted'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('manual stale cleanup respects previewed targetIds and never deletes unreadable workspaces', async () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const root = await mkdtemp(join(tmpdir(), 'chief-ws-targets-'))
  const blockedParent = join(root, 'blocked-home')
  try {
    const storagesDir = join(root, 'storages')
    await mkdir(storagesDir, { recursive: true })
    const storageFile = join(storagesDir, 'workspace.json')
    const homeActive = join(root, 'chief-active')
    const homeStaleA = join(root, 'chief-stale-a')
    const homeStaleB = join(root, 'chief-stale-b')
    await mkdir(join(homeActive, 'workspace'), { recursive: true })
    await mkdir(join(homeStaleA, 'workspace'), { recursive: true })
    await mkdir(join(homeStaleB, 'workspace'), { recursive: true })
    await mkdir(join(blockedParent, 'workspace'), { recursive: true })
    await chmod(blockedParent, 0o000)

    const backed = createJsonBackedRegistry(storageFile, {
      global: { workspaceIds: ['ws-active', 'ws-stale-a', 'ws-stale-b', 'ws-blocked'] },
      tables: {
        workspaces: {
          'ws-active': { path: join(homeActive, 'workspace'), title: 'Chief (chief-active)', sessionIds: ['s-active'] },
          'ws-stale-a': { path: join(homeStaleA, 'workspace'), title: 'Chief (chief-stale-a · 旧)', sessionIds: ['s-a'] },
          'ws-stale-b': { path: join(homeStaleB, 'workspace'), title: 'Chief (chief-stale-b · 旧)', sessionIds: ['s-b'] },
          'ws-blocked': { path: join(blockedParent, 'workspace'), title: 'Chief', sessionIds: ['s-blocked'] },
        },
      },
    })
    await backed.init()

    // Even when scope='stale', passing targetIds=['ws-stale-a'] only deletes ws-stale-a;
    // ws-stale-b is kept and ws-blocked is skipped as unreadable.
    const targeted = await cleanupStaleChiefWorkspaces({
      ctx: { workspaceRegistry: backed.registry },
      directory: homeActive,
      activeWorkspaceId: 'ws-active',
      knownWorkspaceIds: new Set(['ws-active', 'ws-stale-a', 'ws-stale-b', 'ws-blocked']),
      dshHome: root,
      scope: 'stale',
      targetIds: ['ws-stale-a', 'ws-blocked'],
    })
    assert.deepEqual(targeted.removed.map(r => r.id), ['ws-stale-a'])
    assert.deepEqual(targeted.stale.map(s => s.id), ['ws-stale-b'])
    assert.deepEqual(targeted.unreadable.map(u => u.id), ['ws-blocked'])
    assert.ok(targeted.error?.includes('unreadable'))
    assert.deepEqual((await backed.readPersisted()).global.workspaceIds, ['ws-active', 'ws-stale-b', 'ws-blocked'])
  } finally {
    await chmod(blockedParent, 0o755).catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})

test('board cleanupError survives polling renders and cleanup buttons send displayed targetIds', async () => {
  const { createBoard } = await import('./board.js')
  const makeEl = tag => {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      hidden: false,
      disabled: false,
      type: '',
      onclick: null,
      children: [],
      attributes: new Map(),
      set innerHTML(val) {
        this._innerHTML = val
        if (String(val).includes('chief-project-board')) {
          const summary = makeEl('p'); summary.className = 'chief-summary'
          const recovery = makeEl('p'); recovery.className = 'chief-recovery'
          const workspaces = makeEl('div'); workspaces.className = 'chief-workspaces'; workspaces.hidden = true
          const cleanupError = makeEl('div'); cleanupError.className = 'chief-cleanup-error'; cleanupError.hidden = true
          const error = makeEl('p'); error.className = 'chief-error'
          const cards = makeEl('div'); cards.className = 'chief-cards'
          this.children = [summary, recovery, workspaces, cleanupError, error, cards]
        }
      },
      setAttribute(k, v) { this.attributes.set(k, v) },
      append(...nodes) { this.children.push(...nodes) },
      replaceChildren(...nodes) { this.children = [...nodes] },
      querySelector(sel) {
        if (sel.startsWith('.')) {
          const cls = sel.slice(1)
          const queue = [...this.children]
          while (queue.length) {
            const node = queue.shift()
            if (node.className === cls) return node
            if (node.children) queue.push(...node.children)
          }
        }
        return null
      },
    }
    return el
  }
  const oldDoc = globalThis.document
  globalThis.document = {
    createElement(tag) {
      return makeEl(tag)
    },
  }
  try {
    const calls = []
    const board = createBoard({
      async onCleanupWorkspaces(payload) { calls.push(payload) },
    })
    const state = {
      projects: [],
      memoryError: '',
      workspaceStatus: {
        stale: [
          { id: 'ws-e1', title: 'Chief (a · 旧)', path: '/a', sessionCount: 0, empty: true, confirmed: true },
          { id: 'ws-s1', title: 'Chief (b · 旧)', path: '/b', sessionCount: 2, empty: false, confirmed: true },
        ],
        removed: [],
      },
    }
    board.render(state)
    board.cleanupError('清理失败：备份目录只读')
    // Polling render must NOT overwrite cleanupError banner.
    board.render(state)
    const banner = board.root.querySelector('.chief-cleanup-error')
    assert.equal(banner.hidden, false)
    assert.equal(banner.children[0].textContent, '清理失败：备份目录只读')

    // Click dismiss button clears the banner.
    banner.children[1].onclick()
    assert.equal(banner.hidden, true)

    // Clicking the buttons sends exact displayed targetIds.
    const actions = board.root.querySelector('.chief-workspace-actions')
    await actions.children[0].onclick()
    await actions.children[1].onclick()
    assert.deepEqual(calls, [
      { scope: 'empty', targetIds: ['ws-e1'] },
      { scope: 'stale', targetIds: ['ws-e1', 'ws-s1'] },
    ])
  } finally {
    globalThis.document = oldDoc
  }
})

test('backup verification refuses cleanup when workspace.json does not match live target IDs, and honors custom storageRoot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'chief-ws-storage-'))
  try {
    const defaultStorages = join(root, 'storages')
    const customStorages = join(root, 'custom-storage')
    await mkdir(defaultStorages, { recursive: true })
    await mkdir(customStorages, { recursive: true })
    const homeActive = join(root, 'chief-active')
    const homeOld = join(root, 'chief-old')
    await mkdir(join(homeActive, 'workspace'), { recursive: true })
    await mkdir(join(homeOld, 'workspace'), { recursive: true })

    // Default storages/workspace.json has stale unrelated content (does not contain ws-old).
    await writeFile(join(defaultStorages, 'workspace.json'), JSON.stringify({
      global: { workspaceIds: ['ws-unrelated'] },
      tables: { workspaces: { 'ws-unrelated': { path: '/elsewhere', title: 'Other', sessionIds: [] } } },
    }, null, 2))

    // Live registry actually persists to customStorages/workspace.json.
    const backed = createJsonBackedRegistry(join(customStorages, 'workspace.json'), {
      global: { workspaceIds: ['ws-active', 'ws-old'] },
      tables: {
        workspaces: {
          'ws-active': { path: join(homeActive, 'workspace'), title: 'Chief (chief-active)', sessionIds: ['s1'] },
          'ws-old': { path: join(homeOld, 'workspace'), title: 'Chief (chief-old · 旧)', sessionIds: [] },
        },
      },
    })
    await backed.init()

    // Without custom storageRoot, backup verification sees ws-old is missing from default workspace.json and aborts.
    await assert.rejects(
      cleanupStaleChiefWorkspaces({
        ctx: { workspaceRegistry: backed.registry },
        directory: homeActive,
        activeWorkspaceId: 'ws-active',
        knownWorkspaceIds: new Set(['ws-active', 'ws-old']),
        dshHome: root,
        scope: 'empty',
        targetIds: ['ws-old'],
      }),
      /live target workspace\(s\) \[ws-old\] not found/,
    )
    assert.deepEqual((await backed.readPersisted()).global.workspaceIds, ['ws-active', 'ws-old'])

    // When host exposes storage.root, backup targets customStorages/workspace.json and succeeds.
    const cleaned = await cleanupStaleChiefWorkspaces({
      ctx: { workspaceRegistry: backed.registry, storage: { root: customStorages } },
      directory: homeActive,
      activeWorkspaceId: 'ws-active',
      knownWorkspaceIds: new Set(['ws-active', 'ws-old']),
      dshHome: root,
      scope: 'empty',
      targetIds: ['ws-old'],
    })
    assert.deepEqual(cleaned.removed.map(r => r.id), ['ws-old'])
    assert.ok(cleaned.backupPath?.startsWith(customStorages))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('unconfirmed legacy workspaces keep their persisted title untouched, previousHomes discovers pre-upgrade homes, and partial delete failures preserve removed + backupPath', async () => {
  const root = await mkdtemp(join(tmpdir(), 'chief-ws-partial-'))
  const externalPrev = await mkdtemp(join(tmpdir(), 'chief-prev-external-'))
  try {
    const storagesDir = join(root, 'storages')
    await mkdir(storagesDir, { recursive: true })
    const storageFile = join(storagesDir, 'workspace.json')
    const homeActive = join(root, 'chief-active')
    const homeLegacy = join(root, 'maybe-ordinary')
    const homeDelA = join(root, 'chief-del-a')
    const homeDelB = join(root, 'chief-del-b')
    await mkdir(join(homeActive, 'workspace'), { recursive: true })
    await mkdir(join(homeLegacy, 'workspace'), { recursive: true })
    await mkdir(join(externalPrev, 'workspace'), { recursive: true })
    await mkdir(join(homeDelA, 'workspace'), { recursive: true })
    await mkdir(join(homeDelB, 'workspace'), { recursive: true })

    const backed = createJsonBackedRegistry(storageFile, {
      global: { workspaceIds: ['ws-active', 'ws-legacy', 'ws-prev-ext', 'ws-del-a', 'ws-del-b'] },
      tables: {
        workspaces: {
          'ws-active': { path: join(homeActive, 'workspace'), title: 'Chief (chief-active)', sessionIds: ['s1'] },
          'ws-legacy': { path: join(homeLegacy, 'workspace'), title: 'Chief', sessionIds: ['s-user'] },
          'ws-prev-ext': { path: join(externalPrev, 'workspace'), title: 'Chief', sessionIds: [] },
          'ws-del-a': { path: join(homeDelA, 'workspace'), title: 'Chief (chief-del-a · 旧)', sessionIds: [] },
          'ws-del-b': { path: join(homeDelB, 'workspace'), title: 'Chief (chief-del-b · 旧)', sessionIds: [] },
        },
      },
    })
    await backed.init()

    const rec = await reconcileChiefWorkspaces({
      ctx: { workspaceRegistry: backed.registry },
      directory: homeActive,
      activeWorkspaceId: 'ws-active',
      knownWorkspaceIds: new Set(['ws-active', 'ws-del-a', 'ws-del-b']),
      previousHomes: [externalPrev],
      dshHome: root,
    })
    // Unconfirmed legacy workspace keeps original persisted title 'Chief' untouched.
    const live = await backed.readPersisted()
    assert.equal(live.tables.workspaces['ws-legacy'].title, 'Chief')
    assert.equal(rec.stale.find(s => s.id === 'ws-legacy')?.confirmed, false)
    // Pre-upgrade external home listed in previousHomes is discovered and confirmed.
    assert.equal(rec.stale.find(s => s.id === 'ws-prev-ext')?.confirmed, true)
    assert.match(live.tables.workspaces['ws-prev-ext'].title, /· 旧\)$/)

    // Partial failure: first delete succeeds, second throws -> returns removed + backupPath + partialError.
    const flakyRegistry = {
      ...backed.registry,
      async delete(id) {
        if (id === 'ws-del-b') throw new Error('disk write failed')
        return backed.registry.delete(id)
      },
    }
    const partial = await cleanupStaleChiefWorkspaces({
      ctx: { workspaceRegistry: flakyRegistry },
      directory: homeActive,
      activeWorkspaceId: 'ws-active',
      knownWorkspaceIds: new Set(['ws-active', 'ws-del-a', 'ws-del-b']),
      dshHome: root,
      scope: 'empty',
      targetIds: ['ws-del-a', 'ws-del-b'],
    })
    assert.deepEqual(partial.removed.map(r => r.id), ['ws-del-a'])
    assert.ok(partial.backupPath)
    assert.match(partial.partialError ?? '', /disk write failed/)
    assert.ok(partial.stale.some(s => s.id === 'ws-del-b'))
    assert.ok(!partial.stale.some(s => s.id === 'ws-del-a'))
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(externalPrev, { recursive: true, force: true })
  }
})
