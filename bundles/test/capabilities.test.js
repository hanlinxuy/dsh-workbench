import test from 'node:test'
import assert from 'node:assert/strict'
import {createCapabilities,listTools} from '../settings/capabilities.js'
test('explicit provider blocks other participants and reports missing declarations',()=>{
 const registry=createCapabilities({owners:{browser:{providedBy:'native-browser'}}},()=>[])
 const release=registry.register({domain:'browser',plugin:'workbench-browser',tools:['browser']})
 assert.equal(registry.allows('browser','workbench-browser'),false)
 assert.throws(()=>registry.assert('browser','workbench-browser'),/native-browser/)
 assert.equal(registry.status().domains[0].missing,true)
 registry.register({domain:'browser',plugin:'native-browser',tools:['native']})
 assert.equal(registry.status().domains[0].missing,false)
 release();assert.equal(registry.status().domains[0].providers.length,1)
})
test('actual scope definitions include third party tools and budget gate sees changes',()=>{
 let tools=[{name:'foreign',description:'12345'}]
 const registry=createCapabilities({budget:6,mode:'block'},scope=>scope==='chief'?[]:tools)
 registry.register({domain:'browser',plugin:'one'});registry.register({domain:'browser',plugin:'two'})
 assert.equal(registry.status().domains[0].conflict,true)
 assert.deepEqual(registry.status().undeclared,['foreign'])
 tools.push({name:'more',description:'123'})
 assert.throws(()=>registry.check(),/8\/6/)
 assert.equal(registry.check('chief').total,0)
 assert.equal(registry.status().peakStep,8);assert.equal(registry.status().latestStep,0)
})
test('listTools supports DSH 0.2.2 definitions() and 0.2.3 getAll()-only hosts',()=>{
 const a={name:'a',description:'1'},b={name:'b',description:'22'}
 const legacy={definitions:(scope,toolSet)=>toolSet??(scope==='chief'?[a]:[a,b])}
 assert.deepEqual(listTools(legacy).map(t=>t.name),['a','b'])
 assert.deepEqual(listTools(legacy,'chief').map(t=>t.name),['a'])
 const seen=[],modern={getAll:scope=>{seen.push(scope);return scope==='chief'?[a]:[a,b]}}
 assert.equal('definitions' in modern,false)
 assert.deepEqual(listTools(modern).map(t=>t.name),['a','b'])
 assert.deepEqual(listTools(modern,'chief').map(t=>t.name),['a'])
 const agent={},step={agent,declarations:[b]}
 assert.deepEqual(listTools(modern,agent,step).map(t=>t.name),['b'])
 assert.deepEqual(listTools(modern,'other',step).map(t=>t.name),['a','b'])
 assert.deepEqual(seen,[undefined,'chief','other'])
 assert.throws(()=>listTools({}),/neither definitions\(\) nor getAll\(\)/)
})
test('budget gate and status work against a getAll()-only 0.2.3 host',()=>{
 const tools={getAll:()=>[{name:'x',description:'12345678'}]}
 const registry=createCapabilities({budget:6,mode:'block'},(scope,step)=>listTools(tools,scope,step))
 assert.equal(registry.status().total,8)
 assert.throws(()=>registry.check(),/8\/6/)
 const agent={};assert.equal(registry.check(agent,{agent,declarations:[{name:'y',description:'1'}]}).total,1)
})
