import * as fs from 'fs'; import * as path from 'path';
import {Store} from './db'; import {classifyCommand,detectFramework,fmtBytes,nodeEnv,runArgv,systemInfo,which} from './system';
import {ensureDir,id,isPathInside,safeJsonParse,sha256,truncate} from './util'; import {fetchWithTimeout} from './util';
import {getBrowser,formatSnapshot,isPrivateUrl} from './browser';
export interface ToolContext{store:Store;taskId:string;userId:string;projectPath?:string;
  requestApproval:(action:string,detail:string)=>Promise<boolean>;onProgress:(s:string)=>void;
  sendPhoto?:(path:string,caption?:string)=>Promise<void>}
export interface Tool{name:string;description:string;parameters:Record<string,unknown>;sensitive?:boolean|'dynamic';
  run:(args:Record<string,unknown>,ctx:ToolContext)=>Promise<string>}
const str=(a:Record<string,unknown>,k:string)=>String(a[k]??'');
const num=(a:Record<string,unknown>,k:string,d:number)=>{const n=Number(a[k]);return Number.isFinite(n)?n:d};
export function allowedRoots(store:Store):string[]{
  const extra=safeJsonParse<string[]>(store.getSetting('workspace_roots'),[]);
  const roots=[store.p.workspace,...store.listProjects().map(p=>p.path),...extra.filter(x=>typeof x==='string')];
  return [...new Set(roots.map(r=>path.resolve(r)))];
}
export function resolveAllowed(store:Store,p:string,ctx?:ToolContext):string{
  const abs=path.isAbsolute(p)?path.resolve(p):path.resolve(ctx?.projectPath||store.p.workspace,p);
  const roots=allowedRoots(store);
  if(!roots.some(r=>isPathInside(abs,r)))throw new Error('Path outside allowed roots: '+abs+' (add project or workspace_roots setting)');
  // Symlink escape guard: resolve the real path of the deepest existing ancestor.
  let probe=abs;while(!fs.existsSync(probe)&&probe!==path.dirname(probe))probe=path.dirname(probe);
  try{const real=fs.realpathSync(probe);const realRoots=roots.map(r=>{try{return fs.realpathSync(r)}catch{return r}});
    if(!realRoots.some(r=>isPathInside(real,r)))throw new Error('Path escapes allowed roots via symlink: '+abs)}catch(e){
    if((e as Error).message.includes('symlink'))throw e}
  return abs;
}
function checkpoint(ctx:ToolContext,file:string):string{
  if(!fs.existsSync(file))return '';
  const dir=path.join(ctx.store.p.checkpoints,ctx.taskId||'manual');ensureDir(dir);
  const dest=path.join(dir,sha256(file).slice(0,12)+'_'+path.basename(file)+'.bak');
  if(fs.existsSync(dest))return dest; // keep the ORIGINAL pre-task version, not intermediates
  fs.copyFileSync(file,dest);fs.writeFileSync(dest+'.meta.json',JSON.stringify({original:file,at:new Date().toISOString()}));
  return dest;
}
export function rollbackCheckpoints(store:Store,taskId:string):string[]{
  const dir=path.join(store.p.checkpoints,path.basename(taskId));const restored:string[]=[];
  if(!fs.existsSync(dir))return restored;
  for(const f of fs.readdirSync(dir)){if(!f.endsWith('.meta.json'))continue;
    const meta=JSON.parse(fs.readFileSync(path.join(dir,f),'utf8')) as {original:string};
    fs.copyFileSync(path.join(dir,f.replace('.meta.json','')),meta.original);restored.push(meta.original)}
  return restored;
}
const obj=(props:Record<string,unknown>,required:string[]=[] )=>({type:'object',properties:props,required});
const S={type:'string'};
export const TOOLS:Tool[]=[
 {name:'plan',description:'Record your execution plan steps before acting. Call first for complex tasks.',
  parameters:obj({steps:{type:'array',items:S}},['steps']),
  run:async(a,ctx)=>{const steps=(a.steps as string[]).map((s,i)=>`${i+1}. ${s}`).join('\n');
    if(ctx.taskId)ctx.store.updateTask(ctx.taskId,{plan:steps});ctx.onProgress('📋 Plan:\n'+steps);return 'Plan recorded:\n'+steps}},
 {name:'system_info',description:'CPU/RAM/disk/load/uptime of this server.',parameters:obj({}),
  run:async()=>{const s=systemInfo();return JSON.stringify({...s,mem:{...s.mem,totalFmt:fmtBytes(s.mem.total),freeFmt:fmtBytes(s.mem.free)},disk:{...s.disk,totalFmt:fmtBytes(s.disk.total),freeFmt:fmtBytes(s.disk.free)}},null,1)}},
 {name:'top_processes',description:'Top processes by CPU/memory.',parameters:obj({limit:{type:'number'}}),
  run:async(a)=>{const r=await runArgv(['ps','-eo','pid,comm,%cpu,%mem','--sort=-%cpu']);return truncate(r.stdout.split('\n').slice(0,num(a,'limit',15)+1).join('\n'))}},
 {name:'service_status',description:'systemd service status (name or "list" for failed units).',parameters:obj({name:S},['name']),
  run:async(a)=>{if(!await which('systemctl'))return 'systemctl not present on this host';
    const name=str(a,'name');const argv=name==='list'?['systemctl','--failed','--no-pager']:['systemctl','status',name,'--no-pager','-l'];
    const r=await runArgv(argv);return truncate(r.stdout||r.stderr)}},
 {name:'journal_tail',description:'Recent journal logs for a unit (or system).',parameters:obj({unit:S,lines:{type:'number'}}),
  run:async(a)=>{if(!await which('journalctl'))return 'journalctl not present';
    const argv=['journalctl','--no-pager','-n',String(Math.min(num(a,'lines',50),200))];if(a.unit)argv.push('-u',str(a,'unit'));
    const r=await runArgv(argv);return truncate(r.stdout||r.stderr)}},
 {name:'listening_ports',description:'Listening TCP/UDP ports.',parameters:obj({}),
  run:async()=>{const cmd=await which('ss')?'ss':await which('netstat')?'netstat':'';if(!cmd)return 'ss/netstat not present';
    const r=await runArgv(cmd==='ss'?['ss','-tulnp']:['netstat','-tulnp']);return truncate(r.stdout||r.stderr)}},
 {name:'port_check',description:'Check if host:port accepts TCP connection.',parameters:obj({host:S,port:{type:'number'}},['host','port']),
  run:async(a)=>{const net=await import('net');return await new Promise<string>(res=>{
    const s=net.connect(num(a,'port',0),str(a,'host'));const done=(m:string)=>{s.destroy();res(m)};
    s.setTimeout(4000,()=>done('timeout'));s.on('connect',()=>done('open'));s.on('error',e=>done('closed/error: '+e.message))})}},
 {name:'firewall_status',description:'Check ufw/iptables/nft presence and status (read-only).',parameters:obj({}),
  run:async()=>{const out:string[]=[];for(const c of['ufw','iptables','nft']){const p=await which(c);out.push(c+': '+(p?'installed':'not installed'))}
    if(await which('ufw')){const r=await runArgv(['ufw','status']);out.push(truncate(r.stdout||r.stderr,800))}return out.join('\n')}},
 {name:'node_env',description:'Versions/presence of node,npm,pnpm,yarn,pm2,nginx,docker,certbot,git,systemctl.',parameters:obj({}),
  run:async()=>JSON.stringify(await nodeEnv(),null,1)},
 {name:'docker_status',description:'Docker containers (if docker present).',parameters:obj({}),
  run:async()=>{if(!await which('docker'))return 'docker not installed';
    const r=await runArgv(['docker','ps','-a','--format','{{.Names}} {{.Status}} {{.Image}}'],{timeoutMs:15000});return truncate(r.stdout||r.stderr)}},
 {name:'shell_run',description:'Run a command as argv array (NO shell). Dangerous commands need admin approval. cwd must be inside allowed roots.',
  parameters:obj({argv:{type:'array',items:S},cwd:S,timeout_sec:{type:'number'}},['argv']),sensitive:'dynamic',
  run:async(a,ctx)=>{const argv=(a.argv as string[]).map(String);
    const cwd=a.cwd?resolveAllowed(ctx.store,str(a,'cwd'),ctx):(ctx.projectPath||ctx.store.p.workspace);
    const r=await runArgv(argv,{cwd,timeoutMs:Math.min(num(a,'timeout_sec',60),300)*1000});
    return `exit=${r.code}${r.timedOut?' (timeout)':''}\n${truncate((r.stdout+(r.stderr?'\n[stderr]\n'+r.stderr:''))||'(no output)')}`}},
 {name:'file_read',description:'Read a text file inside allowed roots (capped).',parameters:obj({path:S,max_bytes:{type:'number'}},['path']),
  run:async(a,ctx)=>{const p=resolveAllowed(ctx.store,str(a,'path'),ctx);
    const cap=Math.min(num(a,'max_bytes',20000),60000);
    const fd=fs.openSync(p,'r'); // capped read: never load a huge log into RAM on a weak VPS
    try{const size=fs.fstatSync(fd).size;const buf=Buffer.alloc(Math.min(size,cap+1));
      const n=fs.readSync(fd,buf,0,buf.length,0);
      return truncate(buf.subarray(0,n).toString('utf8'),cap)+(size>cap?`\n[file is ${size} bytes, showing first ${cap}]`:'')}
    finally{fs.closeSync(fd)}}},
 {name:'file_write',description:'Write/create a file inside allowed roots. Previous version checkpointed for rollback.',
  parameters:obj({path:S,content:S},['path','content']),
  run:async(a,ctx)=>{const p=resolveAllowed(ctx.store,str(a,'path'),ctx);ensureDir(path.dirname(p),0o755); // project dirs must stay readable by the app/web server
    const cp=checkpoint(ctx,p);fs.writeFileSync(p,str(a,'content'));
    return `Wrote ${p} (${str(a,'content').length} chars)${cp?' checkpoint='+cp:''}`}},
 {name:'file_edit',description:'Replace exact old_text with new_text in a file (must occur once unless replace_all). Checkpointed.',
  parameters:obj({path:S,old_text:S,new_text:S,replace_all:{type:'boolean'}},['path','old_text','new_text']),
  run:async(a,ctx)=>{const p=resolveAllowed(ctx.store,str(a,'path'),ctx);const cur=fs.readFileSync(p,'utf8');
    const oldT=str(a,'old_text');const count=cur.split(oldT).length-1;
    if(count===0)throw new Error('old_text not found in '+p);
    if(count>1&&!a.replace_all)throw new Error(`old_text occurs ${count} times; set replace_all or add context`);
    const cp=checkpoint(ctx,p);fs.writeFileSync(p,a.replace_all?cur.split(oldT).join(str(a,'new_text')):cur.replace(oldT,str(a,'new_text')));
    return `Edited ${p} (${count} replacement(s)) checkpoint=${cp}`}},
 {name:'file_list',description:'List directory inside allowed roots.',parameters:obj({path:S}),
  run:async(a,ctx)=>{const p=resolveAllowed(ctx.store,str(a,'path')||'.',ctx);
    return fs.readdirSync(p,{withFileTypes:true}).slice(0,200).map(e=>(e.isDirectory()?'📁 ':'📄 ')+e.name).join('\n')||'(empty)'}},
 {name:'file_search',description:'Search text in project/workspace (ripgrep if present, else walk). Capped results.',
  parameters:obj({query:S,path:S},['query']),
  run:async(a,ctx)=>{const root=resolveAllowed(ctx.store,str(a,'path')||'.',ctx);const q=str(a,'query');
    if(await which('rg')){const r=await runArgv(['rg','-n','--max-count','5','-g','!node_modules','-g','!.git','--',q,root],{timeoutMs:20000});
      return truncate(r.stdout||'(no matches)')}
    const hits:string[]=[];const walk=(d:string,depth:number)=>{if(depth>6||hits.length>=100)return;
      for(const e of fs.readdirSync(d,{withFileTypes:true})){if(['node_modules','.git'].includes(e.name))continue;
        const p=path.join(d,e.name);if(e.isDirectory())walk(p,depth+1);
        else if(e.isFile()){let lines:string[]=[];try{if(fs.statSync(p).size>=512000)continue;lines=fs.readFileSync(p,'utf8').split('\n')}catch{continue}
          lines.forEach((l,i)=>{if(l.includes(q)&&hits.length<100)hits.push(`${p}:${i+1}: ${l.trim().slice(0,160)}`)})}}};
    walk(root,0);return truncate(hits.join('\n')||'(no matches)')}},
 {name:'git',description:'Git read ops: status|diff|log|branch. Commit is separate (approval).',
  parameters:obj({op:S,path:S},['op']),
  run:async(a,ctx)=>{const cwd=resolveAllowed(ctx.store,str(a,'path')||'.',ctx);const op=str(a,'op');
    const map:Record<string,string[]>={status:['git','status','--short','--branch'],diff:['git','diff','--stat'],log:['git','log','--oneline','-15'],branch:['git','branch','-a']};
    if(!map[op])throw new Error('op must be status|diff|log|branch');
    const r=await runArgv(map[op],{cwd});return truncate(r.stdout||r.stderr||'(clean)')}},
 {name:'git_commit',description:'Stage all and commit. Requires admin approval.',parameters:obj({message:S,path:S},['message']),sensitive:true,
  run:async(a,ctx)=>{const cwd=resolveAllowed(ctx.store,str(a,'path')||'.',ctx);
    await runArgv(['git','add','-A'],{cwd});const r=await runArgv(['git','commit','-m',str(a,'message')],{cwd});
    return truncate(r.stdout||r.stderr)}},
 {name:'project_detect',description:'Detect framework/package manager of a Node project directory.',parameters:obj({path:S},['path']),
  run:async(a,ctx)=>{const p=resolveAllowed(ctx.store,str(a,'path'),ctx);return JSON.stringify(detectFramework(p),null,1)}},
 {name:'http_check',description:'HTTP GET check: status + latency (no body dump).',parameters:obj({url:S},['url']),sensitive:'dynamic',
  run:async(a)=>{const t=Date.now();const r=await fetchWithTimeout(str(a,'url'),{},10000);
    return `HTTP ${r.status} in ${Date.now()-t}ms`}},
 {name:'memory_save',description:'Save a long-term memory (kind: fact|project|decision|error_solution|task).',
  parameters:obj({content:S,kind:S,tags:S},['content']),
  run:async(a,ctx)=>'Saved memory '+ctx.store.addMemory(str(a,'kind')||'fact',str(a,'content'),'',str(a,'tags'))},
 {name:'memory_search',description:'Search long-term memory.',parameters:obj({query:S},['query']),
  run:async(a,ctx)=>ctx.store.searchMemories(str(a,'query')).map(m=>`[${m.kind}] ${m.content}`).join('\n')||'(nothing found)'},
 {name:'rollback',description:'Roll back file edits checkpointed in this task.',parameters:obj({}),
  run:async(_a,ctx)=>{const r=rollbackCheckpoints(ctx.store,ctx.taskId);return r.length?'Restored:\n'+r.join('\n'):'No checkpoints for this task'}},
 {name:'web_read',description:'Read a web page as text/markdown. Uses the Lightpanda browser if installed (JavaScript runs), else a plain no-JS reader. Private/local URLs need admin approval.',
  parameters:obj({url:S},['url']),sensitive:'dynamic',
  run:async(a,ctx)=>getBrowser(ctx.store).webRead(str(a,'url'))},
 {name:'browser_open',description:'Open a URL in the Lightpanda headless browser and return a snapshot (title, text, links, interactive elements with selectors). Requires Lightpanda installed via /browser in Telegram. Private/local URLs need admin approval.',
  parameters:obj({url:S},['url']),sensitive:'dynamic',
  run:async(a,ctx)=>formatSnapshot(await getBrowser(ctx.store).open(str(a,'url')))},
 {name:'browser_snapshot',description:'Snapshot of the page currently open in the browser (title, text, links, interactive elements). Requires Lightpanda installed via /browser.',
  parameters:obj({}),
  run:async(_a,ctx)=>formatSnapshot(await getBrowser(ctx.store).snapshot())},
 {name:'browser_click',description:'Click an element in the open browser page by CSS selector or visible text. Returns the new snapshot. Requires Lightpanda installed via /browser.',
  parameters:obj({target:S},['target']),
  run:async(a,ctx)=>formatSnapshot(await getBrowser(ctx.store).click(str(a,'target')))},
 {name:'browser_type',description:'Type text into an input/textarea in the open browser page (CSS selector from snapshot). submit=true presses Enter / submits the form and needs admin approval. Requires Lightpanda installed via /browser.',
  parameters:obj({selector:S,text:S,submit:{type:'boolean'}},['selector','text']),sensitive:'dynamic',
  run:async(a,ctx)=>formatSnapshot(await getBrowser(ctx.store).type(str(a,'selector'),str(a,'text'),a.submit===true))},
 {name:'browser_screenshot',description:'Screenshot the open browser page (PNG). Sent to the admin in Telegram when possible, else saved in workspace/browser-shots. Rendering is text-layout, not pixel-perfect Chrome. Requires Lightpanda installed via /browser.',
  parameters:obj({}),
  run:async(_a,ctx)=>{const shot=await getBrowser(ctx.store).screenshot();
    if(ctx.sendPhoto){await ctx.sendPhoto(shot.path,'🌐 Browser screenshot');return `Screenshot sent to admin (${shot.bytes} bytes, saved at ${shot.path})`}
    return `Screenshot saved: ${shot.path} (${shot.bytes} bytes)`}},
 {name:'browser_close',description:'Close the browser session (frees RAM; cookies are kept).',
  parameters:obj({}),
  run:async(_a,ctx)=>{await getBrowser(ctx.store).close();return 'Browser session closed.'}},
];
export const ROLES:Record<string,{label:string;tools:string[]|'all';prompt:string}>={
 main:{label:'Main Agent',tools:'all',prompt:'You are Romi-Agent, an autonomous server/coding/DevOps agent. Plan, use tools, verify results, report honestly. Never invent results.'},
 coding:{label:'Coding Agent',tools:['plan','file_read','file_write','file_edit','file_list','file_search','git','git_commit','project_detect','shell_run','memory_save','memory_search','rollback','node_env','web_read'],prompt:'You are the Coding Agent. Analyze before editing, make minimal correct changes, run tests via shell_run, verify.'},
 devops:{label:'DevOps Agent',tools:['plan','system_info','top_processes','service_status','journal_tail','listening_ports','port_check','firewall_status','node_env','docker_status','shell_run','http_check','memory_save','memory_search','web_read','browser_open','browser_snapshot','browser_screenshot'],prompt:'You are the DevOps Agent. Diagnose with evidence before changing anything. Sensitive changes need approval.'},
 debugger:{label:'Debugger Agent',tools:['plan','file_read','file_search','file_list','journal_tail','service_status','shell_run','git','memory_search','memory_save','system_info'],prompt:'You are the Debugger Agent. Find root cause from logs/code, prove it, then fix minimally.'},
 security:{label:'Security Agent',tools:['plan','system_info','listening_ports','firewall_status','journal_tail','file_read','file_search','shell_run','memory_search','web_read','browser_open','browser_snapshot'],prompt:'You are the Security Agent. Audit read-only first; report risks with evidence; changes need approval.'},
 research:{label:'Research Agent',tools:['plan','http_check','memory_search','memory_save','file_read','file_search','web_read','browser_open','browser_snapshot','browser_click','browser_type','browser_screenshot','browser_close'],prompt:'You are the Research Agent. Gather evidence, cite what you checked, separate facts from guesses.'},
 monitor:{label:'Monitor Agent',tools:['system_info','top_processes','service_status','listening_ports','docker_status','http_check','journal_tail','web_read'],prompt:'You are the Monitor Agent. Report health concisely with numbers.'},
};
export function toolsForRole(role:string,extra:Tool[]=[]):Tool[]{
  const r=ROLES[role]??ROLES.main;const base=r.tools==='all'?TOOLS:TOOLS.filter(t=>(r.tools as string[]).includes(t.name));
  return[...base,...extra];
}
export function isSensitive(tool:Tool,args:Record<string,unknown>):{sensitive:boolean;reason:string}{
  if(tool.sensitive===true)return{sensitive:true,reason:tool.name+' always requires approval'};
  if(tool.sensitive==='dynamic'&&tool.name==='shell_run'){const argv=(args.argv as string[]||[]).map(String);
    const c=classifyCommand(argv);return{sensitive:c.dangerous,reason:c.reason}}
  if((tool.name==='browser_open'||tool.name==='web_read'||tool.name==='http_check')&&isPrivateUrl(String(args.url??'')))
    return{sensitive:true,reason:'private/local URL: '+String(args.url)};
  if(tool.name==='browser_click'&&/\b(delete|remove|pay|purchase|confirm|submit|send|حذف|پرداخت|تأیید|ارسال)\b/i.test(String(args.target??'')))
    return{sensitive:true,reason:'destructive-looking browser click: '+String(args.target)};
  if(tool.name==='browser_type'&&args.submit===true)
    return{sensitive:true,reason:'form submission via browser_type'};
  if(tool.name.startsWith('plugin_')&&tool.sensitive!==false)return{sensitive:true,reason:'plugin tool (grant in settings plugin_auto_approve to skip)'};
  return{sensitive:false,reason:''};
}
export function validateArgs(tool:Tool,args:Record<string,unknown>):string{
  const req=(tool.parameters.required as string[]|undefined)??[];
  for(const k of req)if(args[k]===undefined||args[k]==='')return `missing required argument: ${k}`;
  return '';
}
export {id as _id};
