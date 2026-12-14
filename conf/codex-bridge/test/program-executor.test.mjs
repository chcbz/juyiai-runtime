import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { runProgram, executeOffline } from '../program-executor.mjs'
import { SkillExecutionStore } from '../skill-execution-store.mjs'
import { NATIVE_PROGRAM_POLICY, parseSkillCommand, skillDigest, skillHash } from '../skill-executor.mjs'
import { measureMinimalNativeExecutionToolchain } from '../native-execution-profile.mjs'
import { bwrapIdentity } from '../isolated-engine-profile.mjs'

function fixture(t, source, mime = 'text/plain') {
  const rootDirectory = mkdtempSync(resolve(tmpdir(), 'offline-'))
  t.after(() => rmSync(rootDirectory, { recursive: true, force: true }))
  const command = { executionProtocolVersion: 6, executionId: 'exec', runId:'run', commandId:'cmd', messageId:'msg',
    scope:{kind:'TASK', taskId:'task', conversationId:'42', conversationGeneration:'1'}, snapshotDigest:'a'.repeat(64),
    toolPolicyRef:NATIVE_PROGRAM_POLICY, instruction:'do not interpret', parameters:{mode:'program',language:'node',entry:'main.mjs',source,text:'测试'},
    inputRefs:['input'], outputs:{dataSchema:null, mimeTypes:[mime], multiple:true, artifactsRequired:true} }
  const store = new SkillExecutionStore({ rootDirectory, scope:{ agentId:'agent' }, command })
  const path = resolve(store.directory, 'inputs/input'), bytes=Buffer.from('hello')
  writeFileSync(path, bytes, {mode:0o400})
  const inputs=[{inputRef:'input',path,sha256:skillHash(bytes),contentMimeType:'text/plain'}]
  store.write('inputs-snapshot',{schemaVersion:1,inputs})
  return { command, store, inputs, mayStartTurn:true, checkActive() {} }
}

test('program cannot be selected by prose, private commands or malformed descriptors',async t=>{
  const request=fixture(t,'console.log(1)')
  assert.throws(()=>parseSkillCommand({...request.command,skills:[]}),/SKILL_COMMAND_INVALID/)
  for (const patch of [{toolPolicyRef:'NATIVE_SKILL_SCRIPT_V1'}, {scope:{kind:'PRIVATE'}}, {parameters:{...request.command.parameters,entry:'../main.mjs'}}, {usageMode:'RESPONSE_V2'}]) {
    await assert.rejects(executeOffline({...request,command:{...request.command,...patch}},{}),/NATIVE_EXECUTION_TURN_FAILED/)
  }
  await assert.rejects(runProgram({...request,mayStartTurn:false},{}),/NATIVE_EXECUTION_TURN_FAILED/)
  assert.equal(request.store.read('program-start'),null)
})

test('real bwrap, read-only input, no secrets/network, bounded output and native result recovery',async t=>{
  const profile={ nativeToolchain:measureMinimalNativeExecutionToolchain({nodeBin:process.execPath}), bwrap:bwrapIdentity('/usr/bin/bwrap') }
  const request=fixture(t, `import fs from 'node:fs';import net from 'node:net';import assert from 'node:assert/strict';
    const input=JSON.parse(fs.readFileSync(0,'utf8'));
    assert.equal(fs.existsSync('/etc/passwd'),false);assert.equal(fs.existsSync('/proc/self/environ'),false);
    assert.throws(()=>fs.writeFileSync(input.files[0].path,'changed'));
    assert.throws(()=>fs.writeFileSync('/program/second','changed'));
    const socket=net.connect(4000,'127.0.0.1');socket.on('error',e=>{assert.equal(e.code,'EPERM');process.stdout.write(input.text+fs.readFileSync(input.files[0].path,'utf8'))});`)
  const result=await runProgram(request,profile)
  assert.deepEqual(request.store.loadResult(),result)
  const [file]=result.result.artifacts
  assert.equal(file.outputId, `output_${skillDigest({ threadId: 'cmd', turnId: 'msg', callId: 'program-output' })}`)
  assert.equal(file.displayName, 'result.txt')
  assert.deepEqual(readdirSync(resolve(request.store.directory, 'drafts')), [])
  assert.deepEqual(readdirSync(resolve(request.store.directory, 'outputs')), [file.outputId])
  assert.equal(request.store.read('native-turn'), null)
  assert.equal(readFileSync(request.store.verifyBlob(file.outputId,file).path,'utf8'),'测试hello')
  await assert.rejects(runProgram(request,profile),/NATIVE_EXECUTION_TURN_FAILED/)
  for(const code of ["process.exit(2)","process.stdout.write(Buffer.alloc(8388609))"]){
    const rejected=fixture(t,code)
    await assert.rejects(runProgram(rejected,profile),/NATIVE_EXECUTION_TURN_FAILED/)
    assert.equal(rejected.store.loadResult(),null)
  }
})

test('invalid stdout or lease loss cannot publish a result or restart a program', async t => {
  const profile = { nativeToolchain: measureMinimalNativeExecutionToolchain({ nodeBin: process.execPath }), bwrap: bwrapIdentity('/usr/bin/bwrap') }
  for (const invalid of [true, false]) {
    const request = fixture(t, 'console.log("text")', invalid ? 'application/pdf' : 'text/plain')
    if (!invalid) request.checkActive = () => {
      if (readdirSync(resolve(request.store.directory, 'outputs')).length) throw new Error('lease lost')
    }
    await assert.rejects(runProgram(request, profile), invalid ? /NATIVE_EXECUTION_TURN_FAILED/ : /lease lost/)
    assert.equal(request.store.loadResult(), null)
    await assert.rejects(runProgram({ ...request, checkActive() {} }, profile), /NATIVE_EXECUTION_TURN_FAILED/)
  }
})
