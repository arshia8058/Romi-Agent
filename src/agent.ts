import {Store,ProviderRow} from './db'; import {chat,Msg,ProviderConfig} from './providers';
import {ROLES,Tool,ToolContext,toolsForRole,isSensitive,validateArgs} from './tools';
import {loadPluginTools} from './plugins'; import {estimateTokens,redact,safeJsonParse,truncate} from './util'; import {log} from './log';
export interface AgentHooks{onProgress:(s:string)=>void;
  requestApproval:(taskId:string,action:string,detail:string)=>Promise<boolean>;
  sendPhoto?:(path:string,caption?:string)=>Promise<void>}
const projectLocks=new Map<string,string>(); // projectPath -> taskId (no parallel conflicting ops)
const cancelled=new Set<string>();
export function cancelTask(taskId:string){cancelled.add(taskId)}
export function providerConfig(store:Store,p:ProviderRow,modelOverride=''):ProviderConfig{
  return{type:p.type,baseUrl:p.base_url,apiKey:store.providerKey(p),model:modelOverride||p.default_model,
   timeoutMs:Number(store.getSetting('provider_timeout_ms'))||60000,retries:Number(store.getSetting('provider_retries'))||0};
}
export function pickProvider(store:Store,role:string):{provider:ProviderRow;model:string}|null{
  const roleModels=safeJsonParse<Record<string,{providerId:string;model:string}>>(store.getSetting('role_models'),{});
  const rm=roleModels[role]||roleModels['main'];
  if(rm){const p=store.getProvider(rm.providerId);if(p)return{provider:p,model:rm.model||p.default_model}}
  const active=store.activeProvider();return active?{provider:active,model:active.default_model}:null;
}
function trimContext(msgs:Msg[],limitTokens:number):Msg[]{
  let total=msgs.reduce((s,m)=>s+estimateTokens(m.content),0);
  const out=[...msgs];
  while(total>limitTokens&&out.length>4){const idx=out.findIndex(m=>m.role!=='system');if(idx<0)break;
    total-=estimateTokens(out[idx].content);out.splice(idx,1)}
  // Drop orphan tool results whose assistant tool_call was trimmed away (providers reject them).
  const callIds=new Set(out.flatMap(m=>(m.toolCalls??[]).map(t=>t.id)));
  return out.filter(m=>m.role!=='tool'||callIds.has(m.toolCallId??''));
}
// Concurrency gate: at most max_concurrent_tasks agent loops at once; extras wait as 'queued'.
let runningCount=0;const waiters:(()=>void)[]=[];
async function acquireSlot(store:Store,taskId:string):Promise<boolean>{
  const max=Math.max(1,Number(store.getSetting('max_concurrent_tasks'))||2);
  while(runningCount>=max){store.updateTask(taskId,{status:'queued',progress:'waiting for a free slot'});
    // Wake periodically so /cancel of a queued task takes effect promptly,
    // not only when a running task finishes.
    await Promise.race([new Promise<void>(r=>waiters.push(r)),
      new Promise<void>(r=>{const t=setTimeout(r,500);t.unref()})]);
    if(cancelled.has(taskId))return false}
  runningCount++;return true;
}
function releaseSlot(){runningCount=Math.max(0,runningCount-1);const w=waiters.shift();if(w)w()}
export async function runAgentTask(store:Store,taskId:string,hooks:AgentHooks):Promise<string>{
  const task=store.getTask(taskId);if(!task)throw new Error('task not found');
  const picked=pickProvider(store,task.role);
  if(!picked){store.updateTask(taskId,{status:'failed',error:'No AI provider configured. Use /addprovider first.'});
    return '⚠️ No AI provider configured yet. Use /addprovider to add one, then try again.'}
  const project=task.project_id?store.listProjects().find(p=>p.id===task.project_id):undefined;
  if(project){const holder=projectLocks.get(project.path);
    if(holder&&holder!==taskId){store.updateTask(taskId,{status:'failed',error:'Project locked by task '+holder});
      return '⚠️ Another task is already working on this project ('+holder+'). Wait or /cancel it.'}
    projectLocks.set(project.path,taskId)}
  const maxSteps=Number(store.getSetting('max_steps'))||25;
  let deadline=0; // set after a slot is acquired: queue wait must not eat the task budget
  const tokenBudget=Number(store.getSetting('token_budget'))||120000;
  const ctxLimit=Number(store.getSetting('context_token_limit'))||24000;
  const tools=toolsForRole(task.role,loadPluginTools(store));
  const toolMap=new Map(tools.map(t=>[t.name,t]));
  const role=ROLES[task.role]??ROLES.main;
  const memories=store.listMemories(10).map(m=>`- [${m.kind}] ${m.content}`).join('\n');
  const history=store.recentMessages(task.chat_id,20).filter(m=>m.role==='user'||m.role==='assistant')
    .map(m=>({role:m.role as 'user'|'assistant',content:m.content}));
  const hist=history.length&&history[history.length-1].content===task.prompt?history.slice(0,-1):history;
  let msgs:Msg[]=[{role:'system',content:role.prompt+
    `\nServer time ${new Date().toISOString()}. Workspace: ${store.p.workspace}.`+
    (project?`\nActive project: ${project.name} at ${project.path} (${project.framework}).`:'')+
    (memories?`\nLong-term memory:\n${memories}`:'')+
    '\nRules: use tools for facts, verify after changes, ask approval happens automatically for sensitive ops, be concise, never reveal secrets.'},
    ...hist,{role:'user',content:task.prompt}];
  if(!await acquireSlot(store,taskId)){cancelled.delete(taskId);
    store.updateTask(taskId,{status:'cancelled'});if(project&&projectLocks.get(project.path)===taskId)projectLocks.delete(project.path);
    return '🛑 Task cancelled while queued.'}
  deadline=Date.now()+(Number(store.getSetting('task_timeout_sec'))||600)*1000;
  store.updateTask(taskId,{status:'running',progress:'started'});
  let tokens=0;let finalText='';
  const ctx:ToolContext={store,taskId,userId:task.user_id,projectPath:project?.path,
    onProgress:s=>{store.updateTask(taskId,{progress:s.slice(0,500)});hooks.onProgress(s)},
    requestApproval:(action,detail)=>hooks.requestApproval(taskId,action,detail),
    sendPhoto:hooks.sendPhoto};
  try{
    for(let step=1;step<=maxSteps;step++){
      if(cancelled.has(taskId)){cancelled.delete(taskId);
        store.updateTask(taskId,{status:'cancelled',steps:step});return '🛑 Task cancelled.'}
      if(Date.now()>deadline){store.updateTask(taskId,{status:'failed',error:'timeout',steps:step});
        return `⏱️ Task timed out after ${store.getSetting('task_timeout_sec')}s at step ${step}. Partial progress is saved in /tasks.`}
      if(tokens>tokenBudget){store.updateTask(taskId,{status:'failed',error:'token budget',steps:step});
        return `⏱️ Token budget (${tokenBudget}) exceeded at step ${step}. Increase in /settings if intended.`}
      msgs=trimContext(msgs,ctxLimit);
      // basic failover: try picked provider, then configured failover list
      let result;let lastErr:Error|null=null;
      const chain=[picked,...(safeJsonParse<string[]>(store.getSetting('failover_providers'),[])
        .map(pid=>store.getProvider(pid)).filter(Boolean) as ProviderRow[])
        .filter(p=>p.id!==picked.provider.id).map(p=>({provider:p,model:p.default_model}))];
      for(const cand of chain){try{result=await chat(providerConfig(store,cand.provider,cand.model),msgs,
          tools.map(t=>({name:t.name,description:t.description,parameters:t.parameters})));lastErr=null;break}
        catch(e){lastErr=e as Error;log('warn',`provider ${cand.provider.name} failed: ${redact(lastErr.message)}`)}}
      if(!result)throw lastErr??new Error('all providers failed');
      tokens+=result.usage.input+result.usage.output||estimateTokens(result.content);
      store.updateTask(taskId,{steps:step,tokens_used:tokens});
      if(!result.toolCalls.length){finalText=result.content||'(empty model reply)';break}
      msgs.push({role:'assistant',content:result.content,toolCalls:result.toolCalls});
      for(const call of result.toolCalls){
        const tool=toolMap.get(call.name);
        let out:string;
        if(!tool)out='Error: unknown tool '+call.name;
        else{const verr=validateArgs(tool,call.args);
          if(verr)out='Error: '+verr;
          else{const sens=isSensitive(tool,call.args);
            let approved=true;
            if(sens.sensitive){hooks.onProgress(`🔐 Approval needed: ${call.name} — ${sens.reason}`);
              approved=await hooks.requestApproval(taskId,call.name,truncate(JSON.stringify(call.args),600)+'\nReason: '+sens.reason)}
            if(!approved)out='DENIED by admin. Do not retry this exact action; choose a safer alternative or explain.';
            else{hooks.onProgress(`🔧 ${call.name} …`);
              try{out=await tool.run(call.args,ctx)}catch(e){out='Error: '+(e as Error).message}
              const auditArgs={...call.args};
              if(call.name==='browser_type')auditArgs.text='[masked]'; // may be a password
              if(call.name==='file_write'||call.name==='file_edit')auditArgs.content='[masked]';
              store.audit(task.user_id,'tool:'+call.name,redact(JSON.stringify(auditArgs)).slice(0,500))}}}
        msgs.push({role:'tool',content:truncate(redact(out),8000),toolCallId:call.id,name:call.name});
      }
      if(step===maxSteps)finalText='⚠️ Reached max steps ('+maxSteps+') without a final answer. Progress saved; increase max_steps in /settings or split the task.';
    }
    store.updateTask(taskId,{status:'done',result:finalText.slice(0,8000)});
    store.addMessage(task.chat_id,'assistant',finalText.slice(0,8000));
    return finalText;
  }catch(e){const msg=redact((e as Error).message);
    store.updateTask(taskId,{status:'failed',error:msg});
    store.addMemory('error_solution',`Task failed: ${task.prompt.slice(0,200)} -> ${msg.slice(0,300)}`);
    return '❌ Task failed: '+msg;
  }finally{releaseSlot();if(project&&projectLocks.get(project.path)===taskId)projectLocks.delete(project.path)}
}
// On startup: tasks left 'running' by a crash/restart are marked interrupted honestly (not fake-resumed).
export function recoverTasks(store:Store):number{
  const r=store.db.prepare("UPDATE tasks SET status='interrupted',error='agent restarted during execution' WHERE status IN ('running','queued')").run();
  return Number(r.changes);
}
export type {Tool};
