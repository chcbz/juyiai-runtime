// Owner only. Never expose the local producer, upload session or claim to a model.
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { exchangeJob } from './native-host-job.mjs'
import { socketIdentity } from './native-message.mjs'
import { readNativeSkillSubjectConfig } from './native-skill-config.mjs'
import { skillDigest,skillHash,skillId,skillSha } from './skill-executor.mjs'

const need = ok => { if (!ok) throw Error('NATIVE_VIDEO_UNCONFIRMED') }
const bv = s => typeof s==='string' && /^BV[0-9A-Za-z]{10}$/.test(s)
const numeric = s => typeof s==='string' && /^[1-9][0-9]{0,18}$/.test(s)
const installed = registry => registry?.declaration?.()?.skills?.filter(x=>x.enabled && ['video-create','bilibili-publish'].includes(x.skillKey)) ?? []

// No authenticated browser, redirects, URL from an article or user-supplied origin.
export async function anonymousWork({bvid,aid,mid,title},get=fetch) {
  need(bv(bvid) && numeric(aid) && numeric(mid) && typeof title==='string' && title.trim())
  const response=await get(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`,{
    credentials:'omit',redirect:'error',signal:AbortSignal.timeout(8000)})
  if (!response.ok) return false
  const {code,data}=await response.json()
  return code===0 && data?.state===0 && data.bvid===bvid && String(data.aid)===aid &&
    String(data.owner?.mid)===mid && data.title===title && data.duration>0 && data.rights?.pay===0
}

export async function videoStep({selection,until,post,adapter,current,verify=anonymousWork}) {
  const guard=deadline=>need(current() && Date.now()<Math.min(deadline,until))
  guard(until)
  const jobs=await post('jobs',selection)
  need(Array.isArray(jobs) && jobs.length<=1)
  if (!jobs.length)return
  const {operation,sourceSha,content,claim,materialSha,phase,deadline}=jobs[0]
  need(skillSha(operation) && skillSha(sourceSha) && typeof claim==='string' && claim.length===36 && Number.isSafeInteger(deadline))
  guard(deadline)
  const base={operation,sourceSha,mid:selection.mid,publicationSha:selection.publicationSha,deadline:Math.min(deadline,until)}
  async function call(step,submit,args) {
    guard(deadline)
    const providerRequestId=skillHash(`${step}:${operation}`)
    const response=await adapter({providerRequestId, operation:step, destinationSha256:base.publicationSha,
      input:{...base,...args}},submit)
    guard(deadline)
    need(response?.providerRequestId===providerRequestId)
    if(response.status==='PENDING')return null
    if(response.status==='FAILED' && step==='owner.render')return {status:'REJECTED'}
    need(response.status==='SUCCEEDED')
    const result=response.result
    need(result?.operation===operation && result.sourceSha===sourceSha && result.mid===base.mid)
    return result
  }
  async function update(verb,digest,bvid=null) {
    guard(deadline)
    const reply=await post(verb,{selection,operation,claim,materialSha:digest,bvid})
    need(reply?.phase===({seal:'CHECK',public:'PUBLIC',reject:'REJECTED'})[verb])
  }
  if (phase==='QUEUED' || phase==='PREPARING') {
    const start=phase==='QUEUED'
    need(!materialSha && (start ? typeof content==='string' && content.trim() && skillHash(content)===sourceSha : content==null))
    const made=await call('owner.render',start,start?{content}:{})
    if(!made)return
    if (made.status==='REJECTED')return update('reject',null)
    need(made.status==='READY' && skillSha(made.materialSha) && made.preflight===true && made.rightsCleared===true && made.aiDeclared===true)
    // Compare-and-set BEFORE the first write. Even a lost response leads only to lookup.
    await update('seal',made.materialSha)
    await call('owner.publish',true,{materialSha:made.materialSha})
    return
  }
  need(phase==='CHECK' && content==null && skillSha(materialSha))
  const work=await call('owner.publish',false,{materialSha})
  if(!work)return
  need(work.materialSha===materialSha)
  if(work.status==='REJECTED')return update('reject',materialSha)
  if(work.status!=='PUBLIC')return
  need(bv(work.bvid) && numeric(work.aid) && work.bound===true && work.playable===true)
  if(await verify(work))await update('public',materialSha,work.bvid)
}

function device(state) {
  const {skillRegistry:registry,runtimeTransport:transport,profile}=state
  const fence=registry.fence
  const read=()=>readNativeSkillSubjectConfig({file:profile.skillExecutionConfigFile,scope:registry.scope})?.nativeVideo
  const config=read()
  if(!config)return
  const {socket,until,mid,publicationSha,creator,publisher}=config
  need(typeof socket==='string' && isAbsolute(socket) && Number.isSafeInteger(until) && numeric(mid) && skillSha(publicationSha))
  const selection={mid,publicationSha,creator,publisher},digest=skillDigest(config),inode=socketIdentity(socket)
  const current=()=>{
    const pins=installed(registry)
    return !state.disposed && !state.processor?.paused && transport===state.runtimeTransport && transport.ready() &&
      fence && registry===state.skillRegistry && registry.fence===fence && pins.length===2 &&
      [['video-create',creator],['bilibili-publish',publisher]].every(([key,pin])=>skillId(pin?.installationId) && skillSha(pin.packageSha256)
        && pins.some(p=>p.skillKey===key && !p.manifestSha256 && p.skillInstallationId===pin.installationId && p.packageSha256===pin.packageSha256))
      && skillDigest(read())===digest && socketIdentity(socket)===inode
  }
  return {selection,until,current,socket,transport,profile}
}

// Registration establishes the authorized device without discovering or taking work.
async function run(state,register) {
  const active=device(state)
  if(!active)return
  const {selection,until,current,socket,transport,profile}=active
  need(Date.now()<until && current())
  async function post(verb,data) {
    const id=randomUUID()
    const res=await transport.nativeFetch(new URL(`/internal/agent/executions/videos/${verb}`,profile.workspaceFileApiOrigin),{
      method:'POST',headers:{'Content-Type':'application/json','X-Request-Id':id,'Idempotency-Key':id},body:JSON.stringify(data),signal:AbortSignal.timeout(8000)})
    const body=await res.json()
    need(res.ok && body?.requestId===id && body.protocolVersion===1 && body.code==='E0')
    return body.data
  }
  if(register){
    need(await post('bind',{selection,until})===true && current())
    return
  }
  const adapter=(job,submit)=>exchangeJob(socket,job,submit,AbortSignal.timeout(Math.max(1,Math.min(job.input.deadline-Date.now(),8000))))
  await videoStep({selection,until,current,adapter,post})
}
// A hint is lossy, not an execution grant. A missed hint is retried by order review.
export function handleResultWork(state,register=false) {
  if(!state || state.disposed || state.processor?.paused || !state.runtimeTransport?.ready() || installed(state.skillRegistry).length!==2)return
  const flight=register?'resultRegistrationFlight':'nativeVideoFlight'
  if(state[flight])return state[flight]
  state[flight]=Promise.resolve().then(()=>run(state,register))
    .then(()=>{state.nativeVideoError=null;return true},()=>{state.nativeVideoError='NATIVE_VIDEO_UNAVAILABLE';return false})
    .finally(()=>{state[flight]=null})
  return state[flight]
}
