import * as fs from 'fs'; import * as path from 'path'; import * as crypto from 'crypto';
export const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
export function ensureDir(p:string,mode=0o700,forceChmod=false){const existed=fs.existsSync(p);fs.mkdirSync(p,{recursive:true,mode});
  if(!existed||forceChmod){try{fs.chmodSync(p,mode)}catch{}}} // never chmod pre-existing user/project dirs
export function sha256(data:Buffer|string){return crypto.createHash('sha256').update(data).digest('hex')}
export function nowIso(){return new Date().toISOString()}
export function id(prefix='id'){return prefix+'_'+crypto.randomBytes(8).toString('hex')}
export function truncate(s:string,n=3500){if(s.length<=n)return s;let cut=n;
  const c=s.charCodeAt(cut-1);if(c>=0xd800&&c<=0xdbff)cut--; // never split a surrogate pair (Telegram rejects lone surrogates)
  return s.slice(0,cut)+`\n…[truncated ${s.length-n} chars]`}
export function redact(s:string):string{
  return s
   .replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g,'[REDACTED-BOT-TOKEN]')
   .replace(/\b(sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9_-]{16,})\b/g,'[REDACTED-KEY]')
   .replace(/(Bearer\s+)\S+/gi,'$1[REDACTED]')
   .replace(/((?:api[_-]?key|authorization|token|secret|password)\s*[:=]\s*)\S+/gi,'$1[REDACTED]');
}
export function safeJsonParse<T>(s:string,fallback:T):T{try{return JSON.parse(s) as T}catch{return fallback}}
export function estimateTokens(s:string){return Math.ceil(s.length/4)}
export async function fetchWithTimeout(url:string,init:RequestInit,timeoutMs:number):Promise<Response>{
  const c=new AbortController(); const t=setTimeout(()=>c.abort(),timeoutMs);
  try{return await fetch(url,{...init,signal:c.signal})}finally{clearTimeout(t)}
}
export function isPathInside(child:string,root:string){const c=path.resolve(child),r=path.resolve(root);return c===r||c.startsWith(r+path.sep)}
