import * as fs from 'fs'; import * as path from 'path';
import {Store} from './db'; import {ensureDir,fetchWithTimeout,sha256} from './util'; import * as crypto from 'crypto'; import {VERSION} from './config'; import {log} from './log';
// Backup = consistent SQLite copy (VACUUM INTO) + manifest.json with sha256. NOTE: master.key is NOT
// included by default (secrets stay encrypted); restore on same machine keeps working. --with-key opt-in.
export function createBackup(store:Store,withKey=false):{dir:string;manifest:Record<string,unknown>}{
  const stamp=new Date().toISOString().replace(/[:.]/g,'-');
  const dir=path.join(store.p.backups,'backup-'+stamp);ensureDir(dir);
  const dbCopy=path.join(dir,'romi.db');
  store.db.exec(`VACUUM INTO '${dbCopy.replace(/'/g,"''")}'`);
  const files:Record<string,string>={'romi.db':sha256(fs.readFileSync(dbCopy))};
  if(withKey){fs.copyFileSync(path.join(store.p.home,'master.key'),path.join(dir,'master.key'));
    files['master.key']=sha256(fs.readFileSync(path.join(dir,'master.key')))}
  const manifest={version:VERSION,createdAt:new Date().toISOString(),withKey,files};
  fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(manifest,null,1));
  // keep newest 10
  const all=fs.readdirSync(store.p.backups).filter(d=>d.startsWith('backup-')).sort();
  for(const old of all.slice(0,Math.max(0,all.length-10)))fs.rmSync(path.join(store.p.backups,old),{recursive:true,force:true});
  return{dir,manifest};
}
export function verifyBackup(dir:string):{ok:boolean;error:string}{
  try{const m=JSON.parse(fs.readFileSync(path.join(dir,'manifest.json'),'utf8')) as {files:Record<string,string>};
    for(const[f,hash]of Object.entries(m.files)){const p=path.join(dir,f);
      if(!fs.existsSync(p))return{ok:false,error:'missing '+f};
      if(sha256(fs.readFileSync(p))!==hash)return{ok:false,error:'checksum mismatch: '+f}}
    return{ok:true,error:''}}catch(e){return{ok:false,error:(e as Error).message}}
}
export function restoreBackup(store:Store,dir:string):string{
  const v=verifyBackup(dir);if(!v.ok)throw new Error('Refusing restore, backup invalid: '+v.error);
  const pre=createBackup(store); // pre-restore safety copy
  store.close();
  fs.copyFileSync(path.join(dir,'romi.db'),store.p.db);
  for(const suf of['-wal','-shm'])try{fs.rmSync(store.p.db+suf)}catch{}
  if(fs.existsSync(path.join(dir,'master.key')))fs.copyFileSync(path.join(dir,'master.key'),path.join(store.p.home,'master.key'));
  return pre.dir;
}
export interface UpdateInfo{latest:string;url:string;shaUrl:string;newer:boolean}
export function cmpVersion(a:string,b:string):number{
  const pa=a.replace(/^v/,'').split('-'),pb=b.replace(/^v/,'').split('-');
  const na=pa[0].split('.').map(Number),nb=pb[0].split('.').map(Number);
  for(let i=0;i<3;i++){const d=(na[i]||0)-(nb[i]||0);if(d)return d}
  if(!pa[1]&&pb[1])return 1;if(pa[1]&&!pb[1])return -1; // release > prerelease
  return (pa[1]??'').localeCompare(pb[1]??'');
}
export interface ReleaseLike{tag_name:string;draft?:boolean;assets:{name:string;browser_download_url:string}[]}
export function pickRelease(releases:ReleaseLike[],arch:string):UpdateInfo|null{
  // NOTE: /releases/latest EXCLUDES prereleases, and Romi-Agent ships prereleases
  // during preview — so list releases and pick the highest version ourselves.
  const sorted=releases.filter(r=>!r.draft&&/^v?\d+\.\d+\.\d+/.test(r.tag_name))
    .sort((x,y)=>cmpVersion(y.tag_name,x.tag_name));
  for(const rel of sorted){
    const bin=rel.assets.find(a=>a.name==='romi-agent-linux-'+arch);
    const sha=rel.assets.find(a=>a.name==='SHA256SUMS');
    if(bin&&sha){const latest=rel.tag_name.replace(/^v/,'');
      return{latest,url:bin.browser_download_url,shaUrl:sha.browser_download_url,
        newer:cmpVersion(latest,VERSION)>0}}}
  return null;
}
export async function checkUpdate(repo='arshia8058/Romi-Agent'):Promise<UpdateInfo>{
  const r=await fetchWithTimeout(`https://api.github.com/repos/${repo}/releases?per_page=20`,
    {headers:{'User-Agent':'romi-agent','Accept':'application/vnd.github+json'}},15000);
  if(r.status===404)throw new Error('No GitHub release found yet for '+repo);
  if(!r.ok)throw new Error('GitHub HTTP '+r.status);
  const j=await r.json() as ReleaseLike[];
  const info=pickRelease(j,process.arch==='arm64'?'arm64':'x64');
  if(!info)throw new Error('No complete GitHub release (binary + SHA256SUMS) found for '+repo);
  return info;
}
// Downloads, verifies SHA256 against SHA256SUMS, atomically replaces current binary, keeps .prev for rollback.
// Refuses (throws, touches nothing) on any checksum problem.
export async function applyUpdate(info:UpdateInfo,targetPath=process.execPath):Promise<string>{
  if(/^node(\.exe)?$/.test(path.basename(targetPath)))
    throw new Error('Running under plain Node.js (not the SEA binary) — refusing to replace the Node binary. Update via git/npm or the release binary.');
  if(!info.url||!info.shaUrl)throw new Error('Release assets incomplete (binary or SHA256SUMS missing); refusing update');
  const shaText=await (await fetchWithTimeout(info.shaUrl,{},30000)).text();
  const fileName=info.url.split('/').pop()??'';
  // Exact filename match: 'romi-agent-linux-x64' is a prefix of the .tar.xz/.zip lines.
  const line=shaText.split('\n').find(l=>l.trim().split(/\s+/)[1]===fileName);
  const expected=line?.trim().split(/\s+/)[0]?.toLowerCase();
  if(!expected)throw new Error('SHA256SUMS has no entry for '+fileName+' — refusing update');
  const binRes=await fetchWithTimeout(info.url,{},300000);
  if(!binRes.ok||!binRes.body)throw new Error('Download failed HTTP '+binRes.status);
  const tmp=targetPath+'.new';
  const hash=crypto.createHash('sha256');let bytes=0;
  try{const out=fs.createWriteStream(tmp,{mode:0o755});
    const reader=(binRes.body as ReadableStream<Uint8Array>).getReader();
    for(;;){const{done,value}=await reader.read();if(done)break;
      hash.update(value);bytes+=value.length;
      if(bytes>512*1048576)throw new Error('Download larger than 512 MiB — refusing');
      await new Promise<void>((res,rej)=>out.write(value,e=>e?rej(e):res()))}
    await new Promise<void>((res,rej)=>out.end((e?:Error|null)=>e?rej(e):res()));
  }catch(e){fs.rmSync(tmp,{force:true});throw e}
  if(hash.digest('hex')!==expected){fs.rmSync(tmp,{force:true});
    throw new Error('SHA256 mismatch — refusing to install unverified binary')}
  if(fs.existsSync(targetPath))fs.copyFileSync(targetPath,targetPath+'.prev');
  fs.renameSync(tmp,targetPath);fs.chmodSync(targetPath,0o755);
  log('info','updated to '+info.latest);
  return 'Updated to '+info.latest+'. Previous binary kept at '+targetPath+'.prev (rollback: move it back). Restart the service to apply.';
}
