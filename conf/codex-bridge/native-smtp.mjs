/** Host-only authenticated submission. No plaintext, MX, subprocess or retry fallback. */
import tls from 'node:tls'
import {once} from 'node:events'
import {constants, openSync, closeSync, fstatSync, readFileSync, realpathSync} from 'node:fs'
import {isAbsolute} from 'node:path'
import {parseSkillJson} from './skill-manifest.mjs'

function requireValid(ok) { if (!ok) throw new Error('NATIVE_SMTP_INVALID') }
const mailbox = value => typeof value === 'string' && value.length<=254 &&
  /^(?=.{1,64}@)[a-zA-Z0-9_%+-]+(?:\.[a-zA-Z0-9_%+-]+)*@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(value)

// Host and sender are part of the private credential, never chosen by an execution.
function credential(file,sender) {
  requireValid(isAbsolute(file) && realpathSync(file)===file)
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const stat=fstatSync(fd,{bigint:true})
    requireValid(stat.isFile() && stat.uid===BigInt(process.geteuid()) && stat.nlink===1n &&
      (stat.mode & 0o7777n)===0o600n && stat.size>0n && stat.size<=4096n)
    const data=parseSkillJson(readFileSync(fd))
    requireValid(stat.ctimeNs===fstatSync(fd,{bigint:true}).ctimeNs && data.sender===sender && mailbox(sender) &&
      typeof data.host==='string' && data.host.length<=253 && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(data.host) &&
      typeof data.password==='string' && data.password.trim() && !/[\p{Cc}]/u.test(data.password))
    return data
  } finally {closeSync(fd)}
}

function message(sender,{operation,account,title,content}) {
  requireValid(mailbox(account) && /^[0-9a-f]{64}$/.test(operation) && typeof title==='string' && title.trim() &&
    title.length<=120 && !/[\p{Cc}\p{Cf}]/u.test(title) && typeof content==='string' && content.trim() && Buffer.byteLength(content)<=65536)
  const encode=value=>Buffer.from(value).toString('base64')
  // Each encoded word must fit its header line without splitting a UTF-8 character.
  const parts=['']
  for (const ch of title) {
    if (Buffer.byteLength(parts.at(-1)+ch)>42) parts.push('')
    parts[parts.length-1]+=ch
  }
  const subject=parts.map(p=>`=?UTF-8?B?${encode(p)}?=`).join('\r\n ')
  // Base64 cannot introduce a SMTP terminator or a new header.
  return [`From: <${sender}>`,`To: <${account}>`,`Subject: ${subject}`,`Date: ${new Date().toUTCString().replace('GMT','+0000')}`,
    `Message-ID: <${operation}@${sender.split('@')[1]}>`,'MIME-Version: 1.0','Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64','',encode(content.replace(/\r\n?|\n/g,'\r\n')).match(/.{1,76}/g).join('\r\n'),'.',''].join('\r\n')
}

function reader(socket) {
  const input=socket[Symbol.asyncIterator]()
  let pending=''
  return async () => {
    let code,lines=[],bytes=0
    for (;;) {
      while (!pending.includes('\r\n')) {
        const {value,done}=await input.next()
        requireValid(!done && pending.length+value.length<=16384)
        pending+=value.toString('latin1')
      }
      const end=pending.indexOf('\r\n'),line=pending.slice(0,end)
      pending=pending.slice(end+2);bytes+=end+2
      const match=/^([2-5]\d\d)([ -]?)(.*)$/.exec(line)
      requireValid(bytes<=16384 && match && (!code || code===Number(match[1])) && (match[2] || !match[3]))
      code=Number(match[1]);lines.push(match[3])
      if (match[2]!=='-') {requireValid(!pending);return {code,lines}}
    }
  }
}

// A lost final reply is uncertain even if the server closed cleanly. Never resubmit.
export async function submitSmtp(file,sender,delivery,current,signal) {
  let socket,submitted=false
  const active=()=>!signal.aborted && Date.now()<delivery.expiresAt && current()
  try {
    const {host,password}=credential(file,sender)
    const data=message(sender,delivery)
    if (!active()) return 'REJECTED'
    socket=tls.connect({host,servername:host,port:465,minVersion:'TLSv1.2',rejectUnauthorized:true,signal})
    socket.on('error',()=>{})
    await once(socket,'secureConnect')
    requireValid(socket.authorized)
    const read=reader(socket)
    const exchange=async (command,expected)=>{
      requireValid(active())
      if (command) socket.write(command+'\r\n')
      const reply=await read()
      requireValid(expected.includes(reply.code))
      return reply.lines
    }
    await exchange(null,[220])
    const features=await exchange('EHLO [127.0.0.1]',[250])
    requireValid(features.some(line=>/^AUTH[ =]/i.test(line) && line.split(/[ =]+/).some(x=>x.toUpperCase()==='PLAIN')))
    await exchange('AUTH PLAIN '+Buffer.from(`\0${sender}\0${password}`).toString('base64'),[235])
    await exchange(`MAIL FROM:<${sender}>`,[250])
    await exchange(`RCPT TO:<${delivery.account}>`,[250,251])
    await exchange('DATA',[354])
    const latest=credential(file,sender)
    if (!active() || latest.host!==host || latest.password!==password) return 'REJECTED'
    submitted=true
    socket.write(data)
    const {code}=await read()
    return code===250?'ACCEPTED':code>=400?'REJECTED':'UNKNOWN'
  } catch {return submitted?'UNKNOWN':socket?'REJECTED':'UNCONFIGURED'}
  finally {socket?.destroy()}
}
