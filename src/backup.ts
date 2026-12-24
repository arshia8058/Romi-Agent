import * as fs from 'fs'; import * as path from 'path';
import {Store} from './db'; import {ensureDir,fetchWithTimeout,sha256} from './util'; import {VERSION} from './config'; import {log} from './log';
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
export async function checkUpdate(repo='arshia8058/Romi-Agent'):Promise<UpdateInfo>{
  const r=await fetchWithTimeout(`https://api.github.com/repos/${repo}/releases/latest`,
    {headers:{'User-Agent':'romi-agent','Accept':'application/vnd.github+json'}},15000);
  if(r.status===404)throw new Error('No GitHub release found yet for '+repo);
  if(!r.ok)throw new Error('GitHub HTTP '+r.status);
  const j=await r.json() as {tag_name:string;assets:{name:string;browser_download_url:string}[]};
  const arch=process.arch==='arm64'?'arm64':'x64';
  const bin=j.assets.find(a=>a.name==='romi-agent-linux-'+arch);
  const sha=j.assets.find(a=>a.name==='SHA256SUMS'||a.name.endsWith('.sha256'));
  const latest=j.tag_name.replace(/^v/,'');
  return{latest,url:bin?.browser_download_url??'',shaUrl:sha?.browser_download_url??'',
    newer:latest!==VERSION&&latest>VERSION};
}
// Downloads, verifies SHA256 against SHA256SUMS, atomically replaces current binary, keeps .prev for rollback.
// Refuses (throws, touches nothing) on any checksum problem.
export async function applyUpdate(info:UpdateInfo,targetPath=process.execPath):Promise<string>{
  if(/^node(\.exe)?$/.test(path.basename(targetPath)))
    throw new Error('Running under plain Node.js (not the SEA binary) — refusing to replace the Node binary. Update via git/npm or the release binary.');
  if(!info.url||!info.shaUrl)throw new Error('Release assets incomplete (binary or SHA256SUMS missing); refusing update');
  const shaText=await (await fetchWithTimeout(info.shaUrl,{},30000)).text();
  const binRes=await fetchWithTimeout(info.url,{},120000);
  if(!binRes.ok)throw new Error('Download failed HTTP '+binRes.status);
  const buf=Buffer.from(await binRes.arrayBuffer());
  const fileName=info.url.split('/').pop()??'';
  const line=shaText.split('\n').find(l=>l.includes(fileName));
  const expected=line?.trim().split(/\s+/)[0]?.toLowerCase();
  if(!expected||sha256(buf)!==expected)throw new Error('SHA256 mismatch — refusing to install unverified binary');
  const tmp=targetPath+'.new';fs.writeFileSync(tmp,buf,{mode:0o755});
  if(fs.existsSync(targetPath))fs.copyFileSync(targetPath,targetPath+'.prev');
  fs.renameSync(tmp,targetPath);fs.chmodSync(targetPath,0o755);
  log('info','updated to '+info.latest);
  return 'Updated to '+info.latest+'. Previous binary kept at '+targetPath+'.prev (rollback: move it back). Restart the service to apply.';
}
