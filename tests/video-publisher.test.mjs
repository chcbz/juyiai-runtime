import test from 'node:test'
import assert from 'node:assert/strict'
import {verifyDraft,reconcile} from '../tools/video-result/publisher.mjs'
const plan={title:'本期',description:'制作编号：01234567890123456789',tags:['甲','乙'],tid:42}
const draft={title:plan.title,desc:plan.description,tag:'乙,甲',copyright:1,no_reprint:1,tid:42,cover:'saved',cover43:'square',creation_statement:{id:1},videos:[{filename:'token'}]}
test('saved draft requires original video token, rights, cover and all metadata',()=>{
  verifyDraft(plan,draft,'token')
  for(const patch of [{tid:1},{title:'旧稿'},{desc:''},{cover:''},{cover43:''},{cover43:'saved'},{creation_statement:{id:2}},{creation_statement:null},{no_reprint:0},{copyright:0},{season_id:1},{dtime:1},{tag:'甲'},{videos:[{filename:'other'}]}]){
    assert.throws(()=>verifyDraft(plan,{...draft,...patch},'token'))
  }
})
test('reconcile only one matching public issue created after the sealed click',()=>{
  const job={materialSha:'a'.repeat(64),operation:'b'.repeat(64),mid:'123',deadline:20000}
  const click={...job,at:10000},row={title:plan.title,desc:plan.description,aid:11,bvid:'BV1234567890',ctime:11,state:0}
  assert.equal(reconcile(job,plan,click,[row]).aid,'11')
  const old={...row,desc:'制作编号：'+'a'.repeat(20),ctime:1}
  assert.equal(reconcile(job,plan,click,[old]),null)
  assert.equal(reconcile(job,plan,click,[old,row]).aid,'11')
  assert.throws(()=>reconcile(job,plan,click,[{...row,title:'其他'}]))
  assert.equal(reconcile(job,plan,click,[]),null)
  assert.equal(reconcile(job,plan,click,[{...row,state:1}]),null)
  for(const patch of [{desc:'other'},{ctime:1},{ctime:30},{aid:0},{bvid:'bad'}])assert.throws(()=>reconcile(job,plan,click,[{...row,...patch}]))
  assert.throws(()=>reconcile(job,plan,click,[row,row]))
  assert.throws(()=>reconcile(job,plan,{...click,mid:'124'},[row]))
})
test('lookup path has no access to uploader and checks playback in an anonymous context',async t=>{
  const {publish}=await import('../tools/video-result/publisher.mjs')
  const fs=(await import('node:fs')).default
  const {createHash}=await import('node:crypto')
  const op='1'.repeat(64),now=Date.now(),deadline=now+60000
  const config={inputs:'/inputs',state:'/state',exports:'/exports',mid:'123',publicationSha:'p',until:deadline}
  const intent={operation:op,materialSha:'m',sourceSha:'s',publicationSha:'p',mid:'123',deadline}
  const meta={...plan,original:true,noReprint:true,aiDeclaration:'含AI生成内容',description:'制作编号：'+op.slice(0,20)}
  const files={'/etc/cyf/video-result.json':config,[`/state/${op}/submit.json`]:intent,[`/state/${op}/click.json`]:{...intent,at:now},
    [`/inputs/${op}/metadata.json`]:meta,[`/exports/${op}/media.json`]:{title:plan.title}}
  t.mock.method(fs,'readFileSync',p=>{assert.ok(files[p]);return Buffer.from(JSON.stringify(files[p]))})
  t.mock.method(fs,'existsSync',p=>!!files[p])
  const job={...intent,verb:'lookup',proof:{metadataSha:createHash('sha256').update(JSON.stringify(meta)).digest('hex')}}
  const row={title:meta.title,desc:meta.description,aid:11,bvid:'BV1234567890',ctime:Math.floor(now/1000),state:0}
  const request={get:async url=>({ok:()=>true,json:async()=>({code:0,data:url.endsWith('/nav')?{isLogin:true,mid:123}:{archives:[row]}})})}
  let url,played=false
  const view={...row,mid:123,pay:0,duration:49}
  let status=200,reloaded=0,closed=0
  const page={goto:async u=>{url=u;return {ok:()=>status===200,status:()=>status}},url:()=>url,
    waitForResponse:async()=>{reloaded++;return {ok:()=>true}},evaluate:async()=>view,
    locator:()=>({first:()=>({evaluate:async()=>{played=true;return 5}})}),
    waitForFunction:async(fn,start)=>{if(start!==null){assert.equal(start,5);assert.ok(played)}}}
  const browser={newContext:async args=>{assert.ok(Object.hasOwn(args,'storageState'));return {request}}}
  const viewer={newContext:async args=>{assert.ok(!Object.hasOwn(args,'storageState'));return {newPage:async()=>page,close:async()=>closed++}}}
  const run=()=>publish(job,config,browser,viewer)
  view.pay=1;assert.equal((await run()).status,'CHECK');assert.ok(!played)
  view.pay=0;view.mid=456;await assert.rejects(run());assert.ok(!played)
  view.mid=123;status=403;assert.equal((await run()).status,'CHECK');assert.ok(!played)
  status=412;assert.equal((await run()).status,'PUBLIC');assert.ok(played);assert.equal(reloaded,1);assert.equal(closed,4)
  row.state=1;played=false;assert.equal((await publish(job,config,browser)).status,'CHECK');assert.ok(!played)
})
test('render-only host refuses even an explicit submit before reading files or using a browser',async()=>{
  const {publish}=await import('../tools/video-result/publisher.mjs')
  for(const allowPublicSubmission of [undefined, false, 'true', 1]){
    await assert.rejects(publish({verb:'submit',operation:'1'.repeat(64)},{allowPublicSubmission},null),/unconfirmed publication/)
  }
})
test('direct submission binds the original host settings and exclusive issue claim, not an approval file',async()=>{
  const {checkProgram}=await import('../tools/video-result/publisher.mjs')
  const {createHash}=await import('node:crypto')
  const program={original:true,noReprint:true,publicNarration:true}
  const config={editorial:{program}},raw=Buffer.from(JSON.stringify(config))
  const job={operation:'a'.repeat(64)},sources={configSha:createHash('sha256').update(raw).digest('hex')}
  const claim={...job,...sources}
  checkProgram(config,job,claim,sources,raw)
  assert.throws(()=>checkProgram(config,job,claim,sources,Buffer.from('changed')))
  assert.throws(()=>checkProgram(config,job,{...claim,operation:'other'},sources,raw))
  assert.throws(()=>checkProgram(config,job,claim,{},raw))
  program.original=false
  assert.throws(()=>checkProgram(config,job,claim,sources,raw))
})
test('only an idle picker may retry; do not select again after upload starts',async()=>{
  const {selectVideo}=await import('../tools/video-result/publisher.mjs')
  let selected=0,active=false
  const button={filter:()=>button,waitFor:async()=>{},click:async()=>{},isVisible:async()=>!active,first:()=>({isVisible:async()=>false})}
  const title={waitFor:async()=>{if(selected===1)throw Object.assign(Error('idle'),{name:'TimeoutError'})},count:async()=>0}
  const page={locator:()=>button,getByText:()=>button,getByPlaceholder:()=>title,waitForTimeout:async()=>{},waitForLoadState:async()=>{},reload:async()=>{},
    waitForEvent:async()=>({element:()=>({getAttribute:async()=>'.mp4'}),setFiles:async()=>selected++})}
  await selectVideo(page,'file',()=>{});assert.equal(selected,2)
  selected=0;active=true;await assert.rejects(selectVideo(page,'file',()=>{}));assert.equal(selected,1)
  await assert.rejects(selectVideo(page,'file',()=>{throw Error('expired')}));assert.equal(selected,1)
})
test('resume only the same saved draft, media and intent',async()=>{
  const {boundToken}=await import('../tools/video-result/publisher.mjs')
  const {createHash}=await import('node:crypto')
  const intent={operation:'xyz',mid:'123',materialSha:'sha',deadline:1234}
  const saved={...intent,id:'12',tokenSha:createHash('sha256').update('token').digest('hex')}
  const run=(patch={},matches=[{id:12}],d=draft)=>boundToken(intent,{...saved,...patch},matches,d,plan)
  assert.equal(run(),'token')
  for(const patch of [{mid:'456'},{operation:'abc'},{materialSha:'other'},{deadline:4321},{id:'13'},{tokenSha:'other'}])assert.throws(()=>run(patch))
  assert.throws(()=>run({},[]));assert.throws(()=>run({},[{id:12},{id:12}]))
  assert.throws(()=>run({},[{id:12}],{...draft,no_reprint:0}))
})
