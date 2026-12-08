import test from 'node:test'
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
const hooks=registerHooks({resolve(id,ctx,next){if(id==='@deepseek-ai/dsh-tools')return {url:'data:text/javascript,export const defineTool=x=>x',shortCircuit:true};return next(id,ctx)}})
const {apply,listTools}=await import('./index.js');hooks.deregister()
test('retired knowledge and vision never register even with legacy config',()=>{
 for(const enabled of [undefined,false,true]){
  const tools=[];apply({tools:{register:t=>tools.push(t)},effect(){}},{knowledge:{enabled,index:'/nonexistent/private-index.json'},vision:{enabled}} )
  assert.equal(tools.some(t=>['workbench_knowledge','workbench_vision'].includes(t.name)),false)
  assert.ok(tools.every(t=>t.description.length<=1300))
 }
})
test('read/navigation tool rejects interaction and disabling actions removes that capability',async()=>{
 const tools=[];apply({tools:{register:t=>tools.push(t)},effect(){}},{actionsEnabled:false})
 assert.equal(tools.some(t=>t.name==='workbench_browser_act'),false)
 await assert.rejects(tools.find(t=>t.name==='workbench_browser').execute({action:'click',target:'@e1'},{}),/not part/)
 const enabled=[];apply({tools:{register:t=>enabled.push(t)},effect(){}},{})
 assert.ok(enabled.some(t=>t.name==='workbench_browser_act'))
})
test('configured routes remain discoverable without optional site cards or credential disclosure',async()=>{
 const tools=[];apply({tools:{register:t=>tools.push(t)},effect(){}},{accounts:{employee:{}},sites:{portal:{account:'employee',allowedHosts:['portal.internal'],cookieRef:'SECRET_REF'}}})
 const tool=tools.find(t=>t.name==='workbench_browser')
 const result=await tool.execute({action:'site_list'},{})
 assert.equal(JSON.parse(result)[0].site,'portal');assert.doesNotMatch(result,/SECRET_REF/)
 assert.equal(JSON.parse(await tool.execute({action:'site_read',site:'portal'},{})).account,'employee')
 await assert.rejects(tool.execute({action:'site_verify',site:'portal'},{}),/reviewed/)
})
test('site cards gate on visible tools from a DSH 0.2.3 host exposing only tools.getAll()',async()=>{
 const {mkdtemp,writeFile,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path')
 const dir=await mkdtemp(join(tmpdir(),'browser-023-'))
 const card={site:'portal',version:'1',access:'web',login:'site-account',actions:['read'],requires:{tools:['workbench_browser'],presets:['intranet-core']},entry:'https://portal.example.invalid',identity:'Read the signed-in account label before acting.',steps:['Open the entry and inspect the current page.'],success:'Read the requested record identifier and state from its detail page.',pits:'Wait until the loading indicator disappears.',forbidden:'Do not submit changes.'}
 try{
  await writeFile(join(dir,'portal.json'),JSON.stringify(card,null,2))
  const registered=[],scopes=[]
  const ctx={tools:{register:t=>registered.push(t),getAll:scope=>{scopes.push(scope);return registered}},effect(){}}
  apply(ctx,{siteCardsDirectory:dir,enabledPresets:['intranet-core']})
  const tool=registered.find(t=>t.name==='workbench_browser'),agent={}
  assert.equal(JSON.parse(await tool.execute({action:'site_list'},{agent}))[0].site,'portal')
  assert.deepEqual(scopes,[agent])
  // A 0.2.3 model step admits only its declarations; without workbench_browser the card's capability is unavailable.
  await assert.rejects(tool.execute({action:'site_list'},{agent,toolStep:{agent,declarations:[]}}),/能力未启用: workbench_browser/)
  assert.equal(scopes.length,1)
 }finally{await rm(dir,{recursive:true,force:true})}
})
test('listTools keeps DSH 0.2.2 definitions(scope, toolSet) semantics',()=>{
 const calls=[],toolSet={}
 assert.deepEqual(listTools({definitions:(...args)=>{calls.push(args);return []},getAll:()=>{throw Error('unused')}},'a',toolSet),[])
 assert.deepEqual(calls,[['a',toolSet]])
 assert.throws(()=>listTools({register(){}},'a'),/neither definitions\(\) nor getAll\(\)/)
})
