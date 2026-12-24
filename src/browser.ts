import * as fs from 'fs'; import * as path from 'path'; import * as net from 'net'; import * as crypto from 'crypto';
import {spawn,execFile,ChildProcess} from 'child_process';
import type {Store} from './db';
import {ensureDir,fetchWithTimeout,sleep,truncate} from './util'; import {log} from './log';
// Optional Lightpanda headless browser (AGPL-3.0): NEVER bundled with Romi-Agent.
// Downloaded on demand from Lightpanda's official GitHub release, checksum-pinned,
// run as a separate localhost-only process with telemetry disabled.
export const LIGHTPANDA_VERSION='1.0.10';
const ASSETS:Record<string,{url:string;sha256:string;bytes:number}>={
 x64:{url:'https://github.com/lightpanda-io/browser/releases/download/1.0.10/lightpanda-x86_64-linux',
  sha256:'72b2d02b9deddbd168e9aef5ee57636fd016585413d26f6d5846d48944343e82',bytes:77882696},
 arm64:{url:'https://github.com/lightpanda-io/browser/releases/download/1.0.10/lightpanda-aarch64-linux',
  sha256:'3e48324f29e8894e37794f32d6169b8f5a69bbbeda4744389f8511f0ce6c1260',bytes:75337800},
};
export const NOT_INSTALLED='Lightpanda browser is not installed. The admin can install it with /browser in Telegram (optional ~78 MB download), then retry.';
const lpEnv=()=>({...process.env,LIGHTPANDA_DISABLE_TELEMETRY:'true'});

export function isPrivateHost(hostname:string):boolean{
  const h=hostname.toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,'');
  if(h==='localhost'||h.endsWith('.local')||h.endsWith('.localhost'))return true;
  const v4=h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if(v4){const[a,b]=[Number(v4[1]),Number(v4[2])];
    return a===0||a===10||a===127||(a===172&&b>=16&&b<=31)||(a===192&&b===168)
      ||(a===169&&b===254)||(a===100&&b>=64&&b<=127)||a>=240}
  if(h.includes(':')){ // IPv6 literal
    if(h==='::1'||h==='::')return true;
    if(/^fe[89ab]/.test(h)||/^f[cd]/.test(h))return true; // link-local + unique-local
    const mapped=h.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);if(mapped)return isPrivateHost(mapped[1]);
    const hex=h.match(/::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/); // URL-normalized mapped v4
    if(hex){const hi=parseInt(hex[1],16),lo=parseInt(hex[2],16);
      return isPrivateHost(`${hi>>8}.${hi&255}.${lo>>8}.${lo&255}`)}
  }
  return false;
}
export function isPrivateUrl(raw:string):boolean{
  try{return isPrivateHost(new URL(raw).hostname)}catch{return false}
}
export function validateBrowserUrl(raw:string,allowPrivate:boolean):URL{
  let u:URL;try{u=new URL(raw)}catch{throw new Error('Invalid URL: '+raw)}
  if(u.protocol!=='http:'&&u.protocol!=='https:')
    throw new Error('Only http/https URLs are allowed (got '+u.protocol+')');
  if(!allowPrivate&&isPrivateHost(u.hostname))
    throw new Error('Private/local address blocked: '+u.hostname+
      ' (admin can allow via /settings browser_allow_private 1; opening one still needs approval)');
  return u;
}
export function redactUrl(raw:string):string{
  try{const u=new URL(raw);if(u.password)u.password='***';return u.toString()}catch{return raw}}
export interface BrowserStatus{installed:boolean;version?:string;path:string;running:boolean;currentUrl?:string;sizeBytes?:number}
export interface Snapshot{url:string;title:string;text:string;links:{text:string;href:string}[];
  elements:{selector:string;tag:string;type:string;label:string}[]}
export function formatSnapshot(s:Snapshot):string{
  const lines=[`🌐 ${s.title||'(no title)'}\n${redactUrl(s.url)}`,'',truncate(s.text||'(no visible text)',6000)];
  if(s.elements.length)lines.push('\nInteractive elements:\n'+s.elements.map(e=>
    `- ${e.selector} <${e.tag}${e.type?' type='+e.type:''}> ${e.label}`).join('\n'));
  if(s.links.length)lines.push('\nLinks:\n'+s.links.map(l=>`- ${l.text||l.href} -> ${l.href}`).join('\n'));
  return lines.join('\n');
}
interface WsLike{send(d:string):void;close():void;onopen:(()=>void)|null;onerror:((e:unknown)=>void)|null;
  onmessage:((e:{data:unknown})=>void)|null;onclose:(()=>void)|null}
const WsCtor=(globalThis as unknown as {WebSocket:new(url:string)=>WsLike}).WebSocket;

export class BrowserManager{
  private proc:ChildProcess|null=null; private ws:WsLike|null=null; private sessionId='';
  private seq=0; private pending=new Map<number,{resolve:(v:Record<string,unknown>)=>void;reject:(e:Error)=>void;timer:NodeJS.Timeout}>();
  private loadWaiters:(()=>void)[]=[]; private starting:Promise<void>|null=null;
  private idleTimer:NodeJS.Timeout|null=null; private opChain:Promise<unknown>=Promise.resolve(); private versionCache:{path:string;mtime:number;version:string}|null=null;
  currentUrl='';
  constructor(private store:Store){}
  binPath(){return process.env.ROMI_LIGHTPANDA_BIN||path.join(this.store.p.browser,'lightpanda')}
  private cookiePath(){return path.join(this.store.p.browser,'cookies.json')}
  allowPrivate(){return this.store.getSetting('browser_allow_private')==='1'}
  // Serialize page operations: one shared page, concurrent tasks must not interleave
  // navigations (proved: parallel opens hang CDP navigate until timeout).
  private locked<T>(fn:()=>Promise<T>):Promise<T>{
    const run=this.opChain.then(fn,fn);this.opChain=run.catch(()=>{});return run;
  }
  // If egress goes through an HTTP proxy (common on restricted networks), the
  // proxy itself is often a private IP and --block-private-networks would block
  // ALL browsing. In that case skip the flag (URL-level private blocking in
  // validateBrowserUrl still applies) and say so in the log.
  private blockPrivateFlag():string[]{
    if(this.allowPrivate())return[];
    if(process.env.https_proxy||process.env.HTTPS_PROXY||process.env.http_proxy||process.env.HTTP_PROXY){
      log('warn','browser: HTTP proxy env detected — skipping --block-private-networks (proxy may be a private IP); URL-level private blocking still active');
      return[]}
    return['--block-private-networks'];
  }
  installed(){try{return fs.statSync(this.binPath()).isFile()}catch{return false}}
  async status():Promise<BrowserStatus>{
    const p=this.binPath();const st:BrowserStatus={installed:this.installed(),path:p,running:!!this.proc};
    if(this.currentUrl)st.currentUrl=this.currentUrl;
    if(st.installed){try{st.sizeBytes=fs.statSync(p).size}catch{}
      st.version=await this.binaryVersion().catch(()=>undefined)}
    return st;
  }
  private async binaryVersion():Promise<string>{
    const p=this.binPath();const mtime=fs.statSync(p).mtimeMs;
    if(this.versionCache?.path===p&&this.versionCache.mtime===mtime)return this.versionCache.version;
    const out=await new Promise<string>((resolve,reject)=>{
      execFile(p,['version'],{timeout:10000,env:lpEnv()},(err,stdout)=>
        err?reject(new Error('lightpanda version failed: '+err.message)):resolve(String(stdout).trim()))});
    this.versionCache={path:p,mtime,version:out};return out;
  }
  async install(onProgress?:(pct:number,bytes:number)=>void):Promise<string>{
    const arch=process.arch;const asset=ASSETS[arch];
    if(!asset)throw new Error(`Lightpanda has no pinned build for arch "${arch}" (supported: x64, arm64)`);
    if(process.env.ROMI_LIGHTPANDA_BIN)throw new Error('ROMI_LIGHTPANDA_BIN is set — using that binary, nothing to install');
    const url=process.env.ROMI_LIGHTPANDA_URL||asset.url;
    const wantSha=(process.env.ROMI_LIGHTPANDA_SHA256||asset.sha256).toLowerCase();
    await this.close().catch(()=>{}); // never swap the binary under a running session
    ensureDir(this.store.p.browser,0o700,true);
    const dest=path.join(this.store.p.browser,'lightpanda');
    const tmp=dest+'.download-'+process.pid;
    log('info','downloading Lightpanda '+LIGHTPANDA_VERSION+' from '+url);
    const ctrl=new AbortController();const killer=setTimeout(()=>ctrl.abort(),15*60000);killer.unref();
    try{
      const r=await fetch(url,{signal:ctrl.signal});
      if(!r.ok||!r.body)throw new Error('Download failed: HTTP '+r.status+' from '+url);
      const total=Number(r.headers.get('content-length'))||asset.bytes;
      const hash=crypto.createHash('sha256');const out=fs.createWriteStream(tmp,{mode:0o600});
      let got=0,lastPct=-1;
      const reader=(r.body as ReadableStream<Uint8Array>).getReader();
      for(;;){const{done,value}=await reader.read();if(done)break;
        hash.update(value);got+=value.length;
        if(got>asset.bytes*2)throw new Error('Download larger than expected — aborting (disk protection)');
        await new Promise<void>((res,rej)=>out.write(value,e=>e?rej(e):res()));
        const pct=total?Math.floor(got*100/total):0;
        if(onProgress&&pct!==lastPct){lastPct=pct;onProgress(Math.min(pct,100),got)}}
      await new Promise<void>((res,rej)=>out.end((e?:Error|null)=>e?rej(e):res()));
      const digest=hash.digest('hex');
      if(digest!==wantSha){fs.rmSync(tmp,{force:true});
        throw new Error(`Checksum mismatch — download discarded. Expected sha256 ${wantSha}, got ${digest}`)}
      fs.chmodSync(tmp,0o755);fs.renameSync(tmp,dest);this.versionCache=null;
      const version=await this.binaryVersion();
      log('info','Lightpanda installed: '+version+' ('+got+' bytes)');
      return version;
    }catch(e){fs.rmSync(tmp,{force:true});throw e}
    finally{clearTimeout(killer)}
  }
  async remove():Promise<void>{
    await this.close();
    if(process.env.ROMI_LIGHTPANDA_BIN)throw new Error('ROMI_LIGHTPANDA_BIN is set — refusing to delete an externally managed binary');
    fs.rmSync(path.join(this.store.p.browser,'lightpanda'),{force:true});
    fs.rmSync(this.cookiePath(),{force:true});this.versionCache=null;this.currentUrl='';
  }
  private requireInstalled(){if(!this.installed())throw new Error(NOT_INSTALLED)}
  private freePort():Promise<number>{return new Promise((resolve,reject)=>{
    const s=net.createServer();s.once('error',reject);
    s.listen(0,'127.0.0.1',()=>{const a=s.address() as net.AddressInfo;s.close(()=>resolve(a.port))})})}
  private touchIdle(){
    if(this.idleTimer)clearTimeout(this.idleTimer);
    const sec=Math.max(30,Number(this.store.getSetting('browser_idle_sec'))||300);
    this.idleTimer=setTimeout(()=>{this.close().catch(()=>{})},sec*1000);this.idleTimer.unref();
  }
  async ensureRunning():Promise<void>{
    this.requireInstalled();
    if(this.proc&&this.ws){this.touchIdle();return}
    if(this.starting)return this.starting;
    this.starting=(async()=>{
      ensureDir(this.store.p.browser,0o700,true);
      const port=await this.freePort();
      const args=['serve','--host','127.0.0.1','--port',String(port),
        '--cdp-max-connections','1','--disable-metrics','--v8-max-heap-mb','256',
        '--watchdog-ms','20000','--http-timeout','20000','--cookie-jar',this.cookiePath()];
      if(fs.existsSync(this.cookiePath()))args.push('--cookie',this.cookiePath());
      args.push(...this.blockPrivateFlag());
      const proc=spawn(this.binPath(),args,{env:lpEnv(),stdio:['ignore','pipe','pipe']});
      this.proc=proc;
      proc.stderr?.on('data',d=>log('warn','lightpanda: '+String(d).trim().slice(0,300)));
      proc.on('error',e=>{log('error','lightpanda spawn failed: '+e.message);
        if(this.proc===proc){this.proc=null;this.ws=null;this.sessionId='';
          for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new Error('Browser failed to start: '+e.message))}
          this.pending.clear()}});
      proc.on('exit',code=>{if(this.proc===proc){this.proc=null;this.ws=null;this.sessionId='';
        for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new Error('Browser process exited (code '+code+')'))}
        this.pending.clear();this.chmodCookies()}});
      // wait for CDP endpoint
      let wsUrl='';
      for(let i=0;i<50&&!wsUrl;i++){
        if(this.proc!==proc)throw new Error('Lightpanda exited during startup');
        try{const r=await fetchWithTimeout(`http://127.0.0.1:${port}/json/version`,{},1000);
          const j=await r.json() as {webSocketDebuggerUrl?:string};wsUrl=j.webSocketDebuggerUrl??''}
        catch{await sleep(200)}}
      if(!wsUrl){await this.close();throw new Error('Lightpanda CDP endpoint did not come up within 10s')}
      const ws=new WsCtor(wsUrl);this.ws=ws;
      await new Promise<void>((resolve,reject)=>{
        const t=setTimeout(()=>reject(new Error('CDP WebSocket connect timeout')),10000);
        ws.onopen=()=>{clearTimeout(t);resolve()};
        ws.onerror=()=>{clearTimeout(t);reject(new Error('CDP WebSocket connect failed'))}});
      ws.onmessage=e=>this.onCdpMessage(String(e.data));
      ws.onclose=()=>{if(this.ws===ws){this.ws=null;this.sessionId='';
        for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new Error('Browser connection closed'))}
        this.pending.clear()}};
      const created=await this.cdp('Target.createTarget',{url:'about:blank'});
      const attach=await this.cdp('Target.attachToTarget',{targetId:created.targetId,flatten:true});
      this.sessionId=String(attach.sessionId);
      await this.cdp('Page.enable',{},true);await this.cdp('Runtime.enable',{},true);
      this.touchIdle();
      log('info','Lightpanda browser started on 127.0.0.1:'+port);
    })();
    try{await this.starting}catch(e){await this.close().catch(()=>{});throw e}
    finally{this.starting=null}
  }
  private chmodCookies(){try{fs.chmodSync(this.cookiePath(),0o600)}catch{}}
  private onCdpMessage(raw:string){
    let m:{id?:number;method?:string;result?:Record<string,unknown>;error?:{message?:string}};
    try{m=JSON.parse(raw)}catch{return}
    if(m.id&&this.pending.has(m.id)){const p=this.pending.get(m.id)!;this.pending.delete(m.id);clearTimeout(p.timer);
      if(m.error)p.reject(new Error('CDP error: '+(m.error.message??JSON.stringify(m.error))));
      else p.resolve(m.result??{});return}
    if(m.method==='Page.loadEventFired'){const w=this.loadWaiters.splice(0);w.forEach(f=>f())}
  }
  private cdp(method:string,params:Record<string,unknown>={},session=false):Promise<Record<string,unknown>>{
    if(!this.ws)throw new Error('Browser is not running');
    const id=++this.seq;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('CDP '+method+' timed out (20s)'))},20000);
      timer.unref();
      this.pending.set(id,{resolve,reject,timer});
      this.ws!.send(JSON.stringify({id,method,params,...(session?{sessionId:this.sessionId}:{})}));
    });
  }
  private waitLoad(timeoutMs=15000):Promise<void>{
    return new Promise(resolve=>{const done=()=>resolve();
      this.loadWaiters.push(done);const t=setTimeout(done,timeoutMs);t.unref()});
  }
  private async evaluate<T>(expression:string):Promise<T>{
    const r=await this.cdp('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},true) as
      {result?:{value?:T};exceptionDetails?:{text?:string;exception?:{description?:string}}};
    if(r.exceptionDetails)throw new Error('Page script error: '+
      (r.exceptionDetails.exception?.description||r.exceptionDetails.text||'unknown'));
    return r.result?.value as T;
  }
  open(rawUrl:string){return this.locked(()=>this.openImpl(rawUrl))}
  private async openImpl(rawUrl:string):Promise<Snapshot>{
    const u=validateBrowserUrl(rawUrl,this.allowPrivate());
    await this.ensureRunning();this.touchIdle();
    const loaded=this.waitLoad(15000);
    const nav=await this.cdp('Page.navigate',{url:u.toString()},true) as {errorText?:string};
    if(nav.errorText)throw new Error('Navigation failed: '+nav.errorText+' ('+u.toString()+')');
    await loaded;await sleep(400);
    this.currentUrl=u.toString();
    return this.snapshotImpl();
  }
  snapshot(){return this.locked(()=>this.snapshotImpl())}
  private async snapshotImpl():Promise<Snapshot>{
    await this.ensureRunning();this.touchIdle();
    const s=await this.evaluate<Snapshot>(`(()=>{const sel=e=>{if(e.id)return '#'+CSS.escape(e.id);
      const n=e.getAttribute('name');
      if(n&&document.querySelectorAll(e.tagName.toLowerCase()+'[name="'+CSS.escape(n)+'"]').length===1)
        return e.tagName.toLowerCase()+'[name="'+CSS.escape(n)+'"]';
      const parts=[];let cur=e;
      while(cur&&cur.tagName&&cur.tagName!=='HTML'){const tag=cur.tagName.toLowerCase();
        if(cur.id){parts.unshift('#'+CSS.escape(cur.id));break}
        const sibs=cur.parentElement?[...cur.parentElement.children].filter(c=>c.tagName===cur.tagName):[cur];
        parts.unshift(sibs.length>1?tag+':nth-of-type('+(sibs.indexOf(cur)+1)+')':tag);
        cur=cur.parentElement}
      return parts.join(' > ')};
      const label=e=>(e.innerText||e.value||e.placeholder||e.getAttribute('aria-label')||'').trim().replace(/\\s+/g,' ').slice(0,80);
      const els=[...document.querySelectorAll('input,textarea,select,button,a[href],[role=button]')]
        .filter(e=>e.offsetParent!==null||e.tagName==='INPUT').slice(0,40)
        .map(e=>({selector:sel(e),tag:e.tagName.toLowerCase(),type:e.getAttribute('type')||'',label:label(e)}));
      const links=[...document.querySelectorAll('a[href]')].slice(0,40)
        .map(a=>({text:(a.innerText||'').trim().replace(/\\s+/g,' ').slice(0,80),href:a.href}));
      return{url:location.href,title:document.title,
        text:(document.body?document.body.innerText:'').slice(0,6000),links,elements:els}})()`);
    this.currentUrl=s.url;return s;
  }
  click(target:string){return this.locked(()=>this.clickImpl(target))}
  private async clickImpl(target:string):Promise<Snapshot>{
    await this.ensureRunning();this.touchIdle();
    const loaded=this.waitLoad(8000);
    const r=await this.evaluate<{ok:boolean;error?:string;options?:string[]}>(`(()=>{const t=${JSON.stringify(target)};
      let el=null;try{el=document.querySelector(t)}catch(e){}
      if(!el){const cands=[...document.querySelectorAll('a,button,[role=button],input[type=submit],input[type=button]')];
        el=cands.find(e=>(e.innerText||e.value||'').trim().toLowerCase()===t.toLowerCase())
          ||cands.find(e=>(e.innerText||e.value||'').trim().toLowerCase().includes(t.toLowerCase()));
        if(!el)return{ok:false,error:'No element matches selector or text: '+t,
          options:cands.slice(0,10).map(e=>(e.innerText||e.value||e.tagName).trim().slice(0,60))}}
      el.scrollIntoView();el.click();return{ok:true}})()`);
    if(!r.ok)throw new Error(r.error+(r.options?.length?'\nAvailable: '+r.options.join(' | '):''));
    await Promise.race([loaded,sleep(900)]);await sleep(300);
    return this.snapshotImpl();
  }
  type(selector:string,text:string,submit=false){return this.locked(()=>this.typeImpl(selector,text,submit))}
  private async typeImpl(selector:string,text:string,submit=false):Promise<Snapshot>{
    await this.ensureRunning();this.touchIdle();
    const focused=await this.evaluate<{ok:boolean;error?:string}>(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});
      if(!el)return{ok:false,error:'No element matches selector: '+${JSON.stringify(selector)}};
      el.scrollIntoView();el.focus();
      if('value' in el){el.value='';el.dispatchEvent(new Event('input',{bubbles:true}))}
      return{ok:true}})()`);
    if(!focused.ok)throw new Error(focused.error);
    try{await this.cdp('Input.insertText',{text},true)}
    catch{await this.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});
      if(el&&'value' in el){el.value=${JSON.stringify(text)};
        el.dispatchEvent(new Event('input',{bubbles:true}));
        el.dispatchEvent(new Event('change',{bubbles:true}))}})()`)}
    if(submit){const loaded=this.waitLoad(10000);
      try{await this.cdp('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13},true);
        await this.cdp('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13},true)}
      catch{await this.evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});
        const f=el&&el.form;if(f)f.requestSubmit?f.requestSubmit():f.submit()})()`)}
      await Promise.race([loaded,sleep(1200)]);}
    await sleep(300);
    return this.snapshotImpl();
  }
  screenshot(){return this.locked(()=>this.screenshotImpl())}
  private async screenshotImpl():Promise<{path:string;bytes:number}>{
    await this.ensureRunning();this.touchIdle();
    const r=await this.cdp('Page.captureScreenshot',{format:'png'},true) as {data?:string};
    if(!r.data)throw new Error('Screenshot failed: empty response from browser');
    const dir=path.join(this.store.p.workspace,'browser-shots');ensureDir(dir);
    const file=path.join(dir,new Date().toISOString().replace(/[:.]/g,'-')+'.png');
    const buf=Buffer.from(r.data,'base64');fs.writeFileSync(file,buf);
    return{path:file,bytes:buf.length};
  }
  async close():Promise<void>{
    if(this.idleTimer){clearTimeout(this.idleTimer);this.idleTimer=null}
    try{this.ws?.close()}catch{}
    this.ws=null;this.sessionId='';
    const proc=this.proc;this.proc=null;
    if(proc){proc.kill('SIGTERM');
      await Promise.race([new Promise(r=>proc.once('exit',r)),sleep(3000)]);
      try{proc.kill('SIGKILL')}catch{}}
    this.chmodCookies();
  }
  async webRead(rawUrl:string):Promise<string>{
    const u=validateBrowserUrl(rawUrl,this.allowPrivate());
    if(this.installed()){
      const args=['fetch','--dump','markdown','--dump-max-bytes','20000',...this.blockPrivateFlag()];
      args.push(u.toString());
      const r=await new Promise<{code:number;stdout:string;stderr:string}>((resolve)=>{
        execFile(this.binPath(),args,{timeout:30000,maxBuffer:2*1024*1024,env:lpEnv()},
          (err,stdout,stderr)=>resolve({code:err?1:0,stdout:String(stdout),stderr:String(stderr)}))});
      if(r.code!==0||!r.stdout.trim())
        throw new Error('Lightpanda fetch failed for '+u.toString()+(r.stderr?': '+truncate(r.stderr.trim(),400):''));
      return truncate(r.stdout.trim(),12000);
    }
    // Light fallback reader: plain HTTP + tag strip. No JavaScript execution.
    const resp=await fetchGuarded(u,this.allowPrivate());
    if(!resp.ok)throw new Error('HTTP '+resp.status+' fetching '+u.toString());
    const html=Buffer.from(await resp.arrayBuffer()).subarray(0,1024*1024).toString('utf8');
    const text=html
      .replace(/<script[\s\S]*?<\/script>/gi,' ').replace(/<style[\s\S]*?<\/style>/gi,' ')
      .replace(/<!--[\s\S]*?-->/g,' ')
      .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi,'\n').replace(/<br\s*\/?>/gi,'\n')
      .replace(/<[^>]+>/g,' ')
      .replace(/&nbsp;/g,' ').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>')
      .replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'")
      .replace(/[ \t]+/g,' ').replace(/\n\s*\n+/g,'\n\n').trim();
    return truncate(text||'(no readable text found)',12000)+
      '\n\n[Note: read without a browser (no JavaScript). For JS-heavy pages, admin can install Lightpanda via /browser in Telegram.]';
  }
}
// Fetch following redirects manually, re-validating every hop: a public URL
// must not be able to redirect the reader into a private/internal address.
export async function fetchGuarded(start:URL,allowPrivate:boolean):Promise<Response>{
  let url=start;
  for(let hop=0;hop<=5;hop++){
    const resp=await fetchWithTimeout(url.toString(),
      {headers:{'User-Agent':'Romi-Agent web_read'},redirect:'manual'},15000);
    if(resp.status>=300&&resp.status<400){
      const loc=resp.headers.get('location');
      if(!loc)return resp;
      url=validateBrowserUrl(new URL(loc,url).toString(),allowPrivate);
      continue;
    }
    return resp;
  }
  throw new Error('Too many redirects fetching '+start.toString());
}
const managers=new WeakMap<Store,BrowserManager>();
export function getBrowser(store:Store):BrowserManager{
  let m=managers.get(store);if(!m){m=new BrowserManager(store);managers.set(store,m)}return m;
}
