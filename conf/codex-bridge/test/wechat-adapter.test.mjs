import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMessageDevice, sendLocalMessage } from '../native-message.mjs'

// Real Linux socket, peer credentials, mailbox, ledger and Runtime delivery. No real display.
const fixture = `
import os,sys,socket,json
sys.path.insert(0,sys.argv[1])
from adapter import Mailbox, LocalServer, now, require, inherited_listener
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
with socket.socket(socket.AF_UNIX) as unbound:
    rejects(lambda:inherited_listener(os.dup(unbound.fileno())))
sock=inherited_listener(sock.detach())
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
    await stop();stop=null
    // Only the private test socket is recreated. Keep the durable operations ledger.
    unlinkSync(join(root,'s'));stop=await start(root,mode)
    assert.notEqual(await sendLocalMessage(config,ticket,()=>true),'ACCEPTED')
    assert.equal(readFileSync(join(root,'calls'),'utf8'),'1')
  } finally {if(stop)await stop();rmSync(root,{recursive:true,force:true})}
})

test('desktop submission refuses changed session, different title, stale draft, expired operation and ambiguous client state',async()=>{
  const code=`
import sys
sys.path.insert(0,sys.argv[1])
import desktop as d
d.time.sleep=lambda _:None
class Control:
    def __init__(self,label):self.value=label
    def get_name(self):return self.value
    def get_role_name(self):return 'push button' if self.value=='发送' else 'text'
    def get_text(self,*_):return self.value
    def set_text_contents(self,s):self.value=s;return True
    def grab_focus(self):return True
    def get_child_count(self):return 1
class Driver(d.Desktop):
    def __init__(self):
        self.controls={d.TITLE:Control('single'),d.SEND:Control('发送'),d.EDITOR:Control(''),d.HISTORY:Control('')}
        self.app=Control('');self.clicks=0
    def at(self,k):
        if k==d.HISTORY+'.0':
            row=Control(self.controls[d.HISTORY].value)
            row.get_role_name=lambda:'list item'
            return row
        return self.controls[k]
    def sender_pin(self):return 'session'
    def rect(self,b):return (988,722,48,24)
    def click(self,b):
        d.check(b is self.at(d.SEND))
        self.clicks+=1
        self.at(d.EDITOR).value=''
class Overlay(Control):
    def get_state_set(self):return self
    def contains(self,k):return k in self.value
    def get_role_name(self):return 'filler'
ui=Driver()
from types import SimpleNamespace as NS
ui.spi=NS(StateType=NS(VISIBLE=1,SHOWING=2))
panels=[None,Overlay([]),Overlay([1,2])]
ui.app.get_child_count=lambda:len(panels)
ui.app.get_child_at_index=lambda i:panels[i]
ui.rect=lambda a:(0,0,0,0)
d.check(ui.overlays()==['2'])
panels[1].value=[1]
d.check(ui.overlays()==['1','2'])
panels[1].value=[]
ui.rect=lambda a:(1,1,10,10)
d.check(ui.overlays()==['1','2'])
class Button(Control):
    def get_child_count(self):return 0
    def get_role_name(self):return 'push button'
buttons=[Button('管理存储空间'),Button('今日不再提醒')]
panel=Overlay([1,2]);panel.get_child_count=lambda:2;panel.get_child_at_index=lambda i:buttons[i]
ui=Driver();ui.controls['1']=panel;ui.overlays=lambda:['1'] if not ui.clicks else []
ui.rect=lambda n:(475,294,282,290) if n==panel else (500,520,232,30)
ui.click=lambda b:setattr(ui,'clicks',1) if b==buttons[1] else d.check(False)
buttons[0].value='登录'
try:ui.clear_storage_notice();raise AssertionError()
except ValueError:pass
d.check(not ui.clicks);buttons[0].value='管理存储空间';ui.clear_storage_notice();d.check(ui.clicks==1)
cfg={'senderPin':'session','friends':{'friend':{'title':d.digest(b'single')}}}
for case in ('session','title','draft','expired','uncertain'):
    ui=Driver()
    if case=='session':ui.sender_pin=lambda:'other'
    if case=='title':ui.at(d.TITLE).value='group'
    if case=='draft':ui.at(d.EDITOR).value='existing'
    try:result=ui.submit(cfg,'friend','report',lambda:case!='expired')
    except ValueError:result='REJECTED'
    d.check(ui.clicks==int(case=='uncertain'))
    d.check(result==('UNKNOWN' if case=='uncertain' else 'REJECTED'))
    d.check(ui.at(d.EDITOR).value==('existing' if case=='draft' else ''))
for prior,echo,expected in [('', 'report','ACCEPTED'),('report','report','UNKNOWN'),('','different','UNKNOWN')]:
    ui=Driver();ui.at(d.HISTORY).value=prior
    def delayed(_):
        if ui.clicks:ui.at(d.HISTORY).value=echo
    d.time.sleep=delayed
    d.check(ui.submit(cfg,'friend','report',lambda:True)==expected and ui.clicks==1)
`
  const child=spawn('python3',['-IB','-c',code,path],{stdio:['ignore','ignore','inherit']})
  assert.equal((await once(child,'exit'))[0],0)
})
