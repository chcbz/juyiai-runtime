// Operator-owned, release-local observations; never consume an inbox/skill/model supplied receipt.
import {costConfigurationObservation} from "./cost-profile-report.mjs"
import {createHash} from 'node:crypto'
import {readFileSync, lstatSync, realpathSync, mkdirSync, writeFileSync, mkdtempSync, renameSync, rmSync, existsSync} from 'node:fs'
import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {canonicalSha256} from './chat-runtime.mjs'
import {DOCUMENT_MIMES} from './native-document-toolchain.mjs'
const releaseRoot=dirname(fileURLToPath(import.meta.url)), directory=resolve(releaseRoot,'.release-readiness')
const fail=code=>{throw Object.assign(new Error(code),{code})}
const policies=['NATIVE_SKILL_SCRIPT_V1','NATIVE_DOMAIN_API_V1'], mimes=['text/plain','text/markdown','text/html','application/json','image/png',...DOCUMENT_MIMES,'application/pdf']
const allowed=(list,values)=>Array.isArray(list)&&list.every(x=>values.includes(x))&&new Set(list).size===list.length
const fileId=path=>{const st=lstatSync(path,{bigint:true});return [String(st.dev),String(st.ino)]}
function safe(path,dir){const s=lstatSync(path);if(realpathSync(path)!==path||s.uid!==process.geteuid()||(s.mode&0o022)||(dir?!s.isDirectory():!s.isFile()||s.size>65536))fail('RELEASE_READINESS_UNTRUSTED')}
function subject(p){const id=p.runtimeSubjectKey;if(!/^[a-f0-9]{64}$/.test(id)||!p.runtimeIdentity?.manifestSha256)fail('RELEASE_READINESS_SUBJECT_REQUIRED');return id}
// Deployment writes immutable release files. New installations publish observations
// separately, under the operator's installation root, not in the running artifact.
const admissionRoot = resolve(releaseRoot, '../../.runtime-admission-readiness')
const admissionPath = p => resolve(admissionRoot,canonicalSha256([fileId(releaseRoot), subject(p), p.runtimeIdentity.manifestSha256]).replace(/^sha256:/,''))
function selected(p) {
  const extra = admissionPath(p)
  if (!existsSync(extra)) return directory
  safe(admissionRoot,true); safe(extra,true); return extra
}
export async function onNewInstallation(p, certify) {
  safe(releaseRoot,true); safe(dirname(admissionRoot),true)
  mkdirSync(admissionRoot,{recursive:true,mode:0o700}); safe(admissionRoot,true)
  const target = admissionPath(p)
  if (existsSync(target)) { safe(target,true); return }
  const work = mkdtempSync(resolve(admissionRoot,'.install-'))
  try {
    const receipts = resolve(work,'receipts'); mkdirSync(receipts,{mode:0o700})
    await certify(work,receipts)
    renameSync(receipts,target)
  } finally { rmSync(work,{recursive:true,force:true}) }
}
function binding(r,schema){const p=r.profile;return canonicalSha256({manifest:p.runtimeIdentity.manifestSha256,subject:subject(p),release:fileId(releaseRoot),binary:schema.binaryIdentityDigest,resource:schema.resourceDigest,provider:p.typedInspectionProviderId,route:p.typedInspectionProviderBaseUrl,wire:p.typedInspectionProviderWireApi,network:p.typedInspectionProviderNetwork,timeout:p.typedInspectionNetworkConnectTimeoutMs,ca:r.providerCaTrust?.sha256,model:p.chatModel||p.codexModel,home:p.codexHome,bwrap:r.bwrap.sha256,catalog:r.nativeModelCatalog?.sha256,image:createHash('sha256').update(readFileSync(resolve(releaseRoot,'.sandbox-toolchain/manifest.json'))).digest('hex')})}
function declaration(raw){if(!raw||raw.schemaVersion!==1||raw.executionProtocolVersion!==6||raw.toolPolicyRef!=='NATIVE_LOCAL_FILES_V1'||!allowed(raw.outputMimeTypes,mimes)||!raw.outputMimeTypes.includes('text/plain')||raw.supportedToolPolicyRefs!==undefined&&!allowed(raw.supportedToolPolicyRefs,policies))fail('RELEASE_READINESS_DECLARATION_INVALID');return Object.freeze({schemaVersion:1,executionProtocolVersion:6,toolPolicyRef:raw.toolPolicyRef,outputMimeTypes:Object.freeze([...raw.outputMimeTypes]),...(raw.supportedToolPolicyRefs?{supportedToolPolicyRefs:Object.freeze([...raw.supportedToolPolicyRefs])}:{})})}
export async function certifyNativeRelease(r,directoryOverride=directory){const directory=directoryOverride;await r.initializeToolchain(r);const result=await r.measureNativeExecution();if(!result||!r.nativeBinaryMeasurement)fail('RELEASE_NATIVE_REGRESSION_FAILED');const record={version:1,binding:binding(r,r.nativeBinaryMeasurement),declaration:declaration(result),browser:r.nativeBrowserReady===true};safe(releaseRoot,true);mkdirSync(directory,{recursive:true,mode:0o700});safe(directory,true);writeFileSync(resolve(directory,subject(r.profile)+'.json'),JSON.stringify(record)+'\n',{flag:'wx',mode:0o600});return record.declaration}
export async function loadNativeRelease(r){return readNativeRelease(r,selected(r.profile))}
async function readNativeRelease(r,directory){const path=resolve(directory,subject(r.profile)+'.json');safe(releaseRoot,true);safe(directory,true);safe(path,false);const record=JSON.parse(readFileSync(path,'utf8'));const schema=await r.measureBinary(r.profile);if(record.version!==1||binding(r,schema)!==record.binding||typeof record.browser!=='boolean')fail('RELEASE_NATIVE_REGRESSION_STALE');const result=declaration(record.declaration);if(r.disposed)fail('NATIVE_EXECUTION_START_CANCELLED');r.nativeBinaryMeasurement=schema;r.nativeBrowserReady=record.browser;r.nativeExecutionReadback=result;return result}

// Store policy identifiers, not live readbacks (no account, environment, TLS session or PID).
const releasedInspections=new WeakSet()
export const isReleasedInspection=r=>releasedInspections.has(r) && !r.disposed && !!r.contractReadback
const policyKeys=['profileId','engineContractId','enginePolicyDigest','toolPolicyDigest','inputPolicyDigest']
function typedPath(r,kind,directory){if(!['materials','discussion'].includes(kind))fail('RELEASE_PROFILE_INVALID');return resolve(directory,subject(r.profile)+'.'+kind+'.json')}
function typedBinding(r,schema,kind){return canonicalSha256([kind,binding(r,schema),r.profile.profileId,r.profile.chatReasoningEffort,r.profile.typedInspectionEngineContractId,r.profile.typedInspectionProfileId,r.profile.typedInspectionCarrierEvidenceDigest,r.measurementInputs()])}
export async function certifyTypedRelease(r,kind,directoryOverride=directory){const directory=directoryOverride;const m=await r.measure({deploymentRegression:true});const schema=r.nativeReadback?.schema;if(!schema||!m.measured)fail('RELEASE_PROFILE_REGRESSION_FAILED');const policy=Object.fromEntries(policyKeys.map(k=>[k,m.binding[k]]));const record={version:1,binding:typedBinding(r,schema,kind),policy,attestation:m.nativeAttestationDigest,carrier:!!r.contractReadback,cost:r.discussionCostConfiguration()};safe(releaseRoot,true);mkdirSync(directory,{recursive:true,mode:0o700});safe(directory,true);writeFileSync(typedPath(r,kind,directory),JSON.stringify(record)+'\n',{flag:'wx',mode:0o600});return !!r.contractReadback||!!record.cost}
export async function loadTypedRelease(r,kind){return readTypedRelease(r,kind,selected(r.profile))}
async function readTypedRelease(r,kind,directory){const path=typedPath(r,kind,directory);safe(releaseRoot,true);safe(directory,true);safe(path,false);const record=JSON.parse(readFileSync(path,'utf8'));const schema=await r.measureBinary(r.profile);if(record.version!==1||typedBinding(r,schema,kind)!==record.binding||!/^sha256:[a-f0-9]{64}$/.test(record.attestation)||Object.keys(record.policy).sort().join()!==[...policyKeys].sort().join())fail('RELEASE_PROFILE_REGRESSION_STALE');const inputs=r.measurementInputs();if(inputs.some(x=>x.carrier==='LOCAL_FILE'))await r.initializeToolchain(r);const carrier=r.carrierEvidence({path:r.profile.typedInspectionCarrierEvidencePath,expectedDigest:r.profile.typedInspectionCarrierEvidenceDigest,binding:record.policy,supportedInputs:inputs,nativeProbeDigest:record.attestation,providerId:r.profile.typedInspectionProviderId,providerModel:r.profile.chatModel||r.profile.codexModel});if(!!carrier!==record.carrier||r.disposed)fail('RELEASE_PROFILE_REGRESSION_STALE');const cost=record.cost?costConfigurationObservation(record.cost):null;r.releaseSchema=schema;r.releaseCost=cost;r.contractReadback=carrier?Object.freeze({schemaVersion:1,measured:true,...record.policy,toolPolicy:'MANIFEST_READ_ONLY',recovery:'durable-inbox-turn-readback-v1',supportedInputs:inputs}):null;r.measurement=Object.freeze({contractReady:!!carrier});if(carrier)releasedInspections.add(r);return r.measurement}

// A build-time smoke script verifies the interpreter behavior. At use time the
// runner still checks the actual tool identity and the selected package bytes.
export function storeLocalRunnerReadback(key, readback) {
  safe(releaseRoot,true); mkdirSync(directory,{recursive:true,mode:0o700}); safe(directory,true)
  const path=resolve(directory,'node-runner.json'), record={release:fileId(releaseRoot), key, readback}
  if (existsSync(path)) { if (canonicalSha256(loadLocalRunnerReadback(key))!==canonicalSha256(readback)) fail('RELEASE_LOCAL_RUNNER_CHANGED'); return }
  writeFileSync(path,JSON.stringify(record)+'\n',{flag:'wx',mode:0o600})
}
export function loadLocalRunnerReadback(key) {
  const path=resolve(directory,'node-runner.json'); safe(releaseRoot,true);safe(directory,true);safe(path,false)
  const v=JSON.parse(readFileSync(path,'utf8'))
  if(v.key!==key || canonicalSha256(v.release)!==canonicalSha256(fileId(releaseRoot))) fail('RELEASE_LOCAL_RUNNER_CHANGED')
  return v.readback
}

// Same release checks as startup. The temporary directory is private, generated
// locally and never looked up from session data or reused by another subject.
export async function certifyModelCandidate(native, discussion, materials, probe) {
  safe(releaseRoot,true); safe(dirname(admissionRoot),true)
  mkdirSync(admissionRoot,{recursive:true,mode:0o700}); safe(admissionRoot,true)
  const receipts = mkdtempSync(resolve(admissionRoot,'.candidate-'))
  try {
    await probe(receipts)
    await certifyNativeRelease(native,receipts)
    await certifyTypedRelease(discussion,'discussion',receipts)
    if (materials) await certifyTypedRelease(materials,'materials',receipts)
    await readNativeRelease(native,receipts)
    await readTypedRelease(discussion,'discussion',receipts)
    if (materials) await readTypedRelease(materials,'materials',receipts)
  } finally { rmSync(receipts,{recursive:true,force:true}) }
}
