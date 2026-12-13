import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { open } from './aq.mjs'
const store=fileURLToPath(new URL('./aq.mjs',import.meta.url))
const input={lane:'synthetic',kind:'approval',title:'Synthetic approval',ask:'Approve fixture only',blocked:'fixture',continues:'docs',defer_consequence:'fixture waits',scope:'No real action'}
function fixture(fn) {
 const dir=mkdtempSync(join(tmpdir(),'aq-disabled-'));const dbPath=join(dir,'queue.db')
 const aq=(cmd,args={})=>JSON.parse(execFileSync('node',['--no-warnings',store,cmd,JSON.stringify(args)],{env:{...process.env,AQ_DB:dbPath},encoding:'utf8'}))
 const legacy=()=>{const {id}=aq('publish',{...input,kind:'checkin'});const db=open(dbPath)
  db.prepare("UPDATE requests SET kind='approval', response='approve', state='human_responded',rev=2,scope='Legacy synthetic scope' WHERE id=?").run(id)
  db.prepare("UPDATE request_lanes SET delivery='pending',delivery_rev=2 WHERE request_id=?").run(id);db.close();return id}
 try {fn(aq,legacy)} finally {rmSync(dir,{recursive:true,force:true})}
}
test('approval publishing is disabled regardless of scope, without creating a card',()=>fixture(aq=>{
 for(const scope of [undefined,'No real action']) {const r=aq('publish',{...input,scope});assert.equal(r.ok,false);assert.match(r.error,/approval.*disabled/i)}
 assert.equal(aq('list',{all:true}).requests.length,0)
}))
test('legacy approval responses and claims are refused without changing revision or claim state',()=>fixture((aq,legacy)=>{
 const id=legacy()
 for(const response of ['approve','deny','reply','defer']) {const r=aq('respond',{id,rev:2,response,text:'fixture'});assert.equal(r.ok,false);assert.match(r.error,/approval.*disabled/i)}
 const r=aq('claim',{id,lane:'synthetic'});assert.equal(r.ok,false);assert.match(r.error,/approval.*disabled/i)
 const card=aq('list',{all:true}).requests[0];assert.equal(card.rev,2);assert.equal(card.lanes[0].claimed_at,null)
}))
test('legacy approvals remain visible but never deliver or authorize through sync, brief, or resolve',()=>fixture((aq,legacy)=>{
 const id=legacy();assert.deepEqual(aq('pending',{lane:'synthetic'}).deliveries,[])
 const sync=aq('sync',{lane:'synthetic',token:'test',session:'test-session'});assert.deepEqual(sync.pending,[]);assert.equal(sync.requests[0].id,id)
 const brief=aq('brief',{lane:'synthetic',token:'test'}).text;assert.match(brief,/approval.*disabled/i);assert.doesNotMatch(brief,/user.s answer so far: approve|APPROVED exactly/)
 assert.equal(aq('delivered',{id,lane:'synthetic',token:'test',rev:2}).ok,false)
 assert.equal(aq('resolve',{id,lane:'synthetic',token:'test'}).ok,false)
 assert.equal(aq('resolve',{id,lane:'synthetic',token:'test',withdraw:true}).state,'withdrawn')
}))
