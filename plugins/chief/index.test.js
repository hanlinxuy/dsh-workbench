import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { openStore } from './store.js'

// Exercise the actual plugin adapter without requiring a running DSH host.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-tools') return { url: 'data:text/javascript,export const defineTool = value => value', shortCircuit: true }
    return next(specifier, context)
  },
})
const { apply } = await import('./index.js')
hooks.deregister()

function host({ failRegister = false, failRelease = false, createGate, onPrompt, resolveError } = {}) {
  const effects = new Map()
  const events = new Map()
  const stats = { restrict: 0, released: 0, registrations: 0, created: 0 }
  let route, tool
  const agent = { id: 'chief', ctx: { tools: {
    restrict() { stats.restrict++; return () => { stats.released++ } },
    register(value) {
      stats.registrations++
      if (failRegister) throw new Error('registration failed')
      tool = value
      return () => { if (failRelease) throw new Error('tool release failed') }
    },
  } }, session: {} }
  const ctx = {
    subprocess: {
      spawn(spec) {
        let output
        return {
          done: promisify(execFile)(spec.argv[0], spec.argv.slice(1), {cwd:spec.cwd, signal:spec.signal}).then(r=>{output=r.stdout;return {exitCode:0}}),
          collected: {stdout:{readFrom:()=>({text:output,lossy:false})}},
        }
      },
    },
    effect(setup, name) { const dispose = setup(); effects.set(name, { setup, dispose }) },
    on(name, callback) { events.set(name, callback) },
    agents: { list: () => [agent] },
    tools: { guard() {} },
    systemPrompt: { section: () => () => {} },
    connection: { fetch: { register(value) { route = value; return () => {} } } },
    workspaceRegistry: { resolveByPath: async () => ({ id: 'workspace' }) },
    sessionController: {
      async create() { stats.created++; if (createGate) await createGate.promise; return { sessionId: 'project' } },
      resolveAgent: async id => {
        const error = resolveError?.(id)
        return error ? { error } : { agent: id === agent.id ? agent : { ...agent, id } }
      },
      inspect: async () => ({ events: [] }),
      prompt: async value => { await onPrompt?.(value, stats) },
    },
    sessionTitle: { rename: async () => {} },
    agentPresets: { composedPreset: () => 'independent-chief' },
  }
  return { ctx, effects, stats, events, agent, get tool() { return tool },
    async request(endpoint, payload) { return (await route.fetch(new Request('http://localhost/api/independent-chief', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json() },
  }
}

async function eventually(work) {
  for (let i = 0; i < 200; i++) {
    const value = await work()
    if (value) return value
    await setTimeout(5)
  }
  throw new Error('Expected asynchronous state was not reached')
}

async function fixture(options, projects = []) {
  const dir = await mkdtemp(join(tmpdir(), 'chief-adapter-'))
  await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 1, chiefSessionId: 'chief', projects, route: null }))
  const mock = host(options)
  apply(mock.ctx, { home: dir })
  return { dir, mock, effect: mock.effects.get('independent chief store') }
}

test('actual effect reentry creates only one initialization and duplicate cleanup is harmless', async () => {
  const { dir, mock, effect } = await fixture()
  const second = effect.setup()
  try {
    await eventually(async () => (await mock.request('state')).ok)
    assert.equal(mock.stats.registrations, 1)
    for (const action of ['remember', 'review', 'dispatch', 'select']) {
      await assert.rejects(mock.tool.execute({ action, name: 'P' }, { agent: { id: 'project-worker' } }), /Only the configured Chief/)
    }
    await effect.dispose()
    assert.equal((await mock.request('state')).ok, true)
    await second()
    await second()
    assert.equal(mock.stats.released, 1)
    const next = await openStore(dir)
    await next.close()
  } finally { await effect.dispose(); await second(); await rm(dir, { recursive: true, force: true }) }
})

test('registration failure releases lease but remains fail-closed until effect disposal', async () => {
  const { dir, mock, effect } = await fixture({ failRegister: true })
  try {
    const result = await eventually(async () => { const value = await mock.request('state'); return value.error?.message.includes('registration failed') && value })
    assert.equal(result.ok, false)
    assert.equal(mock.stats.restrict, 1)
    assert.equal(mock.stats.released, 0)
    const recreated = { ...mock.agent }
    assert.throws(() => mock.events.get('agent/created')({ agent: recreated }), /registration failed/)
    assert.equal(mock.stats.restrict, 2)
    assert.equal(mock.stats.released, 0)
    const next = await openStore(dir)
    await next.close()
    await effect.dispose()
    assert.equal(mock.stats.released, 2)
  } finally { await effect.dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('recovery notification starts only after deny-all Chief restrictions are installed', async () => {
  let notifications = 0
  const project = { id: 'p', name: 'P', sessionId: 'project', owner: 'chief', seen: [], job: { requestId: 'request', status: 'completed', text: 'done', notification: 'pending' } }
  const { dir, mock, effect } = await fixture({ onPrompt: async (_value, stats) => { notifications++; assert.equal(stats.restrict, 1); assert.equal(stats.registrations, 1); assert.equal(stats.released, 0) } }, [project])
  try {
    await eventually(async () => (await mock.request('state')).ok)
    assert.equal(notifications, 1)
  } finally { await effect.dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('tool disposer failure cannot leak the SQLite writer lease', async () => {
  const { dir, mock, effect } = await fixture({ failRelease: true })
  try {
    await eventually(async () => (await mock.request('state')).ok)
    await assert.rejects(effect.dispose(), /Chief tool cleanup failed/)
    assert.equal(mock.stats.released, 1)
    const next = await openStore(dir)
    await next.close()
  } finally { await effect.dispose().catch(() => {}); await rm(dir, { recursive: true, force: true }) }
})

test('teardown drains an admitted register before releasing its lease and tool restrictions', async () => {
  const gate = Promise.withResolvers()
  const { dir, mock, effect } = await fixture({ createGate: gate })
  let operation
  try {
    await eventually(async () => (await mock.request('state')).ok)
    operation = mock.tool.execute({ action: 'register', name: 'P', directory: dir }, { agent: mock.agent })
    await eventually(() => mock.stats.created === 1)
    const closing = effect.dispose()
    await setImmediate()
    assert.equal(mock.stats.released, 0)
    await assert.rejects(openStore(dir), /locked/)
    await assert.rejects(mock.tool.execute({ action: 'list' }, { agent: mock.agent }), /not ready|stopping/)
    gate.resolve()
    await operation
    await closing
    const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
    assert.equal(state.projects[0].sessionId, 'project')
    assert.equal(mock.stats.released, 1)
  } finally { gate.resolve(); await operation?.catch(() => {}); await effect.dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('a missing Chief is rebuilt once and preserves project state and navigation across restart', async () => {
  const project = { id: 'p', name: 'P', sessionId: 'worker', owner: 'user', seen: [], job: null }
  const { dir, mock, effect } = await fixture({
    resolveError: id => id === 'chief' ? { code: 'session/not-found', message: 'session not found' } : undefined,
  }, [project])
  try {
    await eventually(async () => (await mock.request('state')).ok)
    const opened = await Promise.all([mock.request('open'), mock.request('open')])
    assert.equal(mock.stats.created, 1)
    assert.equal(mock.stats.registrations, 2)
    assert.equal(opened[0].value.chiefSessionId, 'project')
    assert.deepEqual(opened[0], opened[1])
    assert.equal((await mock.request('state')).value.sessionRecovery.recoveredFrom, 'chief')
    assert.deepEqual((await mock.request('state')).value.projects, [project])
    assert.equal(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).chiefSessionId, 'project')
    await effect.dispose()
    const dispose = effect.setup()
    try {
      await eventually(async () => (await mock.request('state')).ok)
      assert.equal(mock.stats.created, 1)
      assert.deepEqual(await mock.request('open'), opened[0])
      assert.equal((await mock.request('command', { line: '/home', sessionId: 'worker' })).value.sessionId, 'project')
    } finally { await dispose() }
  } finally { await effect.dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('a Chief lookup error other than session/not-found leaves the binding intact', async () => {
  const { dir, mock, effect } = await fixture({
    resolveError: () => ({ code: 'gateway/internal', message: 'storage unavailable' }),
  })
  try {
    await eventually(async () => (await mock.request('open')).error?.message.includes('storage unavailable'))
    assert.equal(mock.stats.created, 0)
    assert.equal(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).chiefSessionId, 'chief')
  } finally { await effect.dispose(); await rm(dir, { recursive: true, force: true }) }
})

test('switching Chief home distinguishes titles, cleans missing workspaces, and exposes reversible cleanup on board', async () => {
  const dshRoot = await mkdtemp(join(tmpdir(), 'chief-home-switch-'))
  const oldDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshRoot
  const homeA = join(dshRoot, 'home-a')
  const homeB = join(dshRoot, 'home-b')
  const homeC = join(dshRoot, 'home-c')
  const storages = join(dshRoot, 'storages')
  const storageFile = join(storages, 'workspace.json')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(storages, { recursive: true })
  await mkdir(join(homeB, 'workspace'), { recursive: true })
  await mkdir(homeC, { recursive: true })
  const doc = {
    global: { workspaceIds: ['ws-a', 'ws-b'] },
    tables: {
      workspaces: {
        'ws-a': { path: join(homeA, 'workspace'), title: 'Chief', sessionIds: [] },
        'ws-b': { path: join(homeB, 'workspace'), title: 'Chief', sessionIds: [] },
      },
    },
  }
  await writeFile(storageFile, JSON.stringify(doc, null, 2))
  await writeFile(join(dshRoot, 'independent-chief-workspaces.json'), JSON.stringify({ ids: ['ws-a', 'ws-b'] }, null, 2))
  const createdWorkspaces = []
  const sessionWorkspaces = []
  const makeEntity = id => ({
    get id() { return id },
    get path() { return doc.tables.workspaces[id].path },
    get title() { return doc.tables.workspaces[id].title },
    get sessionIds() { return doc.tables.workspaces[id].sessionIds },
    async setTitle(next) { doc.tables.workspaces[id].title = next; await writeFile(storageFile, JSON.stringify(doc, null, 2)) },
    async status() {
      const { stat } = await import('node:fs/promises')
      try { return (await stat(doc.tables.workspaces[id].path)).isDirectory() ? 'ok' : 'missing-dir' }
      catch { return 'missing-dir' }
    },
  })
  const mock = host()
  mock.ctx.workspaceRegistry = {
    list: () => doc.global.workspaceIds.map(makeEntity),
    resolveByPath: async target => {
      const id = doc.global.workspaceIds.find(entry => doc.tables.workspaces[entry].path === target)
      return id ? makeEntity(id) : undefined
    },
    create: async (target, title) => {
      const id = `ws-created-${createdWorkspaces.length + 1}`
      createdWorkspaces.push({ id, target, title })
      doc.tables.workspaces[id] = { path: target, title, sessionIds: [] }
      doc.global.workspaceIds.unshift(id)
      await writeFile(storageFile, JSON.stringify(doc, null, 2))
      return makeEntity(id)
    },
    delete: async id => {
      if (!doc.tables.workspaces[id]) return false
      doc.global.workspaceIds = doc.global.workspaceIds.filter(entry => entry !== id)
      delete doc.tables.workspaces[id]
      await writeFile(storageFile, JSON.stringify(doc, null, 2))
      return true
    },
  }
  mock.ctx.sessionController.create = async spec => {
    sessionWorkspaces.push(spec.workspaceId)
    return { sessionId: 'chief-c' }
  }
  apply(mock.ctx, { home: homeC })
  const effect = mock.effects.get('independent chief store')
  try {
    await eventually(async () => (await mock.request('state')).ok)
    assert.equal(createdWorkspaces.length, 1)
    assert.equal(createdWorkspaces[0].title, 'Chief (home-c)')
    assert.deepEqual(sessionWorkspaces, ['ws-created-1'])
    const board = (await mock.request('board')).value
    assert.equal(board.internalWorkspaceId, 'ws-created-1')
    assert.deepEqual(board.workspaceStatus.removed.map(w => w.id), ['ws-a'])
    assert.ok(board.workspaceStatus.backupPath)
    assert.equal(board.workspaceStatus.stale.length, 1)
    assert.equal(board.workspaceStatus.stale[0].title, 'Chief (home-b · 旧)')
    assert.deepEqual(doc.global.workspaceIds, ['ws-created-1', 'ws-b'])

    // Calling 'open' after startup must preserve the previous cleanup record and backupPath.
    const opened = (await mock.request('open')).value
    assert.deepEqual(opened.workspaceStatus.removed.map(w => w.id), ['ws-a'])
    assert.equal(opened.workspaceStatus.backupPath, board.workspaceStatus.backupPath)

    // Invalid targetIds (non-array) and stale without targetIds must be rejected at HTTP boundary.
    const invalidTargets = await mock.request('cleanup-workspaces', { scope: 'stale', targetIds: 'ws-b' })
    assert.equal(invalidTargets.ok, false)
    assert.match(invalidTargets.error.message, /Invalid targetIds/)
    const missingTargets = await mock.request('cleanup-workspaces', { scope: 'stale' })
    assert.equal(missingTargets.ok, false)
    assert.match(missingTargets.error.message, /targetIds array is required/)

    const cleaned = (await mock.request('cleanup-workspaces', { scope: 'empty', targetIds: ['ws-b'] })).value
    assert.deepEqual(cleaned.removed.map(w => w.id), ['ws-b'])
    assert.deepEqual(cleaned.stale, [])
    assert.ok(cleaned.backupPath)
    assert.deepEqual(doc.global.workspaceIds, ['ws-created-1'])
    assert.deepEqual(Object.keys(doc.tables.workspaces), ['ws-created-1'])
  } finally {
    await effect.dispose()
    if (oldDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldDshHome
    await rm(dshRoot, { recursive: true, force: true })
  }
})

test('confirmed Chief workspace ownership persists across custom config.home directories outside DSH_HOME', async () => {
  const dshRoot = await mkdtemp(join(tmpdir(), 'chief-dsh-ledger-'))
  const externalRoot = await mkdtemp(join(tmpdir(), 'chief-external-homes-'))
  const oldDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshRoot
  const customHomeA = join(externalRoot, 'custom-alpha')
  const customHomeB = join(externalRoot, 'custom-beta')
  const storages = join(dshRoot, 'storages')
  const storageFile = join(storages, 'workspace.json')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(storages, { recursive: true })
  await mkdir(customHomeA, { recursive: true })
  await mkdir(customHomeB, { recursive: true })

  const doc = { global: { workspaceIds: [] }, tables: { workspaces: {} } }
  await writeFile(storageFile, JSON.stringify(doc, null, 2))
  let nextWsId = 1
  let nextSessId = 1
  const makeEntity = id => ({
    get id() { return id },
    get path() { return doc.tables.workspaces[id].path },
    get title() { return doc.tables.workspaces[id].title },
    get sessionIds() { return doc.tables.workspaces[id].sessionIds },
    async setTitle(next) { doc.tables.workspaces[id].title = next; await writeFile(storageFile, JSON.stringify(doc, null, 2)) },
  })
  const makeRegistry = () => ({
    list: () => doc.global.workspaceIds.map(makeEntity),
    resolveByPath: async target => {
      const id = doc.global.workspaceIds.find(entry => doc.tables.workspaces[entry].path === target)
      return id ? makeEntity(id) : undefined
    },
    create: async (target, title) => {
      const id = `ws-ext-${nextWsId++}`
      doc.tables.workspaces[id] = { path: target, title, sessionIds: [] }
      doc.global.workspaceIds.unshift(id)
      await writeFile(storageFile, JSON.stringify(doc, null, 2))
      return makeEntity(id)
    },
    delete: async id => {
      if (!doc.tables.workspaces[id]) return false
      doc.global.workspaceIds = doc.global.workspaceIds.filter(entry => entry !== id)
      delete doc.tables.workspaces[id]
      await writeFile(storageFile, JSON.stringify(doc, null, 2))
      return true
    },
  })

  const mock1 = host()
  mock1.ctx.workspaceRegistry = makeRegistry()
  mock1.ctx.sessionController.create = async ({ workspaceId }) => {
    const sessionId = `chief-ext-${nextSessId++}`
    doc.tables.workspaces[workspaceId].sessionIds.push(sessionId)
    await writeFile(storageFile, JSON.stringify(doc, null, 2))
    return { sessionId }
  }
  apply(mock1.ctx, { home: customHomeA })
  const effect1 = mock1.effects.get('independent chief store')

  let effect2
  try {
    await eventually(async () => (await mock1.request('state')).ok)
    const board1 = (await mock1.request('board')).value
    assert.equal(board1.internalWorkspaceId, 'ws-ext-1')
    assert.equal(doc.tables.workspaces['ws-ext-1'].title, 'Chief (custom-alpha)')
    await effect1.dispose()

    // Switch to a completely different custom config.home outside DSH_HOME.
    const mock2 = host()
    mock2.ctx.workspaceRegistry = makeRegistry()
    mock2.ctx.sessionController.create = async ({ workspaceId }) => {
      const sessionId = `chief-ext-${nextSessId++}`
      doc.tables.workspaces[workspaceId].sessionIds.push(sessionId)
      await writeFile(storageFile, JSON.stringify(doc, null, 2))
      return { sessionId }
    }
    apply(mock2.ctx, { home: customHomeB })
    effect2 = mock2.effects.get('independent chief store')
    await eventually(async () => (await mock2.request('state')).ok)

    const board2 = (await mock2.request('board')).value
    assert.equal(board2.internalWorkspaceId, 'ws-ext-2')
    assert.equal(doc.tables.workspaces['ws-ext-2'].title, 'Chief (custom-beta)')
    // The previous custom-home workspace outside DSH_HOME is recognized via the DSH_HOME ledger.
    assert.equal(board2.workspaceStatus.stale.length, 1)
    assert.equal(board2.workspaceStatus.stale[0].id, 'ws-ext-1')
    assert.equal(board2.workspaceStatus.stale[0].title, 'Chief (custom-alpha · 旧)')
    assert.equal(board2.workspaceStatus.stale[0].confirmed, true)

    // Removing the old custom-home directory triggers confirmed auto-cleanup on next open.
    await rm(customHomeA, { recursive: true, force: true })
    const opened = (await mock2.request('open')).value
    assert.deepEqual(opened.workspaceStatus.removed.map(w => w.id), ['ws-ext-1'])
    assert.equal(opened.workspaceStatus.stale.length, 0)
    assert.ok(opened.workspaceStatus.backupPath)
  } finally {
    await effect2?.dispose()
    await effect1.dispose().catch(() => {})
    if (oldDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldDshHome
    await rm(dshRoot, { recursive: true, force: true })
    await rm(externalRoot, { recursive: true, force: true })
  }
})
