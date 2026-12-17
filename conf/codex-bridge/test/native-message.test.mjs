import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdtempSync,rmSync,chmodSync,writeFileSync,readFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {openMessageTools,sendLocalMessage,createMessageDevice,pollNativeMessages,wakeNativeMessages} from '../native-message.mjs'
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

import tls from 'node:tls'
import {execFileSync} from 'node:child_process'
import {createInterface} from 'node:readline'

test('SMTP host credential is mandatory, exact, and never falls back to a desktop or local MTA',async t=>{
  const smtpFile=join(dir(t),'smtp.json'),channels={EMAIL:'me@example.org'},config={...settings,channels,smtpFile}
  const credential={host:'smtp.example.org',sender:channels.EMAIL,password:'fixture'}
  const send=()=>sendLocalMessage(config,delivery('EMAIL'),()=>true)
  t.mock.method(tls,'connect',()=>{throw Error('unexpected connect')})
  assert.equal(await send(),'UNCONFIGURED')
  writeFileSync(smtpFile,JSON.stringify(credential),{mode:0o644});chmodSync(smtpFile,0o644)
  assert.equal(await send(),'UNCONFIGURED');chmodSync(smtpFile,0o600)
  writeFileSync(smtpFile,JSON.stringify({...credential,sender:'wrong@example.org'}))
  assert.equal(await send(),'UNCONFIGURED')
  assert.equal(await sendLocalMessage(config,{...delivery('EMAIL'),account:'a@example.org\r\nBCC:x@example.org'},()=>true),'REJECTED')
  assert.equal(tls.connect.mock.callCount(),0)
  assert.throws(()=>createMessageDevice({pin,readConfig:()=>({...config,channels:settings.channels})}),/UNCONFIGURED/)
})

test('SMTP over verified TLS: pinned sender, one recipient, MIME safety and final reply semantics',async t=>{
  const root=dir(t),smtpFile=join(root,'private.json'),sender='me@example.org',host='smtp.example.org'
  const config={...settings,channels:{EMAIL:sender},smtpFile}
  const credential=JSON.stringify({host,sender,password:'test-only'})
  writeFileSync(smtpFile,credential,{mode:0o600})
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout','key','-out','cert','-subj','/CN='+host,'-addext','subjectAltName=DNS:'+host,'-days','1'],{cwd:root,stdio:'ignore'})
  const cert=readFileSync(join(root,'cert')),key=readFileSync(join(root,'key'))
  let mode,authorized=true
  const attempts=[]
  const server=tls.createServer({cert,key},socket=>{
    const received=[];attempts.push(received);socket.on('error',()=>{})
    socket.write('220 fixture ready\r\n')
    createInterface({input:socket,crlfDelay:Infinity}).on('line',line=>{
      received.push(line)
      if(line.startsWith('EHLO ')) {socket.write('250-fixture\r\n250-AUTH PLA');socket.write('IN LOGIN\r\n250 SIZE 123456\r\n')}
      else if(line.startsWith('AUTH '))socket.write(mode==='auth'?'535 denied\r\n':'235 ok\r\n')
      else if(line.startsWith('MAIL ') || line.startsWith('RCPT '))socket.write('250 ok\r\n')
      else if(line==='DATA'){
        if(mode==='expired')authorized=false
        if(mode==='rotated')writeFileSync(smtpFile,credential.replace('test-only','rotated'))
        socket.write('354 go\r\n')
      } else if(line==='.') {
        if(mode==='lost')socket.destroy()
        else socket.write(mode==='denied'?'550 rejected\r\n':'250 queued\r\n')
      }
    })
  })
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close())
  const connect=tls.connect
  t.mock.method(tls,'connect',opts=>connect({...opts,host:'127.0.0.1',port:server.address().port,...(mode==='untrusted'?{}:{ca:cert})}))
  const posts=[]
  const device=createMessageDevice({pin,readConfig:()=>config,active:()=>true,origin,nativeFetch:transport('EMAIL',posts)})
  assert.deepEqual(device.enabled,['EMAIL'])
  assert.equal((await device.deliver()).status,'ACCEPTED');assert.equal(posts[1].status,'ACCEPTED')
  const opts=tls.connect.mock.calls[0].arguments[0]
  assert.equal(opts.host,host);assert.equal(opts.servername,host);assert.equal(opts.port,465);assert.equal(opts.rejectUnauthorized,true)
  const lines=attempts[0]
  assert.equal(lines[1],'AUTH PLAIN '+Buffer.from(`\0${sender}\0test-only`).toString('base64'))
  assert.deepEqual(lines.slice(2,5),[`MAIL FROM:<${sender}>`,'RCPT TO:<home@example.org>','DATA'])
  assert.ok(lines.includes(`From: <${sender}>`));assert.ok(lines.includes(`Subject: =?UTF-8?B?${Buffer.from(args.title).toString('base64')}?=`))
  assert.equal(Buffer.from(lines.slice(lines.indexOf('')+1,-1).join(''),'base64').toString(),args.content)
  for(const [scenario,status] of [['lost','UNKNOWN'],['denied','REJECTED'],['auth','REJECTED'],['expired','REJECTED'],['rotated','REJECTED'],['untrusted','REJECTED']]){
    mode=scenario;authorized=true;writeFileSync(smtpFile,credential)
    const count=attempts.length
    assert.equal(await sendLocalMessage(config,{...delivery('EMAIL'),content:'hello\n.\nRCPT TO:<other@example.org>',title:'邮件'.repeat(60)},()=>authorized),status,mode)
    if(mode==='untrusted'){assert.equal(attempts.length,count);continue}
    assert.equal(attempts.length,count+1)
    const sent=attempts.at(-1)
    assert.equal(sent.filter(line=>line==='.').length,['lost','denied'].includes(mode)?1:0)
    assert.ok(!sent.some(line=>line.includes('other@example.org')))
    if(mode==='auth')assert.equal(sent.length,2)
  }
})

test('message hints coalesce during take; idle, failed and changed sessions recover independently',async t=>{
  const {config}=await desktop(t),scope={tenantId:'t',ownerJiacn:'o',clientId:'c',agentId:'a'}
  const file=join(dir(t),'config');writeFileSync(file,JSON.stringify({schemaVersion:1,scope,installations:{},nativeMessage:config}),{mode:0o600})
  let count=0, enabled=true, fail=false
  const state={messageDiscoveryReady:true,skillRegistry:{scope,fence:{},declaration:()=>({skills:[pin]})},
    runtimeTransport:{ready:()=>true,messageWorkEnabled:()=>enabled,nativeFetch:async(url,opts)=>{
      count++;if(fail)throw Error('offline')
      return Response.json({protocolVersion:1,requestId:opts.headers['X-Request-Id'],code:'E0',msg:'ok',data:[]})
    }},profile:{workspaceFileApiOrigin:origin,skillExecutionConfigFile:file}}
  const drain=async()=>{while(state.nativeMessageFlight)await state.nativeMessageFlight}
  pollNativeMessages(state);wakeNativeMessages(state);wakeNativeMessages(state);await drain();assert.equal(count,2)
  pollNativeMessages(state);await drain();assert.equal(count,2)
  state.messageDiscovery.due=0;pollNativeMessages(state);await drain();assert.equal(count,3)
  state.skillRegistry.fence={};pollNativeMessages(state);await drain();assert.equal(count,4)
  fail=true;wakeNativeMessages(state);await drain();assert.equal(count,5)
  fail=false;pollNativeMessages(state);await drain();assert.equal(count,6)
  enabled=false;pollNativeMessages(state);await drain();pollNativeMessages(state);await drain();assert.equal(count,8)
})
