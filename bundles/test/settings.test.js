import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const hooks=registerHooks({resolve(specifier,ctx,next){if(specifier==='@deepseek-ai/dsh-tools')return {url:'data:text/javascript,export const defineTool=x=>x',shortCircuit:true};if(specifier==='@deepseek-ai/dsh-atomic-write')return {url:'data:text/javascript,export const withFileLock=async(p,fn)=>fn()',shortCircuit:true};return next(specifier,ctx)}})
const {apply}=await import('../settings/runtime.js');hooks.deregister()
for(const live of [true,false,'failed'])test(`settings migration uses host profile, preserves config and reports ${live?'live reload':'restart required'}`,async()=>{
 const profile=await mkdtemp(join(tmpdir(),'wb-settings-'))
 try{
  await mkdir(join(profile,'node_modules/dsh-x-memory'),{recursive:true})
  await writeFile(join(profile,'node_modules/dsh-x-memory/package.json'),JSON.stringify({dsh:{bundle:{patch:'patch.yml'}}}))
  await writeFile(join(profile,'node_modules/dsh-x-memory/patch.yml'),'- insert:\n    - id: x-memory\n      name: dsh-x-memory\n')
  await writeFile(join(profile,'package.json'),JSON.stringify({dependencies:{'dsh-x-memory':'0.1.1'},dsh:{profile:{bundles:['dsh-x-memory','dsh-workbench-core']}}}))
  await writeFile(join(profile,'cordis.patch.yml'),'- id: x-memory\n  config:\n    autoInject: false\n')
  let route,running=true,exclusive=0,reloaded=0
  await apply({tools:{definitions:()=>[]},systemPrompt:{section(){}},provide(){},configEditor:{documentPath:join(profile,'cordis.patch.yml'),configuration:()=>[]},effect(fn){fn()},connection:{fetch:{register(r){route=r}}},sessionController:{list:async()=>({items:[{running}]})},get:()=>live?{runExclusive:async fn=>{exclusive++;return fn()},reconcileProfile:async()=>{reloaded++;if(live==='failed')throw Error('reload unavailable');return {warnings:[],pending:[]}}}:undefined})
  const request=async action=>(await route.fetch(new Request('http://localhost/api/workbench-settings',{method:'POST',body:JSON.stringify({action})}))).json()
  assert.match((await request('migrate')).error.message,/任务正在运行/)
  running=false
  const result=await request('migrate');assert.equal(result.ok,true);assert.equal(result.value.application,live===true?'applied':'restart-required');assert.equal(exclusive,live?1:0);assert.equal(reloaded,live?1:0)
  assert.match(await readFile(join(profile,'cordis.patch.yml'),'utf8'),/autoInject: false/)
  assert.equal((await request('migrate')).value.application,'unchanged')
  assert.equal((await request('arbitrary-command')).ok,false)
 }finally{await rm(profile,{recursive:true,force:true})}
})

test('Windows retry uses native pnpm, failure remains visible and a missing package never becomes ready',async()=>{
 const platform=Object.getOwnPropertyDescriptor(process,'platform'),arch=Object.getOwnPropertyDescriptor(process,'arch')
 const profile=await mkdtemp(join(tmpdir(),'wb-pwsh-retry-'))
 let route,calls=0,result={exitCode:1},writes=0
 try{
  await writeFile(join(profile,'package.json'),JSON.stringify({dependencies:{},dsh:{profile:{bundles:['dsh-workbench-core']}}}))
  await writeFile(join(profile,'cordis.patch.yml'),'[]\n')
  Object.defineProperty(process,'platform',{value:'win32'});Object.defineProperty(process,'arch',{value:'x64'})
  const manager={runPnpm:async args=>{calls++;assert.deepEqual(args,['add','--save-optional','--save-exact','@dsh-ops/pwsh-win32-x64@0.2.1']);return result}}
  const shell={config:{pwshPath:{get:()=>undefined}},pwshPath:'missing-pwsh'}
  await apply({provide(){},inject(){},tools:{definitions:()=>[]},systemPrompt:{section(){}},credentials:{},
   configEditor:{documentPath:join(profile,'cordis.patch.yml'),configuration:()=>[{entry:{options:{id:'shell'}},override:{},inherited:{}}],edit:async()=>{writes++}},
   effect(fn){fn()},connection:{fetch:{register(r){route=r}}},sessionController:{list:async()=>({items:[]})},
   subprocess:{spawn:()=>({done:Promise.resolve({exitCode:1}),collected:{stdout:{readFrom:()=>({text:''})},stderr:{readFrom:()=>({text:''})}}})},
   get:name=>({pluginManager:manager,shell}[name]),
  })
  const request=async action=>(await route.fetch(new Request('http://localhost/api/workbench-settings',{method:'POST',body:JSON.stringify({action})}))).json()
  assert.equal((await request('install-pwsh')).value.status,'running')
  await new Promise(resolve=>setTimeout(resolve,10))
  const failed=await request('status');assert.equal(failed.value.installation.status,'failed');assert.match(failed.value.installation.message,/下载失败/)
  result={exitCode:0};await request('install-pwsh');await new Promise(resolve=>setTimeout(resolve,10))
  assert.ok(['missing','invalid'].includes((await request('status')).value.installation.status))
  assert.equal(calls,2);assert.equal(writes,0)
 }finally{Object.defineProperty(process,'platform',platform);Object.defineProperty(process,'arch',arch);await rm(profile,{recursive:true,force:true})}
})

test('settings status and budget section work on a DSH 0.2.3 host exposing only tools.getAll()',async()=>{
 const profile=await mkdtemp(join(tmpdir(),'wb-settings-023-'))
 try{
  await writeFile(join(profile,'package.json'),JSON.stringify({dependencies:{},dsh:{profile:{bundles:['dsh-workbench-core']}}}))
  await writeFile(join(profile,'cordis.patch.yml'),'[]\n')
  let route,section;const scopes=[]
  const tools={getAll:scope=>{scopes.push(scope);return [{name:'third_party',description:'abc'}]}}
  await apply({provide(){},inject(){},tools,systemPrompt:{section(s){section=s}},credentials:{},
   configEditor:{documentPath:join(profile,'cordis.patch.yml'),configuration:()=>[]},
   effect(fn){fn()},connection:{fetch:{register(r){if(r.path==='/api/workbench-settings')route=r}}},sessionController:{list:async()=>({items:[]})},get:()=>undefined})
  const status=await (await route.fetch(new Request('http://localhost/api/workbench-settings',{method:'POST',body:JSON.stringify({action:'status'})}))).json()
  assert.equal(status.ok,true,status.error?.message)
  assert.equal(status.value.capabilities.total,3)
  assert.deepEqual(status.value.capabilities.undeclared,['third_party'])
  const agent={}
  assert.equal(section.text({scope:agent,toolStep:{agent,declarations:[{name:'step_only',description:'12345'}]}}),'')
  assert.equal(section.text({scope:agent}),'')
  assert.deepEqual(scopes,[undefined,agent])
 }finally{await rm(profile,{recursive:true,force:true})}
})

// Mirrors DSH 0.2.3 boot/hmr: nesting is detected through AsyncLocalStorage,
// which timers created inside the transaction inherit.
const { AsyncLocalStorage } = await import('node:async_hooks')
function fakeHmr({exposeScope=true}={}){
 const executing=new AsyncLocalStorage();let operations=Promise.resolve()
 const hmr={runExclusive(operation){
  if(executing.getStore())return Promise.reject(new Error('HMR transactions cannot be nested'))
  const task=operations.then(()=>executing.run(true,operation));operations=task.catch(()=>{});return task
 }}
 if(exposeScope)hmr.executing=executing
 return hmr
}
async function windowsActivation(t,{exposeScope=true,managed}={}){
 const platform=Object.getOwnPropertyDescriptor(process,'platform'),arch=Object.getOwnPropertyDescriptor(process,'arch')
 const profile=await mkdtemp(join(tmpdir(),'wb-pwsh-hmr-'))
 t.after(async()=>{Object.defineProperty(process,'platform',platform);Object.defineProperty(process,'arch',arch);await rm(profile,{recursive:true,force:true})})
 await writeFile(join(profile,'package.json'),JSON.stringify({dependencies:{},dsh:{profile:{bundles:['dsh-workbench-core']}}}))
 await writeFile(join(profile,'cordis.patch.yml'),'[]\n')
 await mkdir(join(profile,'node_modules/@dsh-ops/pwsh-win32-x64/bin'),{recursive:true})
 await writeFile(join(profile,'node_modules/@dsh-ops/pwsh-win32-x64/package.json'),JSON.stringify({name:'@dsh-ops/pwsh-win32-x64',version:'0.2.1'}))
 if(managed!==undefined){await mkdir(join(profile,'.workbench-private'),{recursive:true});await writeFile(join(profile,'.workbench-private/pwsh-managed.json'),managed)}
 Object.defineProperty(process,'platform',{value:'win32'});Object.defineProperty(process,'arch',{value:'x64'})
 const hmr=fakeHmr({exposeScope}),row={entry:{options:{id:'shell'}},override:{},inherited:{}}
 const edits=[],routes={},disposers=[],nestedAttempts=[]
 const ctx={provide(){},inject(){},tools:{getAll:()=>[]},systemPrompt:{section(){}},credentials:{},
  configEditor:{documentPath:join(profile,'cordis.patch.yml'),configuration:()=>[row],
   edit:(entry,change)=>hmr.runExclusive(async()=>{row.override=change(row.override,row.inherited);edits.push(row.override.pwshPath)}).catch(error=>{nestedAttempts.push(error.message);throw error})},
  effect(fn){const dispose=fn();if(typeof dispose==='function')disposers.push(dispose)},
  connection:{fetch:{register(r){routes[r.path]=r;return()=>{delete routes[r.path]}}}},sessionController:{list:async()=>({items:[]})},
  subprocess:{spawn:({argv})=>{
   const stdout=argv[0].endsWith('pwsh.exe')?(argv.at(-1).includes('PSEdition')?'7.5.4|Core':'7.5.4'):''
   return {done:Promise.resolve({exitCode:stdout?0:1}),collected:{stdout:{readFrom:()=>({text:stdout})},stderr:{readFrom:()=>({text:''})}}}
  }},
  get:name=>({hmr,shell:{config:{pwshPath:{get:()=>undefined}},pwshPath:'pwsh'}}[name]),
 }
 const status=async()=>(await (await routes['/api/workbench-settings'].fetch(new Request('http://localhost/api/workbench-settings',{method:'POST',body:JSON.stringify({action:'status'})}))).json())
 const settle=()=>new Promise(resolve=>setTimeout(resolve,50))
 return {profile,hmr,row,edits,routes,disposers,nestedAttempts,status,settle,activate:({disposeInside=false}={})=>hmr.runExclusive(async()=>{
  // Sanity: the fixture really reproduces the DSH 0.2.3 failure mode.
  await assert.rejects(ctx.configEditor.edit(row.entry,c=>c),/HMR transactions cannot be nested/);nestedAttempts.length=0
  const {apply:activate}=await import('../settings/runtime.js');await activate(ctx,{})
  assert.deepEqual(edits,[],'no Shell edit inside the activation transaction')
  if(disposeInside)for(const dispose of disposers)await dispose()
  await settle()// timers fired while the transaction is still open must not edit either
  assert.deepEqual(edits,[]);if(exposeScope)assert.deepEqual(nestedAttempts,[])
 })}
}
const bundled=join('node_modules','@dsh-ops','pwsh-win32-x64','bin','pwsh.exe')

test('Windows activation inside an HMR transaction defers bundled pwsh reconcile until after apply()',async t=>{
 const f=await windowsActivation(t)
 await f.activate()
 for(const path of ['/api/workbench-settings','/api/workbench-intranet','/api/workbench-credentials','/api/workbench-storage'])assert.ok(f.routes[path],path)
 await f.settle()
 assert.equal(f.edits.length,1);assert.ok(f.edits[0].endsWith(bundled));assert.deepEqual(f.nestedAttempts,[])
 const value=(await f.status()).value
 assert.equal(value.pwsh.automatic.status,'ready');assert.equal(value.pwsh.automatic.source,'workbench')
 assert.deepEqual(JSON.parse(await readFile(join(f.profile,'.workbench-private/pwsh-managed.json'),'utf8')),{path:f.edits[0]})
})

test('disposing settings before the deferred reconcile runs cancels it without editing config',async t=>{
 const f=await windowsActivation(t)
 await f.activate({disposeInside:true})
 await f.settle()
 assert.deepEqual(f.edits,[]);assert.deepEqual(f.nestedAttempts,[])
})

test('without an HMR scope escape, a nested-transaction error is surfaced as status and retried on request',async t=>{
 const f=await windowsActivation(t,{exposeScope:false})
 await f.activate()
 await f.settle()
 assert.deepEqual(f.edits,[]);assert.equal(f.nestedAttempts.length,1)
 const value=(await f.status()).value// request context is outside the transaction
 assert.equal(value.pwsh.automatic.status,'ready');assert.equal(f.edits.length,1)
})

test('leftover pwsh-managed.json after uninstall/reinstall is reconciled without resurrecting stale state',async t=>{
 const stale=await windowsActivation(t,{managed:JSON.stringify({path:'C:\\old\\pwsh.exe',previous:'C:\\stale\\pwsh.exe'})})
 await stale.activate();await stale.settle()
 assert.equal(stale.edits.length,1);assert.ok(stale.row.override.pwshPath.endsWith(bundled))
 assert.deepEqual(JSON.parse(await readFile(join(stale.profile,'.workbench-private/pwsh-managed.json'),'utf8')),{path:stale.edits[0]},'stale previous must not be kept')
 const corrupt=await windowsActivation(t,{managed:'{not json'})
 await corrupt.activate();await corrupt.settle()
 assert.equal((await corrupt.status()).value.pwsh.automatic.status,'ready')
})
