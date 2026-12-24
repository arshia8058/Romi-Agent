import * as fs from 'fs'; import * as path from 'path';
import {Store,botToken} from './db'; import {Telegram,TgUpdate} from './telegram';
import {PRESETS,preset,validateProvider,ProviderConfig,normalizeEndpoint} from './providers';
import {runAgentTask,cancelTask,recoverTasks,pickProvider} from './agent';
import {systemInfo,fmtBytes,detectFramework,classifyCommand,runArgv} from './system';
import {listPlugins} from './plugins'; import {createBackup,checkUpdate,applyUpdate} from './backup';
import {tailLog,log} from './log'; import {redact,truncate,safeJsonParse} from './util'; import {VERSION} from './config';
import {getBrowser,LIGHTPANDA_VERSION} from './browser';
interface Conv{step:string;data:Record<string,string>;expires:number}
const HELP=`🤖 Romi-Agent ${VERSION}
Just send a message = task for the agent (prefix /coding /devops /debug /security /research /monitor for a specialist role).
/status system+agent • /models /providers /addprovider /removeprovider /switchmodel
/memory list|add <text>|del <id> • /tasks • /cancel <taskId>
/projects list|add <path> • /servers • /terminal <argv…> (approval for sensitive)
/settings [key value] • /logs • /plugins [enable|disable <name>]
/backup • /update [apply] • /rollback <taskId> • /retry <taskId> • /rolemodel <role> <providerId> <model>
/browser [install|test|remove|close] — optional Lightpanda web browser for the agent • /help`;
export class Gateway{
  tg:Telegram; adminId:string; private conv=new Map<string,Conv>();
  private approvals=new Map<string,{resolve:(b:boolean)=>void;userId:string;expires:number}>();
  private rate=new Map<string,number[]>(); private running=true; private browserInstalling=false;
  private unauthReply=new Map<string,number>();
  constructor(private store:Store){this.tg=new Telegram(botToken(store));this.adminId=store.kvGet('admin_user_id')}
  stop(){this.running=false}
  private rateOk(userId:string){const now=Date.now();const limit=Number(this.store.getSetting('rate_limit_per_min'))||30;
    const arr=(this.rate.get(userId)??[]).filter(t=>now-t<60000);arr.push(now);this.rate.set(userId,arr);return arr.length<=limit}
  async requestApproval(taskId:string,action:string,detail:string):Promise<boolean>{
    const aid=this.store.createApproval(taskId,this.adminId,action,detail);
    // Register the waiter BEFORE sending: a fast tap must not find 'no pending'.
    const decision=new Promise<boolean>(resolve=>{
      this.approvals.set(aid,{resolve,userId:this.adminId,expires:Date.now()+600000});
      const t=setTimeout(()=>{if(this.approvals.delete(aid)){this.store.setApproval(aid,'expired');resolve(false)}},600000);
      t.unref();});
    try{await this.tg.send(this.adminId,`🔐 Approval needed\nTask: ${taskId}\nAction: ${action}\n${truncate(detail,1200)}\nExpires in 10 min.`,
      [[{text:'✅ Approve',callback_data:'appr:'+aid},{text:'❌ Reject',callback_data:'rej:'+aid}]]);}
    catch(e){const pending=this.approvals.get(aid);this.approvals.delete(aid);
      this.store.setApproval(aid,'expired');pending?.resolve(false);
      log('error','approval send failed: '+redact((e as Error).message))}
    return decision;
  }
  async run(){
    const recovered=recoverTasks(this.store);
    if(recovered)await this.tg.send(this.adminId,`♻️ Romi-Agent restarted. ${recovered} interrupted task(s) marked interrupted (see /tasks) — not silently resumed.`).catch(()=>{});
    let offset=Number(this.store.kvGet('tg_offset')||0);
    await this.tg.deleteWebhook(); // a leftover webhook makes getUpdates fail with 409 forever
    log('info','gateway polling started');
    let conflictNotified=false;
    while(this.running){
      try{const updates=await this.tg.getUpdates(offset,25);conflictNotified=false;
        for(const u of updates){offset=u.update_id+1;this.store.kvSet('tg_offset',String(offset));
          this.handle(u).catch(e=>log('error','handle: '+(e as Error).message))}}
      catch(e){const msg=redact((e as Error).message);log('error','poll: '+msg);
        if(/409|conflict/i.test(msg)){ // another instance polling the same bot
          if(!conflictNotified){conflictNotified=true;
            await this.tg.send(this.adminId,'⚠️ Another Romi-Agent instance (or bot client) is polling this bot token — Telegram allows only one. Stop the other instance; this one keeps retrying.').catch(()=>{})}
          await new Promise(r=>setTimeout(r,15000))}
        else await new Promise(r=>setTimeout(r,3000))}
    }
  }
  // exposed for tests: process one update without polling
  async handle(u:TgUpdate){
    if(u.callback_query)return this.onCallback(u);
    const m=u.message;if(!m?.from)return;
    const userId=String(m.from.id),chatId=m.chat.id;
    if(userId!==this.adminId){log('warn',`unauthorized telegram user ${userId}`);this.store.audit(userId,'unauthorized','message rejected');
      if(Date.now()-(this.unauthReply.get(userId)??0)>60000){this.unauthReply.set(userId,Date.now());
        await this.tg.send(chatId,`⛔ Unauthorized. This agent is private.\nYour Telegram ID is ${userId} — if you are the owner, this ID must match the one entered at install time.`).catch(()=>{})}
      return}
    if(!this.rateOk(userId)){await this.tg.send(chatId,'⏳ Rate limit — wait a minute.');return}
    if(m.document){if((m.document.file_size??0)>20*1048576){await this.tg.send(chatId,'❌ File too large (Telegram bot limit 20 MiB).');return}
      try{const dest=await this.tg.downloadFile(m.document.file_id,this.store.p.inbox,m.document.file_name||'file');
      await this.tg.send(chatId,`📥 Saved to inbox: ${dest} (${m.document.file_size??'?'} bytes). Ask me to analyze it.`)}
      catch(e){await this.tg.send(chatId,'❌ Download failed: '+(e as Error).message)}return}
    const text=(m.text??'').trim();
    if(!text){if(m.photo||m.voice||m.video||m.sticker)
      await this.tg.send(chatId,'ℹ️ I can read text and documents (files) for now — photos/voice are not supported yet. Send a file or describe it in text.');
      return}
    let conv=this.conv.get(userId);
    if(conv&&Date.now()>conv.expires){this.conv.delete(userId);conv=undefined}
    if(conv&&!text.startsWith('/'))return this.onConv(chatId,userId,conv,text,m.message_id);
    if(text.startsWith('/'))return this.onCommand(chatId,userId,text);
    return this.startTask(chatId,userId,'main',text);
  }
  private async onCallback(u:TgUpdate){
    const cq=u.callback_query!;const userId=String(cq.from.id);const data=cq.data??'';
    await this.tg.answerCallback(cq.id);
    if(userId!==this.adminId)return;
    const chatId=cq.message?.chat.id??Number(this.adminId);
    if(data.startsWith('appr:')||data.startsWith('rej:')){
      const aid=data.slice(data.indexOf(':')+1);const pending=this.approvals.get(aid);const row=this.store.getApproval(aid);
      if(!pending||!row||row.user_id!==userId||Date.now()>pending.expires){
        await this.tg.send(chatId,'⚠️ Approval expired or not yours.');return}
      this.approvals.delete(aid);const ok=data.startsWith('appr:');
      this.store.setApproval(aid,ok?'approved':'rejected');this.store.audit(userId,ok?'approve':'reject',row.action);
      pending.resolve(ok);await this.tg.send(chatId,ok?'✅ Approved.':'❌ Rejected.');return}
    if(data.startsWith('prov:')){const type=data.slice(5);const p=preset(type);if(!p)return;
      this.conv.set(userId,{step:p.needsEndpoint?'endpoint':'apikey',data:{type},expires:Date.now()+600000});
      await this.tg.send(chatId,p.needsEndpoint?`Endpoint URL for ${p.label} (default ${p.baseUrl||'—'}, send "-" for default):`
        :`Send API key for ${p.label} (stored encrypted, never shown again):`);return}
    if(data.startsWith('model:')){const conv=this.conv.get(userId);if(!conv)return;
      const models=safeJsonParse<string[]>(conv.data.models||'[]',[]);
      conv.data.model=models[Number(data.slice(6))]??'';if(!conv.data.model)return;
      return this.finishAddProvider(chatId,userId,conv)}
    if(data.startsWith('switch:')){const[,pid,idx]=data.split(':');const p=this.store.getProvider(pid);
      if(p){const model=safeJsonParse<string[]>(p.models,[])[Number(idx)]||p.default_model;
        this.store.setSetting('active_provider_id',pid);this.store.updateProvider(pid,{default_model:model});
        await this.tg.send(chatId,`✅ Active: ${p.name} / ${model}`)}return}
    if(data.startsWith('testprov:')){const p=this.store.getProvider(data.slice(9));if(!p)return;
      await this.tg.send(chatId,'🔎 Testing '+p.name+' (real request)…');
      try{const{models,note}=await validateProvider({type:p.type,baseUrl:p.base_url,apiKey:this.store.providerKey(p),
          model:p.default_model,timeoutMs:Number(this.store.getSetting('provider_timeout_ms'))||60000,retries:1});
        this.store.updateProvider(p.id,{status:'connected',last_error:'',models:JSON.stringify(models.length?models:safeJsonParse(p.models,[]))});
        await this.tg.send(chatId,`✅ ${p.name} connected (${note}, ${models.length} models).`)}
      catch(e){this.store.updateProvider(p.id,{status:'error',last_error:redact((e as Error).message).slice(0,300)});
        await this.tg.send(chatId,'❌ '+p.name+' test FAILED: '+redact((e as Error).message))}return}
    if(data.startsWith('rmprov:')){const pid=data.slice(7);const p=this.store.getProvider(pid);if(!p)return;
      await this.tg.send(chatId,`Remove provider ${p.name} (${p.default_model}) and its stored API key?`,
        [[{text:'🗑 Yes, remove',callback_data:'rmprovok:'+pid},{text:'Cancel',callback_data:'rmprovno'}]]);return}
    if(data.startsWith('rmprovok:')){const pid=data.slice(9);const p=this.store.getProvider(pid);
      this.store.deleteProvider(pid);await this.tg.send(chatId,'🗑 Removed provider '+(p?.name??pid));return}
    if(data==='rmprovno'){await this.tg.send(chatId,'Cancelled.');return}
    if(data.startsWith('browser:'))return this.onBrowserAction(chatId,data.slice(8));
  }
  private async browserStatus(chatId:number){
    const b=getBrowser(this.store);const st=await b.status();
    if(!st.installed)return this.tg.send(chatId,
      `🌐 Browser: Lightpanda not installed.\nOptional lightweight headless browser (v${LIGHTPANDA_VERSION}, ~78 MB download from Lightpanda's official GitHub, checksum-verified). `+
      `Lets the agent open/read/click/type on web pages and send screenshots. Without it, web_read still works as a plain no-JS reader.`,
      [[{text:'⬇️ Install Lightpanda (~78 MB)',callback_data:'browser:install'}]]);
    return this.tg.send(chatId,
      `🌐 Browser: Lightpanda ${st.version??'(version unknown)'} installed (${st.sizeBytes?fmtBytes(st.sizeBytes):'?'})\n`+
      `Session: ${st.running?'running':'not running (starts on first use, idle-closes)'}${st.currentUrl?'\nCurrent page: '+st.currentUrl:''}\n`+
      `Private/local sites: ${b.allowPrivate()?'allowed (approval still required)':'blocked (default)'}`,
      [[{text:'🧪 Test (open example.com)',callback_data:'browser:test'},
        {text:'⏹ Close session',callback_data:'browser:close'}],
       [{text:'🗑 Remove browser',callback_data:'browser:remove'}]]);
  }
  private async onBrowserAction(chatId:number,action:string){
    const b=getBrowser(this.store);
    if(action==='install'){
      if(this.browserInstalling)return this.tg.send(chatId,'⏳ Browser install already in progress…');
      this.browserInstalling=true;
      const msgId=await this.tg.send(chatId,'⬇️ Downloading Lightpanda (~78 MB)… 0%');
      let lastShown=-1;
      try{const version=await b.install(pct=>{if(pct>=lastShown+10||pct===100){lastShown=pct;
          this.tg.edit(chatId,msgId,`⬇️ Downloading Lightpanda (~78 MB)… ${pct}%`)}});
        this.store.audit(this.adminId,'browser_install','lightpanda '+version);
        await this.tg.edit(chatId,msgId,`✅ Lightpanda ${version} installed (checksum verified).`);
        return this.browserStatus(chatId);
      }catch(e){await this.tg.send(chatId,'❌ Browser install FAILED: '+redact((e as Error).message));return}
      finally{this.browserInstalling=false}
    }
    if(action==='test'){
      if(!b.installed())return this.browserStatus(chatId);
      await this.tg.send(chatId,'🧪 Opening https://example.com in Lightpanda…');
      try{const s=await b.open('https://example.com');
        await this.tg.send(chatId,`✅ Browser test OK\nTitle: ${s.title}\n${truncate(s.text,500)}`)}
      catch(e){await this.tg.send(chatId,'❌ Browser test FAILED: '+redact((e as Error).message))}
      return;
    }
    if(action==='close'){await b.close();return this.tg.send(chatId,'⏹ Browser session closed (cookies kept).')}
    if(action==='remove')return this.tg.send(chatId,'Remove Lightpanda binary + saved cookies? The agent loses browser tools until reinstalled.',
      [[{text:'🗑 Yes, remove',callback_data:'browser:remove_confirm'},{text:'Cancel',callback_data:'browser:status'}]]);
    if(action==='remove_confirm'){
      try{await b.remove();this.store.audit(this.adminId,'browser_remove','lightpanda');
        return this.tg.send(chatId,'🗑 Lightpanda removed.')}
      catch(e){return this.tg.send(chatId,'❌ Remove failed: '+redact((e as Error).message))}}
    return this.browserStatus(chatId);
  }
  private async onConv(chatId:number,userId:string,conv:Conv,text:string,messageId=0){
    const p=preset(conv.data.type)!;
    if(conv.step==='endpoint'){conv.data.baseUrl=text==='-'?p.baseUrl:normalizeEndpoint(text);
      if(p.needsKey||conv.data.type==='custom'){conv.step='apikey';
        await this.tg.send(chatId,conv.data.type==='custom'?'Send API key, or "-" if none (encrypted at rest):':'Send API key (encrypted at rest):');return}
      return this.validateAndPickModel(chatId,userId,conv)}
    if(conv.step==='apikey'){conv.data.apiKey=text==='-'?'':text;this.conv.set(userId,conv);
      if(messageId)void this.tg.deleteMessage(chatId,messageId); // don't leave the key in chat history
      return this.validateAndPickModel(chatId,userId,conv)}
    if(conv.step==='model_manual'){conv.data.model=text;return this.finishAddProvider(chatId,userId,conv)}
    if(conv.step==='project_path'){this.conv.delete(userId);return this.addProject(chatId,text)}
  }
  private cfg(conv:Conv):ProviderConfig{const p=preset(conv.data.type)!;
    return{type:conv.data.type,baseUrl:conv.data.baseUrl||p.baseUrl,apiKey:conv.data.apiKey||'',model:conv.data.model||'',
     timeoutMs:Number(this.store.getSetting('provider_timeout_ms'))||60000,retries:1}}
  private async validateAndPickModel(chatId:number,userId:string,conv:Conv){
    await this.tg.send(chatId,'🔎 Validating provider connection (real request)…');
    try{const{models,note}=await validateProvider(this.cfg(conv));
      conv.data.models=JSON.stringify(models);conv.step='model';this.conv.set(userId,conv);
      if(!models.length){conv.step='model_manual';await this.tg.send(chatId,`Connected (${note}) but no model list. Type the model name:`);return}
      const kb=models.slice(0,24).map((m,i)=>[{text:m.slice(0,60),callback_data:'model:'+i}]);
      await this.tg.send(chatId,`✅ Connected (${note}). Pick default model${models.length>24?' (first 24 shown; or type exact name)':''}:`,kb);
      conv.step='model_manual'; // typing a name also works
    }catch(e){this.conv.delete(userId);
      await this.tg.send(chatId,'❌ Provider validation FAILED — not saved, not marked connected.\n'+redact((e as Error).message)+'\nTry /addprovider again.')}}
  private async finishAddProvider(chatId:number,userId:string,conv:Conv){
    const p=preset(conv.data.type)!;const models=safeJsonParse<string[]>(conv.data.models||'[]',[]);
    // Final real check: chat probe with the chosen model. Not saved if it fails.
    try{const{chat}=await import('./providers');
      await chat({...this.cfg(conv),model:conv.data.model},[{role:'user',content:'ping'}],[])}
    catch(e){this.conv.delete(userId);
      await this.tg.send(chatId,'❌ Model probe FAILED — provider NOT saved.\n'+redact((e as Error).message)+'\nPick a chat-capable model via /addprovider.');return}
    const pid=this.store.addProvider(conv.data.type,p.label,conv.data.baseUrl||p.baseUrl,conv.data.apiKey||'',conv.data.model,models,'connected');
    this.store.setSetting('active_provider_id',pid);this.conv.delete(userId);
    this.store.audit(userId,'addprovider',p.label+'/'+conv.data.model);
    await this.tg.send(chatId,`✅ Provider saved & active: ${p.label} / ${conv.data.model}. API key stored encrypted. Send me a task!`);
  }
  private async addProject(chatId:number,p:string){
    const abs=path.resolve(p);
    if(!fs.existsSync(abs)){await this.tg.send(chatId,'❌ Path does not exist: '+abs);return}
    const info=detectFramework(abs);
    const roots=safeJsonParse<string[]>(this.store.getSetting('workspace_roots'),[]);
    if(!roots.includes(abs)){roots.push(abs);this.store.setSetting('workspace_roots',JSON.stringify(roots))}
    const git=await runArgv(['git','branch','--show-current'],{cwd:abs});
    const id=this.store.addProject(info.name,abs,{framework:info.framework,package_manager:info.packageManager,
      node_version:info.nodeVersion,branch:git.stdout.trim()});
    await this.tg.send(chatId,`✅ Project added: ${info.name}\n${abs}\nFramework: ${info.framework} • PM: ${info.packageManager} • branch: ${git.stdout.trim()||'-'} • id ${id}`);
  }
  async startTask(chatId:number,userId:string,role:string,prompt:string){
    this.store.addMessage(String(chatId),'user',prompt);
    const dup=this.store.listTasks(20).find(t=>t.chat_id===String(chatId)&&t.prompt===prompt&&['queued','running'].includes(t.status));
    if(dup){await this.tg.send(chatId,'⏳ Same task already '+dup.status+': '+dup.id);return dup.id}
    const projects=this.store.listProjects();
    const activeProj=this.store.getSetting('active_project_id');
    const projId=projects.some(p=>p.id===activeProj)?activeProj:(projects.length===1?projects[0].id:'');
    const taskId=this.store.createTask(String(chatId),userId,role,prompt,projId);
    const progressId=await this.tg.send(chatId,`⏳ Task ${taskId} (${role}) started…`);
    let lastEdit=0;const lines:string[]=[];
    let result:string;
    try{result=await runAgentTask(this.store,taskId,{
      onProgress:s=>{lines.push(s);const now=Date.now();
        if(now-lastEdit>2500){lastEdit=now;this.tg.edit(chatId,progressId,'⏳ '+taskId+'\n'+truncate(lines.slice(-6).join('\n'),3000))}},
      requestApproval:(tid,action,detail)=>this.requestApproval(tid,action,detail),
      sendPhoto:(p,caption)=>this.tg.sendPhoto(chatId,p,caption)});}
    catch(e){result='❌ Task failed: '+redact((e as Error).message);
      this.store.updateTask(taskId,{status:'failed',error:result.slice(0,500)})}
    await this.tg.edit(chatId,progressId,`✔️ ${taskId} finished`);
    try{await this.tg.send(chatId,result)}
    catch(e){log('error','result send failed: '+redact((e as Error).message));
      await this.tg.send(chatId,truncate(result,3500)).catch(()=>{})}
    return taskId;
  }
  private async onCommand(chatId:number,userId:string,text:string):Promise<unknown>{
    const[cmdRaw,...rest]=text.split(/\s+/);const cmd=cmdRaw.split('@')[0].toLowerCase();const arg=rest.join(' ');
    const send=(t:string,kb?:{text:string;callback_data:string}[][])=>this.tg.send(chatId,t,kb);
    const roleCmd:Record<string,string>={'/coding':'coding','/devops':'devops','/debug':'debugger','/security':'security','/research':'research','/monitor':'monitor'};
    if(roleCmd[cmd]){if(!arg)return send('Usage: '+cmd+' <task>');return void await this.startTask(chatId,userId,roleCmd[cmd],arg)}
    switch(cmd){
      case '/start':case '/help':this.conv.delete(userId);return send(HELP);
      case '/status':{const s=systemInfo();const picked=pickProvider(this.store,'main');
        return send(`🖥 ${s.hostname} (${s.platform}/${s.arch}) up ${Math.floor(s.uptimeSec/3600)}h\nCPU ${s.cpuPct}% load ${s.load.join('/')} • RAM ${s.mem.usedPct}% (${fmtBytes(s.mem.free)} free/${fmtBytes(s.mem.total)})\nDisk ${s.disk.usedPct}% (${fmtBytes(s.disk.free)} free) • Agent RSS ${s.agentRssMb} MiB • Node ${s.node}\nProvider: ${picked?picked.provider.name+' / '+picked.model:'⚠️ none — /addprovider'}\nTasks: ${this.store.listTasks(100).filter(t=>t.status==='running').length} running`)}
      case '/servers':{const s=systemInfo();return send(`This host only (multi-server registry is Phase 6+, not built yet):\n${s.hostname} ${s.platform} ${s.release} ${s.arch}, ${s.cpus} CPU (${s.cpuModel})`)}
      case '/providers':{const ps=this.store.listProviders();const active=this.store.getSetting('active_provider_id');
        if(!ps.length)return send('No providers. /addprovider');
        return send(ps.map(p=>`${p.id===active?'▶️':'▫️'} ${p.name} — ${p.default_model} [${p.status}]\n${p.base_url}\nid ${p.id}${p.last_error?'\n⚠️ '+p.last_error:''}`).join('\n\n'),
          ps.map(p=>[{text:'🔎 Test '+p.name,callback_data:'testprov:'+p.id}]))}
      case '/models':{const ps=this.store.listProviders();if(!ps.length)return send('No providers. /addprovider');
        const kb:{text:string;callback_data:string}[][]=[];
        for(const p of ps)safeJsonParse<string[]>(p.models,[]).slice(0,10).forEach((m,i)=>
          kb.push([{text:`${p.name}: ${m}`.slice(0,60),callback_data:`switch:${p.id}:${i}`}]));
        return send('Pick active provider/model:',kb.slice(0,30))}
      case '/addprovider':this.conv.delete(userId);return send('Choose provider:',PRESETS.map(p=>[{text:p.label,callback_data:'prov:'+p.type}]));
      case '/removeprovider':{const ps=this.store.listProviders();if(!ps.length)return send('No providers.');
        return send('Remove which?',ps.map(p=>[{text:'🗑 '+p.name,callback_data:'rmprov:'+p.id}]))}
      case '/switchmodel':return this.onCommand(chatId,userId,'/models');
      case '/memory':{
        if(arg.startsWith('add ')){const id=this.store.addMemory('fact',arg.slice(4));return send('Saved '+id)}
        if(arg.startsWith('del '))return send(this.store.deleteMemory(arg.slice(4).trim())?'Deleted.':'Not found.');
        const ms=this.store.listMemories(20);
        return send(ms.length?ms.map(m=>`${m.id} [${m.kind}] ${truncate(m.content,140)}`).join('\n'):'Memory empty. /memory add <text>')}
      case '/tasks':{const ts=this.store.listTasks(15);
        return send(ts.length?ts.map(t=>`${t.id} [${t.status}] ${t.role} steps=${t.steps} — ${truncate(t.prompt,80)}`).join('\n'):'No tasks yet.')}
      case '/cancel':{if(!arg)return send('Usage: /cancel <taskId>');
        const t=this.store.getTask(arg.trim());if(!t)return send('Task not found.');
        if(!['queued','running'].includes(t.status))return send('Task already '+t.status+'.');
        cancelTask(t.id);return send('🛑 Cancellation requested for '+t.id+' (takes effect at next step)')}
      case '/retry':{if(!arg)return send('Usage: /retry <taskId>');
        const t=this.store.getTask(arg.trim());if(!t)return send('Task not found.');
        return void await this.startTask(chatId,userId,t.role,t.prompt)}
      case '/rolemodel':{const[role,pid,...modelParts]=arg.split(/\s+/);const model=modelParts.join(' ');
        if(!role||!pid||!model)return send('Usage: /rolemodel <main|coding|devops|debugger|security|research|monitor> <providerId> <model>\nProvider ids: /providers');
        if(!this.store.getProvider(pid))return send('Provider id not found. /providers');
        const rm=safeJsonParse<Record<string,unknown>>(this.store.getSetting('role_models'),{});
        rm[role]={providerId:pid,model};this.store.setSetting('role_models',JSON.stringify(rm));
        return send('✅ Role '+role+' → '+model)}
      case '/projects':{
        if(arg.startsWith('add '))return this.addProject(chatId,arg.slice(4).trim());
        if(arg.startsWith('use ')){const pid=arg.slice(4).trim();
          const proj=this.store.listProjects().find(p=>p.id===pid||p.name===pid);
          if(!proj)return send('Project not found (use id or exact name from /projects).');
          this.store.setSetting('active_project_id',proj.id);return send('✅ Active project: '+proj.name+' ('+proj.path+')')}
        const ps=this.store.listProjects();
        const act=this.store.getSetting('active_project_id');
        return send(ps.length?ps.map(p=>`${p.id===act?'▶️':'📦'} ${p.name} (${p.framework}, ${p.package_manager}, ${p.branch||'-'}) id ${p.id}\n${p.path}`).join('\n\n')+'\n/projects use <id>':'No projects. /projects add /path/to/project')}
      case '/terminal':{if(!arg)return send('Usage: /terminal <command> [args…]  (argv, no shell pipes)');
        const argv=arg.split(/\s+/);const cls=classifyCommand(argv);
        if(cls.dangerous){const ok=await this.requestApproval('terminal',argv.join(' '),'Reason: '+cls.reason);
          if(!ok)return send('❌ Rejected.')}
        const r=await runArgv(argv,{cwd:this.store.p.workspace,timeoutMs:60000});
        this.store.audit(userId,'terminal',redact(arg));
        return send(`exit=${r.code}\n${truncate(r.stdout+(r.stderr?'\n[stderr]\n'+r.stderr:''))||'(no output)'}`)}
      case '/settings':{
        if(arg){const[k,...v]=arg.split(/\s+/);if(!v.length)return send('Usage: /settings <key> <value>');
          const numeric=['max_steps','task_timeout_sec','token_budget','context_token_limit','monitor_interval_sec','monitor_cpu_pct','monitor_mem_pct','monitor_disk_pct','provider_timeout_ms','provider_retries','rate_limit_per_min','max_concurrent_tasks','browser_idle_sec'];
          const allowed=[...numeric,'monitor_enabled','failover_providers','workspace_roots','plugin_auto_approve','browser_allow_private'];
          if(!allowed.includes(k))return send('⚠️ Setting not editable here: '+k+'\nEditable: '+allowed.join(', '));
          const val=v.join(' ');
          if(numeric.includes(k)&&!(Number(val)>0))return send('⚠️ '+k+' must be a positive number.');
          const caps:Record<string,number>={max_steps:200,task_timeout_sec:7200,token_budget:5000000,
            context_token_limit:500000,provider_timeout_ms:600000,provider_retries:5,rate_limit_per_min:600,
            max_concurrent_tasks:8,browser_idle_sec:86400,monitor_interval_sec:86400};
          if(caps[k]&&Number(val)>caps[k])return send('⚠️ '+k+' max is '+caps[k]+'.');
          if(['browser_allow_private','monitor_enabled'].includes(k)&&!['0','1'].includes(val))
            return send('⚠️ '+k+' must be 0 or 1.');
          if(['failover_providers','workspace_roots','plugin_auto_approve'].includes(k)){
            try{const arr=JSON.parse(val);if(!Array.isArray(arr)||arr.some(x=>typeof x!=='string'))throw new Error()}
            catch{return send('⚠️ '+k+' must be a JSON array of strings, e.g. ["/path"]')}}
          this.store.setSetting(k,val);return send('✅ '+k+' = '+val)}
        return send(this.store.allSettings().map(s=>`${s.key} = ${s.value}`).join('\n'))}
      case '/logs':return send(truncate(tailLog(this.store.p.log,40))||'(empty)');
      case '/plugins':{const ps=listPlugins(this.store);
        if(arg.startsWith('enable ')||arg.startsWith('disable ')){const[name]=arg.split(/\s+/).slice(1);
          const info=ps.find(p=>p.name===name);if(!info)return send('Plugin not found: '+name);
          this.store.setPlugin(name,arg.startsWith('enable'),info.version);
          return send(`Plugin ${name} ${arg.startsWith('enable')?'enabled':'disabled'} (applies to next task).`)}
        return send(ps.length?ps.map(p=>`${p.enabled?'✅':'▫️'} ${p.name} v${p.version} — ${p.description}${p.error?' ⚠️ '+p.error:''} tools: ${p.tools.join(',')||'-'}`).join('\n')
          :'No plugins installed. Drop a folder with plugin.json+index.js into '+this.store.p.plugins)}
      case '/backup':{const b=createBackup(this.store);
        await send('💾 Backup created: '+b.dir+'\nSending DB copy…');
        try{await this.tg.sendDocument(chatId,path.join(b.dir,'romi.db'),'Romi backup '+new Date().toISOString())}
        catch(e){await send('⚠️ Backup saved locally but sending failed: '+(e as Error).message)}return}
      case '/update':{try{const info=await checkUpdate();
          if(!info.newer)return send(`✅ Up to date (${VERSION}; latest ${info.latest}).`);
          if(arg!=='apply')return send(`⬆️ Update available: ${info.latest} (current ${VERSION}). Send /update apply to install (checksum-verified, rollback kept).`);
          const ok=await this.requestApproval('update','apply update '+info.latest,'Binary will be replaced; restart needed.');
          if(!ok)return send('❌ Update rejected.');
          return send(await applyUpdate(info));
        }catch(e){return send('❌ Update check failed: '+(e as Error).message)}}
      case '/browser':{
        if(['install','test','close','remove'].includes(arg))return this.onBrowserAction(chatId,arg);
        return this.browserStatus(chatId)}
      case '/rollback':{if(!arg)return send('Usage: /rollback <taskId>');
        const{rollbackCheckpoints}=await import('./tools');const r=rollbackCheckpoints(this.store,arg.trim());
        return send(r.length?'↩️ Restored:\n'+r.join('\n'):'No checkpoints for that task.')}
      default:return send('Unknown command. /help');
    }
  }
}
