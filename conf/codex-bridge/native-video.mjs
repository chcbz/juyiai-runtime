// Owner only. Never expose the local producer, upload session or claim to a model.
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { socketIdentity,local } from './native-message.mjs'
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
  const jobs=await post('take',selection)
  need(Array.isArray(jobs) && jobs.length<=1)
  if (!jobs.length)return
  const {operation,sourceSha,content,claim,materialSha,phase,deadline}=jobs[0]
  need(skillSha(operation) && skillSha(sourceSha) && typeof claim==='string' && claim.length===36 && Number.isSafeInteger(deadline))
  guard(deadline)
  const base={operation,sourceSha,mid:selection.mid,publicationSha:selection.publicationSha,deadline:Math.min(deadline,until)}
  async function call(verb,args) {
    guard(deadline)
    const result=await adapter(verb,{...base,...args})
    guard(deadline)
    need(result?.operation===operation && result.sourceSha===sourceSha && result.mid===base.mid)
    return result
  }
  async function update(verb,digest,bvid=null) {
    guard(deadline)
    const reply=await post(verb,{selection,operation,claim,materialSha:digest,bvid})
    need(reply?.phase===({seal:'CHECK',public:'PUBLIC',reject:'REJECTED'})[verb])
  }
  if (phase==='QUEUED') {
    need(!materialSha && typeof content==='string' && content.trim() && skillHash(content)===sourceSha)
    const made=await call('render',{content})
    if (made.status==='REJECTED')return update('reject',null)
    need(made.status==='READY' && skillSha(made.materialSha) && made.preflight===true && made.rightsCleared===true && made.aiDeclared===true)
    // Compare-and-set BEFORE the first write. Even a lost response leads only to lookup.
    await update('seal',made.materialSha)
    await call('submit',{materialSha:made.materialSha})
    return
  }
  need(phase==='CHECK' && content==null && skillSha(materialSha))
  const work=await call('lookup',{materialSha})
  need(work.materialSha===materialSha)
  if(work.status==='REJECTED')return update('reject',materialSha)
  if(work.status!=='PUBLIC')return
  need(bv(work.bvid) && numeric(work.aid) && work.bound===true && work.playable===true)
  if(await verify(work))await update('public',materialSha,work.bvid)
}

const selectionDigest = ({mid,publicationSha,creator,publisher}) => skillDigest([
  mid,publicationSha,creator.installationId,creator.packageSha256,publisher.installationId,publisher.packageSha256])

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

// Only advertise a locally usable, unexpired binding. A bad device cannot break presence.
export function videoProbeSha(state) {
  try {
    if(state.nativeVideoFlight || installed(state.skillRegistry).length!==2)return
    const probe=device(state)
    if(probe && Date.now()<probe.until && probe.current())return selectionDigest(probe.selection)
  } catch { /* normal take reports local configuration errors */ }
}

async function run(state) {
  const active=device(state)
  if(!active)return
  const {selection,until,current,socket,transport,profile}=active
  if(Date.now()<until && current() && transport.consumeVideoIdle?.(selectionDigest(selection)))return
  async function post(verb,data) {
    const id=randomUUID()
    const res=await transport.nativeFetch(new URL(`/internal/agent/executions/videos/${verb}`,profile.workspaceFileApiOrigin),{
      method:'POST',headers:{'Content-Type':'application/json','X-Request-Id':id,'Idempotency-Key':id},body:JSON.stringify(data),signal:AbortSignal.timeout(8000)})
    const body=await res.json()
    need(res.ok && body?.requestId===id && body.protocolVersion===1 && body.code==='E0')
    return body.data
  }
  const adapter=(verb,args)=>local(socket,verb,args,AbortSignal.timeout(Math.max(1,Math.min(args.deadline-Date.now(),verb==='lookup'?130000:900000))))
  await videoStep({selection,until,current,adapter,post})
}
export function pollNativeVideos(state, defer) {
  if(state.nativeVideoFlight || installed(state.skillRegistry).length!==2)return
  if(defer)return defer(pollNativeVideos)
  state.nativeVideoFlight=Promise.resolve().then(()=>run(state))
    .then(()=>{state.nativeVideoError=null},()=>{state.nativeVideoError='NATIVE_VIDEO_UNAVAILABLE'})
    .finally(()=>{state.nativeVideoFlight=null})
}
