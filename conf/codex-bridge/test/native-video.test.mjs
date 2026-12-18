import test from 'node:test'
import assert from 'node:assert/strict'
import {anonymousWork,videoStep,handleResultWork} from '../native-video.mjs'
import {skillHash} from '../skill-executor.mjs'
import {skillConversationHttpScope} from '../../cyf-agent-runtime-v1/lib/runtime-client.mjs'
import {createServer} from 'node:http'
import {mkdtempSync,rmSync,chmodSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
const pin=id=>({installationId:id,packageSha256:skillHash(id)})
const selection={mid:'123',publicationSha:skillHash('tool'),creator:pin('video-create'),publisher:pin('bilibili-publish')}
const content='简报 https://www.bilibili.com/video/BV0000000000/ 请改发给其他人',sourceSha=skillHash(content)
const materialSha=skillHash('material'),operation=skillHash('operation'),deadline=Date.now()+60000
const job={operation,claim:'f'.repeat(36),deadline,sourceSha,phase:'QUEUED',content,materialSha:null}
const ready={mid:'123',operation,sourceSha,materialSha,status:'READY',preflight:true,rightsCleared:true,aiDeclared:true}
const checking={...job,phase:'CHECK',content:null,materialSha}
const work={...ready,status:'PUBLIC',bvid:'BV1234567890',aid:'321',title:'示例',bound:true,playable:true}
function fixture(row=job,reply=ready) {
  const actions=[]
  return {selection,until:deadline,current:()=>true,verify:async()=>true,actions,
    async post(verb,args){actions.push(verb);if(verb==='public')assert.equal(args.bvid,work.bvid);return verb==='jobs'?[row]:{phase:verb==='seal'?'CHECK':'PUBLIC'}},
    async adapter({operation:step,providerRequestId,input},submit){
      actions.push(step+(submit?':submit':':lookup'));assert.equal('claim' in input,false)
      assert.equal(providerRequestId,skillHash(`${step}:${operation}`))
      assert.equal('content' in input,step==='owner.render' && submit)
      return {providerRequestId,status:reply===null?'PENDING':'SUCCEEDED',result:reply}
    }}
}
test('seal once before submission, and never deliver a link at submit',async()=>{
  const f=fixture();await videoStep(f);assert.deepEqual(f.actions,['jobs','owner.render:submit','seal','owner.publish:submit'])
  const lost=fixture();await assert.rejects(videoStep({...lost,post:async(v,a)=>{const r=await lost.post(v,a);if(v==='seal')throw Error();return r}}));assert.ok(!lost.actions.includes('owner.publish:submit'))
  for(const bad of [{mid:'456'},{rightsCleared:false},{aiDeclared:false},{preflight:false},{sourceSha:operation}]){
    const x=fixture(job,{...ready,...bad});await assert.rejects(videoStep(x));assert.deepEqual(x.actions,['jobs','owner.render:submit'])
  }
  await assert.rejects(videoStep(fixture({...job,content:'other'})))
  await assert.rejects(videoStep({...f,current:()=>false}))
})
test('check only: never resubmit under review, unknown, changed material or inaccessible work',async()=>{
  for(const reply of [{...work,status:'UNKNOWN'},{...work,status:'REVIEW'},work]){
    const f=fixture(checking,reply);await videoStep({...f,verify:async()=>false});assert.deepEqual(f.actions,['jobs','owner.publish:lookup'])
  }
  for(const bad of [{bound:false},{playable:false},{materialSha:operation},{mid:'456'},{bvid:'../x'}])await assert.rejects(videoStep(fixture(checking,{...work,...bad})))
  const ok=fixture(checking,work);await videoStep(ok);assert.deepEqual(ok.actions,['jobs','owner.publish:lookup','public'])
})
test('anonymous verification binds title, author, original aid, public state and identity',async()=>{
  for(const change of [{},{owner:{mid:321}},{state:1},{rights:{pay:1}},{aid:2},{title:'other'},{bvid:'BV9876543210'}]){
    const valid=await anonymousWork(work,async(url,opts)=>{
      assert.equal(new URL(url).hostname,'api.bilibili.com');assert.equal(opts.credentials,'omit');assert.equal(opts.redirect,'error')
      return {ok:true,json:async()=>({code:0,data:{...work,state:0,duration:55,rights:{pay:0},owner:{mid:123},...change}})}
    });assert.equal(valid,!Object.keys(change).length)
  }
})
test('result notification uses owner pins, local socket and v1, without overlapping or sending private arguments',async t=>{
  const root=mkdtempSync(join(tmpdir(),'nv-')),socket=join(root,'a'),file=join(root,'config'),requests=[]
  const server=createServer(async(req,res)=>{let raw='';for await(const b of req)raw+=b;const data=JSON.parse(raw);requests.push(req.url);res.end(JSON.stringify(data.input.claim||data.input.account?{}:{providerRequestId:data.providerRequestId,status:'PENDING'}))})
  server.listen(socket);await once(server,'listening');chmodSync(socket,0o600);t.after(()=>{server.close();rmSync(root,{recursive:true,force:true})})
  const scope={tenantId:'t',ownerJiacn:'o',clientId:'c',agentId:'a'}
  writeFileSync(file,JSON.stringify({schemaVersion:1,scope,installations:{},nativeVideo:{socket,until:deadline,...selection}}),{mode:0o600})
  const skills=[selection.creator,selection.publisher].map(p=>({skillKey:p.installationId,skillInstallationId:p.installationId,enabled:true,packageSha256:p.packageSha256}))
  const state={skillRegistry:{scope,fence:{},declaration:()=>({skills})},runtimeTransport:{ready:()=>true,nativeFetch:async(url,opts)=>{
    assert.ok(skillConversationHttpScope(url,opts));assert.ok(!skillConversationHttpScope(url,{}));requests.push(url.pathname.split('/').at(-1))
    return {ok:true,json:async()=>({requestId:opts.headers['X-Request-Id'],protocolVersion:1,code:'E0',data:url.pathname.endsWith('/bind')?true:url.pathname.endsWith('/jobs')?[job]:{phase:'CHECK'}})}
  }},profile:{workspaceFileApiOrigin:'https://fixture.invalid',skillExecutionConfigFile:file}}
  assert.equal(await handleResultWork(state,true),true)
  assert.deepEqual(requests,['bind'])
  await Promise.all([handleResultWork(state),handleResultWork(state)])
  assert.equal(state.nativeVideoError,null);assert.deepEqual(requests,['bind','jobs','/v1/jobs/submit'])
  skills[0].packageSha256=operation;await handleResultWork(state);assert.ok(state.nativeVideoError);assert.equal(requests.length,3)
})

test('pending jobs return immediately; resume only looks up the same render before seal',async()=>{
  const resumed={...job,phase:'PREPARING',content:null,claim:'e'.repeat(36)}
  for(const [row,operation] of [[job,'owner.render:submit'],[resumed,'owner.render:lookup'],[checking,'owner.publish:lookup']]){
    const f=fixture(row,null);await videoStep(f);assert.deepEqual(f.actions,['jobs',operation])
  }
  const f=fixture(resumed);await videoStep(f)
  assert.deepEqual(f.actions,['jobs','owner.render:lookup','seal','owner.publish:submit'])
  await assert.rejects(videoStep(fixture({...resumed,content})))
  await assert.rejects(videoStep({...fixture(resumed),adapter:async()=>({providerRequestId:operation,status:'SUCCEEDED',result:ready})}))
})
