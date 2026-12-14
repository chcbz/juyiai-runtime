import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMessageDevice, sendLocalMessage } from '../native-message.mjs'

// Real Linux socket, peer credentials, mailbox, ledger and Runtime delivery. No real display.
const fixture = `
import os,sys,socket,json
sys.path.insert(0,sys.argv[1])
from adapter import Mailbox, LocalServer, now, require
from desktop import Desktop
root=sys.argv[2]
class UI:
    def select(self,cfg,account,deadline):
        require(account=='friend' and deadline>now())
    def submit(self,cfg,account,text,active):
        require(active() and text=='报告\\n原始成果')
        with open(root+'/calls','a') as f:f.write('1')
        if sys.argv[3]=='lost':raise RuntimeError()
        return 'ACCEPTED'
cfg=json.dumps({'sender':'owner','friends':{'friend':{'until':now()+60000}}}).encode()
db=root+'/ledger'
mail=Mailbox(db,UI(),lambda:cfg)
binding={'operation':'e'*64,'sender':'owner','account':'friend','channel':'WECHAT','requireFriend':True,'expiresAt':now()+60000}
def rejects(fn):
    try:fn()
    except Exception:return
    raise AssertionError('unexpected permission')
rejects(lambda:mail.request('/v1/resolve',dict(binding,expiresAt=now()-1)))
rejects(lambda:mail.request('/v1/resolve',dict(binding,requireFriend=False)))
rejects(lambda:mail.request('/v1/resolve',dict(binding,account='stranger')))
rejects(lambda:mail.request('/v1/resolve',dict(binding,sender='other')))
reply=mail.request('/v1/resolve',binding)
body=dict(binding,session=reply['session'],title='报告',content='原始成果')
rejects(lambda:mail.request('/v1/send',dict(body,session='wrong')))
rejects(lambda:mail.request('/v1/send',dict(body,operation='c'*64)))
old=cfg;cfg+=b' '
require(mail.request('/v1/send',body)['status']=='REJECTED');cfg=old
rejects(lambda:mail.request('/v1/send',body))
sock=socket.socket(socket.AF_UNIX);sock.bind(root+'/s');os.chmod(root+'/s',0o600);sock.listen()
print('ready',flush=True)
LocalServer(sock,mail,os.geteuid()).serve_forever()
`
const path = fileURLToPath(new URL('../../cyf-agent-runtime-v1/wechat',import.meta.url))
async function start(root, mode) {
  const child=spawn('python3',['-IB','-c',fixture,path,root,mode],{stdio:['ignore','pipe','inherit']})
  await Promise.race([once(child.stdout,'data'),once(child,'exit').then(()=>{throw Error('fixture unavailable')})])
  return async()=>{const exit=once(child,'exit');child.kill();await exit}
}
for(const mode of ['accepted','lost'])test(`scheduled WeChat take → local driver → ${mode} → finish; restart cannot resend`,async()=>{
  const root=mkdtempSync(join(tmpdir(),'wc-'))
  let stop
  try {
    stop=await start(root,mode)
    const pin={skillKey:'message-send',skillVersion:'2.0.0',skillInstallationId:'install',packageSha256:'a'.repeat(64)}
    const config={installationId:'install',packageSha256:pin.packageSha256,channels:{WECHAT:'owner'},socket:join(root,'s')}
    const ticket={operation:'b'.repeat(64),claim:'claim',title:'报告',content:'原始成果',account:'friend',channel:'WECHAT',expiresAt:Date.now()+60000}
    const posts=[]
    const nativeFetch=async(url,opts)=>{
      const body=JSON.parse(opts.body);posts.push(body)
      const data=url.pathname.endsWith('/take')?[ticket]:{operation:body.operation,status:body.status}
      return Response.json({protocolVersion:1,code:'E0',requestId:opts.headers['X-Request-Id'],data})
    }
    const device=createMessageDevice({pin,readConfig:()=>config,origin:'https://fixture.invalid',active:()=>true,nativeFetch})
    const receipt=await device.deliver()
    const status=mode==='accepted'?'ACCEPTED':'UNKNOWN'
    assert.equal(receipt.status,status);assert.equal(posts[0].operation,null)
    assert.deepEqual(posts[1],{operation:ticket.operation,claim:'claim',status})
    await stop();stop=null;stop=await start(root,mode)
    assert.notEqual(await sendLocalMessage(config,ticket,()=>true),'ACCEPTED')
    assert.equal(readFileSync(join(root,'calls'),'utf8'),'1')
  } finally {if(stop)await stop();rmSync(root,{recursive:true,force:true})}
})
