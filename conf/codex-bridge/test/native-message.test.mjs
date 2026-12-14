import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdtempSync,rmSync,chmodSync,writeFileSync,readFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {openMessageTools,sendLocalMessage,createMessageDevice,pollNativeMessages} from '../native-message.mjs'
import {skillDigest} from '../skill-executor.mjs'
import {skillConversationHttpScope} from '../../cyf-agent-runtime-v1/lib/runtime-client.mjs'
const pin={enabled:true,skillInstallationId:'install',skillKey:'message-send',skillVersion:'2.0.0',packageSha256:'a'.repeat(64),manifestSha256:null}
const origin='https://fixture.invalid',operation='b'.repeat(64),args={recipient:'home',title:'报告',content:'仅供收件人阅读'}
const settings={installationId:'install',packageSha256:pin.packageSha256,channels:{EMAIL:'me@example.org',WECHAT:'zi_xxx_yue'}}
const delivery=channel=>({operation,channel,account:channel==='EMAIL'?'home@example.org':'friend_id',title:args.title,content:args.content,claim:'secret',expiresAt:Date.now()+60000})
function dir(t){const root=mkdtempSync(join(tmpdir(),'nm-'));t.after(()=>rmSync(root,{recursive:true,force:true}));return root}
async function desktop(t,change=()=>({})){
  const socket=join(dir(t),'a'),requests=[]
  const server=createServer(async(req,res)=>{
    let raw='';for await(const bytes of req)raw+=bytes
    const data=JSON.parse(raw);requests.push({url:req.url,data})
    const response=req.url==='/v1/resolve'?{...data,loggedIn:true,friend:true,unique:true,session:'token'}:{operation:data.operation,session:data.session,status:'ACCEPTED'}
    res.end(JSON.stringify({...response,...change(req.url)}))
  })
  server.listen(socket);await once(server,'listening');chmodSync(socket,0o600);t.after(()=>server.close())
  return {config:{...settings,socket},requests}
}
function execution(device,verbs=[]){
  const scope={kind:'PRIVATE'},data=new Map()
  return {entries:[{descriptor:pin}],command:{scope,executionId:'e',toolPolicyRef:'NATIVE_DOMAIN_API_V1',skills:[{skill:{key:pin.skillKey,version:pin.skillVersion,packageSha256:pin.packageSha256},executionBinding:{executionId:'e',skillInstallationId:'install',scopeSha256:skillDigest(scope)}}]},
    store:{read:k=>data.get(k),write:(k,v)=>data.set(k,v)},session:{requireBoundTurn(){}},deviceFor:()=>device,
    exchangeBusiness:async(k,{payload},s,verb)=>{verbs.push(verb);return {operation,status:verb==='commit'?'QUEUED':'ACCEPTED'}}}
}
function transport(channel,posts){return async(url,opts)=>{
  assert.equal(skillConversationHttpScope(url,opts),true)
  const body=JSON.parse(opts.body);posts.push(body)
  const data=url.pathname.endsWith('/take')?[delivery(channel)]:{operation,status:body.status}
  return Response.json({protocolVersion:1,requestId:opts.headers['X-Request-Id'],code:'E0',msg:'ok',data})
}}
for(const channel of ['EMAIL','WECHAT'])test(`private ${channel}: one pickup, one local submission, receipt only on replay`,async t=>{
  const {config,requests}=await desktop(t),posts=[],verbs=[]
  const device=createMessageDevice({pin,origin,readConfig:()=>config,active:()=>true,nativeFetch:transport(channel,posts)})
  const tools=openMessageTools(execution(device,verbs)),ctx={tool:`native_${channel.toLowerCase()}_send`,arguments:args}
  assert.deepEqual(tools.tools.map(x=>x.name),['native_email_send','native_wechat_send'])
  assert.deepEqual(await tools.call(ctx),{operation,status:'ACCEPTED'});await tools.call(ctx)
  assert.deepEqual(verbs,['commit','receipt']);assert.equal(posts.length,2);assert.equal(posts[0].operation,operation)
  assert.deepEqual(requests.map(x=>x.url),['/v1/resolve','/v1/send']);assert.equal(requests[0].data.content,undefined)
  assert.equal(requests[1].data.content,args.content);assert.equal(requests[1].data.claim,undefined)
  await assert.rejects(tools.call({...ctx,arguments:{...args,title:'changed'}}),/CHANGED/)
  await assert.rejects(tools.call({...ctx,arguments:{...args,account:'x'}}),/INVALID/)
})
for(const changed of [{friend:false},{loggedIn:false},{unique:false},{sender:'different'},{account:'another'}])test(`no send after resolve ${JSON.stringify(changed)}`,async t=>{
  const {config,requests}=await desktop(t,()=>changed)
  assert.equal(await sendLocalMessage(config,delivery('WECHAT'),()=>true),'REJECTED');assert.equal(requests.length,1)
})
test('loss of turn, unsafe socket, expired ticket and uncertain receipt',async t=>{
  const {config,requests}=await desktop(t,path=>path==='/v1/send'?{session:'wrong'}:{})
  let checks=0;assert.equal(await sendLocalMessage(config,delivery('EMAIL'),()=>++checks===1),'REJECTED')
  assert.equal(await sendLocalMessage(config,delivery('EMAIL'),()=>true),'UNKNOWN')
  chmodSync(config.socket,0o666);assert.equal(await sendLocalMessage(config,delivery('EMAIL'),()=>true),'UNCONFIGURED')
  assert.equal(await sendLocalMessage(config,{...delivery('EMAIL'),expiresAt:1},()=>true),'EXPIRED');assert.equal(requests.length,3)
})
test('scheduled pickup uses only scoped private settings and never overlaps',async t=>{
  const {config,requests}=await desktop(t),posts=[],scope={tenantId:'t',ownerJiacn:'o',clientId:'c',agentId:'a'}
  const file=join(dir(t),'config');writeFileSync(file,JSON.stringify({schemaVersion:1,scope,installations:{},nativeMessage:config}),{mode:0o600})
  const state={skillRegistry:{scope,fence:{},declaration:()=>({skills:[pin]})},runtimeTransport:{ready:()=>true,nativeFetch:transport('EMAIL',posts)},profile:{workspaceFileApiOrigin:origin,skillExecutionConfigFile:file}}
  pollNativeMessages(state);pollNativeMessages(state);await state.nativeMessageFlight
  assert.equal(state.nativeMessageError,null);assert.equal(posts.length,2);assert.equal(posts[0].operation,null);assert.equal(requests.length,2)
  chmodSync(file,0o644);pollNativeMessages(state);await state.nativeMessageFlight;assert.equal(posts.length,2);assert.ok(state.nativeMessageError)
})
test('reject unbound configuration, task invocation, and broad HTTP access',()=>{
  for(const config of [null,{...settings,socket:'/x',installationId:'wrong'},{...settings,socket:'/x',channels:{SMS:'123'}}])assert.throws(()=>createMessageDevice({pin,readConfig:()=>config}),/UNCONFIGURED/)
  const options=execution(null);options.command.scope.kind='TASK';assert.throws(()=>openMessageTools(options),/NOT_AUTHORIZED/)
  for(const suffix of ['take','finish']){
    const url=new URL('/internal/agent/executions/messages/'+suffix,origin);assert.equal(skillConversationHttpScope(url,{}),false)
    url.search='?a=1';assert.equal(skillConversationHttpScope(url,{method:'POST'}),false)
  }
  const doc=readFileSync(new URL('../../skills/message-send/SKILL.md',import.meta.url),'utf8');assert.match(doc,/2\.0\.0/);assert.doesNotMatch(doc,/SMS|scripts\//)
  assert.equal(existsSync(new URL('../../skills/message-send/scripts/send.py',import.meta.url)),false)
})
