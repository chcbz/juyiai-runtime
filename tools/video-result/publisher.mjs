// Owner process only. One sealed attempt, no browser login or storage-state export.
import fs from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
const origin='https://member.bilibili.com'
const configFile='/etc/cyf/video-result.json'
const need=ok=>{if(!ok)throw Error('unconfirmed publication')}
const hash=b=>createHash('sha256').update(b).digest('hex')
const read=p=>JSON.parse(fs.readFileSync(p))
const numeric=s=>typeof s==='string' && /^[1-9]\d{0,18}$/.test(s)
const sameTags=(a,b)=>Array.isArray(a) && JSON.stringify([...a].sort())===JSON.stringify([...b].sort())
const compact=s=>s.replace(/\s+/gu,' ').trim()
const statement='含AI生成内容'
const disclosure=p=>p.getByPlaceholder('请选择符合您视频内容的创作声明',{exact:true})
const chips=p=>p.locator('#tag-container .label-item-v2-content:visible')
const titleField=p=>p.getByPlaceholder('请输入稿件标题',{exact:true})
const editor=p=>p.locator('.ql-editor[contenteditable="true"]').first()
function record(path,data){
  const fd=fs.openSync(path,'wx',0o600)
  try{fs.writeFileSync(fd,JSON.stringify(data));fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
}
export function verifyDraft(plan,d,token){
  need(d.title===plan.title && compact(d.desc)===compact(plan.description) && sameTags(d.tag.split(','),plan.tags))
  need(d.copyright===1 && d.no_reprint===1 && d.tid===plan.tid && !!d.cover && !d.dtime && !d.season_id)
  need(d.cover43 && d.cover43!==d.cover && d.creation_statement?.id===1)
  need(d.videos.length===1 && !!token && d.videos[0].filename===token)
}
// Prior issues may share a series title. Unknown/missing identifiers still block submission.
export function conflicts(a,plan){
  const marker=plan.description.match(/制作编号：[0-9a-f]{20}$/u)?.[0]
  need(marker)
  if(a.desc?.includes(marker))return true
  return a.title===plan.title && !/制作编号：[0-9a-f]{20}$/u.test(a.desc??'')
}
export function reconcile(job,plan,click,rows){
  need(click.materialSha===job.materialSha && click.mid===job.mid && click.operation===job.operation)
  const hits=rows.filter(a=>conflicts(a,plan))
  if(!hits.length)return null
  const [a]=hits
  need(hits.length===1 && numeric(String(a.aid)) && /^BV[a-zA-Z0-9]{10}$/.test(a.bvid))
  need(a.title===plan.title && a.desc===plan.description && a.ctime*1000>=click.at-5000 && a.ctime*1000<=job.deadline)
  if(a.state!==0)return null
  return {aid:String(a.aid),bvid:a.bvid,title:plan.title}
}
// The file input exists before the uploader binds its change handler. Only retry
// an idle picker, never an upload in progress, a draft save or final submission.
export async function selectVideo(page,path,guard){
  const button=page.locator('.bcc-upload-wrapper .upload-area:visible')
  const title=titleField(page)
  for(let attempt=0;attempt<3;attempt++){
    await page.waitForLoadState('load',{timeout:30000})
    await button.waitFor({state:'visible',timeout:15000})
    await page.waitForTimeout(3000)
    guard()
    const [picker]=await Promise.all([page.waitForEvent('filechooser',{timeout:10000}),button.click({timeout:8000})])
    need((await picker.element().getAttribute('accept'))?.includes('.mp4'))
    await picker.setFiles(path)
    try{await title.waitFor({state:'visible',timeout:25000});return}
    catch(error){
      if(error.name!=='TimeoutError' || attempt===2 || !await button.isVisible() ||
          await title.count() || await page.getByText(/上传中|上传失败|验证|限频/).first().isVisible())throw error
      guard()
      await page.reload({waitUntil:'domcontentloaded'})
    }
  }
}
export function boundToken(intent,saved,matches,draft,plan){
  need(Object.keys(intent).every(k=>saved[k]===intent[k]))
  need(numeric(saved.id) && matches.length===1 && String(matches[0].id)===saved.id)
  const token=draft.videos[0].filename
  need(hash(token)===saved.tokenSha)
  verifyDraft(plan,draft,token)
  return token
}
async function populate(page,folder,plan,guard){
  await selectVideo(page,join(folder,'video.mp4'),guard)
  await page.getByText('上传完成',{exact:true}).first().waitFor({timeout:240000})
  await titleField(page).fill(plan.title)
  await editor(page).fill(plan.description)
  await page.locator('.video-human-type .select-controller').click()
  await page.locator('.human-type-list').getByText(plan.category,{exact:true}).click()
  const remove=page.locator('#tag-container .tag-pre-wrp .close:visible')
  for(let i=0;i<12 && await remove.count();i++)await remove.last().click()
  const tag=page.getByPlaceholder('按回车键Enter创建标签',{exact:true}).first()
  for(const value of plan.tags){
    await tag.fill(value);await tag.press('Enter')
    await chips(page).filter({hasText:value}).first().waitFor()
  }
  await disclosure(page).click()
  await page.locator('.statement-main .bcc-option:visible').filter({hasText:/^\s*含\s*AI\s*生成内容\s*$/}).click()
  await disclosure(page).click()
  await page.locator('.statement-main .auth-content').filter({hasText:'内容为自制：未经作者允许，禁止转载'}).click()
  await titleField(page).click()
  await page.locator('.cover-module-main:visible').click()
  const modal=page.locator('.cover-editor:visible')
  for(const [ratio,file] of [[/(?:个人空间|播放器)封面.*16:9/,'cover.jpg'],[/首页推荐封面.*4:3/,'cover-4x3.jpg']]){
    await modal.getByText(ratio).click()
    const sync=modal.locator('.sync-checkbox-wrapper:visible').filter({hasText:'双比例同步改动'}).locator('.sync-checkbox')
    const box=sync.locator('input[type=checkbox]')
    if(await box.isChecked())await sync.click()
    need(!await box.isChecked())
    await modal.locator('input[type=file][accept*="image/jpeg"]').setInputFiles(join(folder,file))
    await page.waitForTimeout(2500)
  }
  await modal.locator('.cover-editor-button .submit').filter({hasText:'完成'}).click()
  await modal.waitFor({state:'hidden'})
}
async function verifyEditor(page,plan){
  await page.waitForFunction(t=>document.querySelector('input[placeholder="请输入稿件标题"]')?.value===t,plan.title)
  need(await titleField(page).inputValue()===plan.title && compact(await editor(page).innerText())===compact(plan.description))
  need(sameTags((await chips(page).allTextContents()).map(t=>t.trim()),plan.tags))
  need((await disclosure(page).inputValue()).replace(/\s/g,'')===statement)
  need((await page.locator('.video-human-type .select-controller').innerText()).trim()===plan.category)
  need(await page.locator('.cover-module-main:visible').count()===1)
}
// Only the independent public page is allowed in this context. The Runtime
// checks the anonymous view API separately before reporting PUBLIC to the API.
export async function verifyPlayback(browser,work,mid){
  const guest=await browser.newContext({locale:'zh-CN'})
  try{
    const page=await guest.newPage(),link=`https://www.bilibili.com/video/${work.bvid}/`
    const original=()=>{const u=new URL(page.url());return u.origin==='https://www.bilibili.com' && u.pathname===`/video/${work.bvid}/`}
    let response=await page.goto(link,{waitUntil:'domcontentloaded',timeout:20000})
    // Some guest pages reload themselves. Never submit a challenge or replay requests.
    if(response?.status()===412 && original()){
      response=await page.waitForResponse(r=>r.request().isNavigationRequest() && r.frame()===page.mainFrame() && r.url().split('?')[0]===link,{timeout:52000})
    }
    if(!response?.ok() || !original())return false
    await page.waitForFunction(()=>window.__INITIAL_STATE__?.videoData?.bvid,null,{timeout:8000})
    const data=await page.evaluate(()=>{
      const v=window.__INITIAL_STATE__.videoData
      return {aid:v.aid,bvid:v.bvid,mid:v.owner?.mid,title:v.title,state:v.state,pay:v.rights?.pay,duration:v.duration}
    })
    if(data.state!==0 || data.pay!==0 || !(data.duration>0))return false
    need(data.bvid===work.bvid && String(data.aid)===work.aid && String(data.mid)===mid && data.title===work.title)
    const player=page.locator('video').first()
    const started=await player.evaluate(v=>{v.muted=true;v.play().catch(()=>{});return v.currentTime},null,{timeout:12000})
    await page.waitForFunction(start=>{const v=document.querySelector('video');return v && !v.paused && !v.error && v.readyState>=2 && v.currentTime>start+1},started,{timeout:10000})
    return original()
  }finally{await guest.close()}
}
export function checkProgram(config,job,claim,sources,raw){
  const program=config.editorial.program
  need(program?.original===true && program.noReprint===true && program.publicNarration===true)
  need(claim.operation===job.operation && claim.configSha===hash(raw) && sources.configSha===claim.configSha)
}
export async function publish(job,config,browser,viewer=browser){
  const {verb,proof,...intent}=job
  need(verb!=='submit' || config.allowPublicSubmission===true)
  need(['lookup','submit'].includes(verb) && /^[a-f0-9]{64}$/.test(job.operation))
  const folder=join(config.exports,job.operation),state=join(config.state,job.operation)
  const file=join(state,'click.json'),marker=join(state,'submit.json')
  const check=()=>{
    need(Date.now()<job.deadline && job.deadline<=config.until && job.mid===config.mid && job.publicationSha===config.publicationSha)
    need(JSON.stringify(read(configFile))===JSON.stringify(config))
    if(verb==='submit' && config.editorial){
      const sources=fs.readFileSync(join(config.inputs,job.operation,'sources.json'))
      need(hash(sources)===proof.sourcesSha)
      if(Object.hasOwn(config.editorial,'program')){
        const claim=read(join(config.state,'issue-'+job.sourceSha+'.json'))
        checkProgram(config,job,claim,JSON.parse(sources),fs.readFileSync(configFile))
      }else{
        const single=config.editorial.preapprovedIssues===true
        const key=single?'issue-'+job.sourceSha:job.operation
        const raw=fs.readFileSync(join(config.editorial.approvals,key+'.json'))
        if(single){
          const claim=read(join(config.state,key+'.json'))
          need(claim.operation===job.operation && claim.approvalSha===hash(raw))
        }
        need(JSON.parse(sources).approvalSha===hash(raw) && JSON.parse(raw).until>Date.now())
      }
    }
    const saved=read(marker)
    need(Object.keys(saved).every(k=>saved[k]===intent[k]) && saved.materialSha===job.materialSha)
  }
  check()
  const pending={...intent,status:'CHECK'}
  if(verb==='lookup' && !fs.existsSync(file))return pending
  const metadata=fs.readFileSync(join(config.inputs,job.operation,'metadata.json'))
  need(hash(metadata)===proof.metadataSha)
  const plan=JSON.parse(metadata)
  need(plan.original===true && plan.noReprint===true && plan.aiDeclaration===statement && plan.tags.length>0 && plan.tags.length<=10)
  need(plan.title===read(join(folder,'media.json')).title && plan.description.includes(`制作编号：${job.operation.slice(0,20)}`))
  const ctx=await browser.newContext({storageState:config.session,locale:'zh-CN',viewport:{width:1440,height:1000}})
  async function get(url){
    const r=await ctx.request.get(url,{headers:{referer:origin+'/'},maxRedirects:0,timeout:10000})
    need(r.ok());const body=await r.json();need(body.code===0);return body.data
  }
  async function owner(){
    const who=await get('https://api.bilibili.com/x/web-interface/nav')
    need(who.isLogin===true && String(who.mid)===job.mid);check()
  }
  async function archives(){
    const data=await get(origin+'/x/web/archives?status=all&pn=1&ps=50&coop=1&interactive=1')
    return (data.arc_audits??data.archives??data.list).map(r=>r.Archive??r)
  }
  const drafts=async()=> (await get(origin+'/x/vupre/web/draft/list')).filter(d=>d.title===plan.title)
  await owner()
  if(verb==='lookup'){
    const work=reconcile(job,plan,read(file),await archives())
    if(!work)return pending
    if(!await verifyPlayback(viewer,work,job.mid))return pending
    check();return {...intent,...work,status:'PUBLIC',bound:true,playable:true}
  }
  need(!fs.existsSync(file) && !(await archives()).some(a=>conflicts(a,plan)))
  for(const [name,sha] of Object.entries(proof.files))need(hash(fs.readFileSync(join(folder,name)))===sha)
  const page=await ctx.newPage(),upload=origin+'/platform/upload/video/frame'
  const draftFile=join(state,'draft.json')
  if(!fs.existsSync(draftFile)){
    need(!(await drafts()).length)
    await page.goto(upload,{waitUntil:'domcontentloaded'})
    const guard=()=>{need(page.url().split('?')[0]===upload);check()}
    guard()
    await populate(page,folder,plan,guard)
    await verifyEditor(page,plan);await owner()
    const [response]=await Promise.all([page.waitForResponse(r=>r.url().split('?')[0]===origin+'/x/vupre/web/draft/add' && r.request().method()==='POST'),
      page.getByText('存草稿',{exact:true}).click()])
    need((await response.json()).code===0)
    const token=response.request().postDataJSON().videos[0].filename
    const matches=await drafts();need(matches.length===1 && numeric(String(matches[0].id)))
    record(draftFile,{...intent,id:String(matches[0].id),tokenSha:hash(token)})
  }
  const saved=read(draftFile),id=saved.id
  need(numeric(id))
  const view=()=>get(origin+'/x/vupre/web/draft/view?id='+id)
  const token=boundToken(intent,saved,await drafts(),await view(),plan)
  await page.goto(upload+'?type=draft&draftId='+id,{waitUntil:'domcontentloaded'})
  await verifyEditor(page,plan);verifyDraft(plan,await view(),token)
  need(new URL(page.url()).origin===origin && new URL(page.url()).searchParams.get('draftId')===id)
  need(!(await archives()).some(a=>conflicts(a,plan)));await owner()
  check();record(file,{...intent,at:Date.now(),id,tokenSha:hash(token)})
  check();await page.getByText('立即投稿',{exact:true}).click({timeout:5000})
  await page.waitForTimeout(6000) // Never click again, including on dialogs.
  return pending
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  need(process.geteuid()!==0 && [':111',':112'].includes(process.env.DISPLAY))
  const config=read(configFile),job=read(0)
  need(job.verb==='lookup' || (job.verb==='submit' && config.allowPublicSubmission===true))
  const {chromium}=createRequire(import.meta.url)(config.playwright)
  const browser=await chromium.launch({headless:false,chromiumSandbox:true,executablePath:'/usr/bin/chromium-browser'})
  let viewer
  try{
    if(job.verb==='lookup' && config.guestChrome){
      need(config.guestChrome.startsWith('/') && hash(fs.readFileSync(config.guestChrome))===config.guestChromeSha256)
      viewer=await chromium.launch({headless:false,chromiumSandbox:true,executablePath:config.guestChrome})
    }
    process.stdout.write(JSON.stringify(await publish(job,config,browser,viewer)))
  }catch(error){
    // No browser text, URLs, session data or content in the service journal.
    const line=error.stack?.match(/publisher\.mjs:(\d+):/)?.[1]??'0'
    const kind=error.name==='TimeoutError'?'timeout':'error'
    console.error(`publisher ${kind} line=${line}`)
    process.exitCode=1
  }finally{try{await viewer?.close()}finally{await browser.close()}}
}
