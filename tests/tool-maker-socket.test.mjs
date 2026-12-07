import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {openBusinessSocket} from '../conf/codex-bridge/execution-business-api.mjs'

test('maker Python client sends UTF-8 code documents over the runtime business socket',async()=>{
  const parent=await mkdtemp(join(tmpdir(),'maker-')), received=[]
  const bridge=await openBusinessSocket(parent,async(resource,query,_signal,verb)=>{received.push({resource,verb,query});return {revision:1}},{write:true})
  try {
    const files={'index.html':'字'.repeat(10910),'style.css':'','main.js':''}
    const payload={op:'create',document:{operation:'code',title:'示例',description:'本地',files}}
    const script=fileURLToPath(new URL('../conf/skills/tool-maker/scripts/tool.py',import.meta.url))
    const child=spawn('python3',['-B','-c',`import socket,sys,runpy
orig=socket.socket.connect
script,sock=sys.argv[1:]
socket.socket.connect=lambda s,p:orig(s,sock if p=='/business-api.sock' else p)
sys.argv=[script,'commit'];runpy.run_path(script,run_name='__main__')`,script,bridge.socket]); let out='',err='';child.stdout.on('data',x=>out+=x);child.stderr.on('data',x=>err+=x)
    const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)});child.stdin.end(JSON.stringify(payload));assert.equal(await done,0,err);assert.deepEqual(JSON.parse(out),{revision:1});assert.deepEqual(received,[{resource:'quick-tools',verb:'commit',query:{payload}}])
  }finally{bridge.dispose();await rm(parent,{recursive:true,force:true})}
})
