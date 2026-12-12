import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {openBusinessSocket} from '../conf/codex-bridge/execution-business-api.mjs'

const script=fileURLToPath(new URL('../conf/skills/message-send/scripts/send.py',import.meta.url))
async function run(path,verb,body){
  const child=spawn('python3',['-B','-c',`import socket,sys,runpy
orig=socket.socket.connect
script,path,verb=sys.argv[1:]
def connect(s,p):
    assert p=='/business-api.sock' and s.family==socket.AF_UNIX
    return orig(s,path)
socket.socket.connect=connect
sys.argv=[script,verb];runpy.run_path(script,run_name='__main__')`,script,path,verb])
  let out='',err='';child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x)
  const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)})
  child.stdin.end(JSON.stringify(body));return {code:await done,out,err}
}
const payload={channel:'EMAIL',recipient:'home',title:'报告',content:'已完成'}
for(const write of [true,false])test(`message-send requires granted local socket: write=${write}`,async()=>{
  const parent=await mkdtemp(join(tmpdir(),'msg-')),received=[]
  const result={operation:'a'.repeat(64),status:'ACCEPTED'}
  const bridge=await openBusinessSocket(parent,async(resource,query,_signal,verb)=>{
    received.push({resource,verb,query});return {...result,secret:'redact'}
  },{write})
  try {
    for(const verb of ['commit','receipt']){
      const r=await run(bridge.socket,verb,payload)
      if(write){assert.equal(r.code,0,r.err);assert.deepEqual(JSON.parse(r.out),result)}
      else {assert.notEqual(r.code,0);assert.doesNotMatch(r.err,/已完成/)}
    }
    for(const invalid of [{account:'x'},{recipient:'x@example.org'},{url:'https://example.org'}]){
      assert.notEqual((await run(bridge.socket,'commit',{...payload,...invalid})).code,0)
    }
    assert.deepEqual(received,write?['commit','receipt'].map(verb=>({resource:'message-send',verb,query:{payload}})):[])
  }finally{bridge.dispose();await rm(parent,{recursive:true,force:true})}
})
