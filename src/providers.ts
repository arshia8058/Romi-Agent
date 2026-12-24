import {fetchWithTimeout,redact,sleep} from './util';
export type Role='system'|'user'|'assistant'|'tool';
export interface Msg{role:Role;content:string;toolCalls?:ToolCall[];toolCallId?:string;name?:string}
export interface ToolCall{id:string;name:string;args:Record<string,unknown>}
export interface ToolDef{name:string;description:string;parameters:Record<string,unknown>}
export interface ChatResult{content:string;toolCalls:ToolCall[];usage:{input:number;output:number};model:string}
export interface ProviderPreset{type:string;label:string;kind:'openai'|'anthropic'|'gemini';baseUrl:string;needsKey:boolean;needsEndpoint:boolean}
export const PRESETS:ProviderPreset[]=[
 {type:'openai',label:'OpenAI',kind:'openai',baseUrl:'https://api.openai.com/v1',needsKey:true,needsEndpoint:false},
 {type:'anthropic',label:'Anthropic',kind:'anthropic',baseUrl:'https://api.anthropic.com/v1',needsKey:true,needsEndpoint:false},
 {type:'gemini',label:'Google Gemini',kind:'gemini',baseUrl:'https://generativelanguage.googleapis.com/v1beta',needsKey:true,needsEndpoint:false},
 {type:'openrouter',label:'OpenRouter',kind:'openai',baseUrl:'https://openrouter.ai/api/v1',needsKey:true,needsEndpoint:false},
 {type:'groq',label:'Groq',kind:'openai',baseUrl:'https://api.groq.com/openai/v1',needsKey:true,needsEndpoint:false},
 {type:'together',label:'Together AI',kind:'openai',baseUrl:'https://api.together.xyz/v1',needsKey:true,needsEndpoint:false},
 {type:'deepseek',label:'DeepSeek',kind:'openai',baseUrl:'https://api.deepseek.com/v1',needsKey:true,needsEndpoint:false},
 {type:'mistral',label:'Mistral',kind:'openai',baseUrl:'https://api.mistral.ai/v1',needsKey:true,needsEndpoint:false},
 {type:'ollama',label:'Ollama (local)',kind:'openai',baseUrl:'http://127.0.0.1:11434/v1',needsKey:false,needsEndpoint:true},
 {type:'lmstudio',label:'LM Studio (local)',kind:'openai',baseUrl:'http://127.0.0.1:1234/v1',needsKey:false,needsEndpoint:true},
 {type:'custom',label:'Custom OpenAI-compatible',kind:'openai',baseUrl:'',needsKey:false,needsEndpoint:true},
];
export const preset=(t:string)=>PRESETS.find(p=>p.type===t);
export interface ProviderConfig{type:string;baseUrl:string;apiKey:string;model:string;timeoutMs:number;retries:number}
export class ProviderError extends Error{constructor(msg:string,public status=0){super(redact(msg))}}
async function req(url:string,init:RequestInit,cfg:ProviderConfig):Promise<unknown>{
  let lastErr:Error=new Error('no attempt');
  for(let attempt=0;attempt<=cfg.retries;attempt++){
    try{const r=await fetchWithTimeout(url,init,cfg.timeoutMs);const text=await r.text();
      let json:unknown=null;try{json=JSON.parse(text)}catch{}
      if(!r.ok){const m=(json as {error?:{message?:string}}|null)?.error?.message||text.slice(0,300);
        if((r.status===429||r.status>=500)&&attempt<cfg.retries){await sleep(500*(attempt+1));continue}
        throw new ProviderError(`Provider HTTP ${r.status}: ${m}`,r.status)}
      return json;
    }catch(e){lastErr=e as Error;if(e instanceof ProviderError)throw e;
      if(attempt<cfg.retries){await sleep(500*(attempt+1));continue}
      throw new ProviderError('Provider connection failed: '+lastErr.message)}
  }throw lastErr;
}
const trimSlash=(s:string)=>s.replace(/\/$/,'');
// Forgive common paste mistakes: missing scheme, or full /chat/completions|/models URL.
export function normalizeEndpoint(raw:string):string{
  let s=raw.trim().replace(/\/$/,'');
  if(!s)return s;
  if(!/^https?:\/\//i.test(s))s=(/^(localhost|127\.|10\.|192\.168\.|\[?::1)/i.test(s)?'http://':'https://')+s;
  return s.replace(/\/(chat\/completions|models)$/,'');
}
export async function listModels(cfg:ProviderConfig):Promise<string[]>{
  const kind=preset(cfg.type)?.kind??'openai';const base=trimSlash(cfg.baseUrl);
  if(kind==='anthropic'){const j=await req(base+'/models',{headers:{'x-api-key':cfg.apiKey,'anthropic-version':'2023-06-01'}},cfg) as {data?:{id:string}[]};
    return (j.data??[]).map(m=>m.id)}
  if(kind==='gemini'){const j=await req(base+'/models?key='+encodeURIComponent(cfg.apiKey),{},cfg) as {models?:{name:string}[]};
    return (j.models??[]).map(m=>m.name.replace(/^models\//,''))}
  const j=await req(base+'/models',{headers:cfg.apiKey?{Authorization:'Bearer '+cfg.apiKey}:{}},cfg) as {data?:{id:string}[]};
  return (j.data??[]).map(m=>m.id);
}
// Real validation: fetch models; if endpoint has no /models, do a 1-token chat probe.
export async function validateProvider(cfg:ProviderConfig):Promise<{models:string[];note:string}>{
  try{const models=await listModels(cfg);if(models.length)return{models,note:'models endpoint OK'};
    return{models,note:'connected, but provider returned no models'};}
  catch(e){if(cfg.model){await chat(cfg,[{role:'user',content:'ping'}],[]);return{models:[cfg.model],note:'chat probe OK (no /models)'}}throw e}
}
// ---- request/response translation (pure, unit-tested with fixtures) ----
export function toOpenAI(cfg:ProviderConfig,msgs:Msg[],tools:ToolDef[]){
  return{model:cfg.model,messages:msgs.map(m=>{
    if(m.role==='tool')return{role:'tool',tool_call_id:m.toolCallId,content:m.content};
    if(m.role==='assistant'&&m.toolCalls?.length)return{role:'assistant',content:m.content||null,
      tool_calls:m.toolCalls.map(t=>({id:t.id,type:'function',function:{name:t.name,arguments:JSON.stringify(t.args)}}))};
    return{role:m.role,content:m.content}}),
   ...(tools.length?{tools:tools.map(t=>({type:'function',function:{name:t.name,description:t.description,parameters:t.parameters}}))}:{})};
}
export function fromOpenAI(j:unknown):ChatResult{
  const o=j as {model?:string;choices?:{message?:{content?:string;tool_calls?:{id:string;function:{name:string;arguments:string}}[]}}[];usage?:{prompt_tokens?:number;completion_tokens?:number}};
  const m=o.choices?.[0]?.message??{};
  const rawContent=m.content as unknown;
  const content=typeof rawContent==='string'?rawContent
    :Array.isArray(rawContent)?rawContent.map(p=>(p as {text?:string})?.text??'').join(''):'';
  return{content,model:o.model??'',usage:{input:o.usage?.prompt_tokens??0,output:o.usage?.completion_tokens??0},
   toolCalls:(m.tool_calls??[]).map((t,i)=>{let args:Record<string,unknown>={};
     const raw=t.function.arguments as unknown;
     try{args=typeof raw==='string'?JSON.parse(raw):(raw as Record<string,unknown>)??{}}catch{}
     return{id:t.id||'call_'+i,name:t.function.name,args}})};
}
export function toAnthropic(cfg:ProviderConfig,msgs:Msg[],tools:ToolDef[]){
  const system=msgs.filter(m=>m.role==='system').map(m=>m.content).join('\n');
  const messages:unknown[]=[];
  for(const m of msgs){if(m.role==='system')continue;
    if(m.role==='tool'){const block={type:'tool_result',tool_use_id:m.toolCallId,content:m.content};
      const last=messages[messages.length-1] as {role:string;content:unknown[]}|undefined;
      // Anthropic requires ALL tool_result blocks for one assistant turn in ONE user message.
      if(last&&last.role==='user'&&Array.isArray(last.content)&&(last.content[0] as {type:string})?.type==='tool_result')last.content.push(block);
      else messages.push({role:'user',content:[block]});}
    else if(m.role==='assistant'&&m.toolCalls?.length)messages.push({role:'assistant',content:[
      ...(m.content?[{type:'text',text:m.content}]:[]),
      ...m.toolCalls.map(t=>({type:'tool_use',id:t.id,name:t.name,input:t.args}))]});
    else messages.push({role:m.role,content:m.content});}
  return{model:cfg.model,max_tokens:4096,...(system?{system}:{}),messages,
   ...(tools.length?{tools:tools.map(t=>({name:t.name,description:t.description,input_schema:t.parameters}))}:{})};
}
export function fromAnthropic(j:unknown):ChatResult{
  const o=j as {model?:string;content?:{type:string;text?:string;id?:string;name?:string;input?:Record<string,unknown>}[];usage?:{input_tokens?:number;output_tokens?:number}};
  let content='';const toolCalls:ToolCall[]=[];
  for(const b of o.content??[]){if(b.type==='text')content+=b.text??'';
    if(b.type==='tool_use')toolCalls.push({id:b.id??'',name:b.name??'',args:b.input??{}})}
  return{content,toolCalls,model:o.model??'',usage:{input:o.usage?.input_tokens??0,output:o.usage?.output_tokens??0}};
}
export function toGemini(cfg:ProviderConfig,msgs:Msg[],tools:ToolDef[]){
  const system=msgs.filter(m=>m.role==='system').map(m=>m.content).join('\n');
  const contents:unknown[]=[];
  for(const m of msgs){if(m.role==='system')continue;
    if(m.role==='tool'){const part={functionResponse:{name:m.name??'',response:{result:m.content}}};
      const last=contents[contents.length-1] as {role:string;parts:unknown[]}|undefined;
      if(last&&last.role==='user'&&last.parts.some(p=>(p as {functionResponse?:unknown}).functionResponse))last.parts.push(part);
      else contents.push({role:'user',parts:[part]});}
    else if(m.role==='assistant'&&m.toolCalls?.length)contents.push({role:'model',parts:[
      ...(m.content?[{text:m.content}]:[]),...m.toolCalls.map(t=>({functionCall:{name:t.name,args:t.args}}))]});
    else contents.push({role:m.role==='assistant'?'model':'user',parts:[{text:m.content}]});}
  return{contents,...(system?{systemInstruction:{parts:[{text:system}]}}:{}),
   ...(tools.length?{tools:[{functionDeclarations:tools.map(t=>({name:t.name,description:t.description,parameters:t.parameters}))}]}:{})};
}
export function fromGemini(j:unknown):ChatResult{
  const o=j as {candidates?:{content?:{parts?:{text?:string;functionCall?:{name:string;args?:Record<string,unknown>}}[]}}[];usageMetadata?:{promptTokenCount?:number;candidatesTokenCount?:number}};
  let content='';const toolCalls:ToolCall[]=[];let i=0;
  for(const p of o.candidates?.[0]?.content?.parts??[]){if(p.text)content+=p.text;
    if(p.functionCall)toolCalls.push({id:'gemini_'+(i++),name:p.functionCall.name,args:p.functionCall.args??{}})}
  return{content,toolCalls,model:'',usage:{input:o.usageMetadata?.promptTokenCount??0,output:o.usageMetadata?.candidatesTokenCount??0}};
}
export async function chat(cfg:ProviderConfig,msgs:Msg[],tools:ToolDef[]):Promise<ChatResult>{
  const kind=preset(cfg.type)?.kind??'openai';const base=trimSlash(cfg.baseUrl);
  const post=(url:string,headers:Record<string,string>,body:unknown)=>req(url,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)},cfg);
  if(kind==='anthropic'){const j=await post(base+'/messages',{'x-api-key':cfg.apiKey,'anthropic-version':'2023-06-01'},toAnthropic(cfg,msgs,tools));return fromAnthropic(j)}
  if(kind==='gemini'){const j=await post(`${base}/models/${encodeURIComponent(cfg.model)}:generateContent?key=${encodeURIComponent(cfg.apiKey)}`,{},toGemini(cfg,msgs,tools));return fromGemini(j)}
  const j=await post(base+'/chat/completions',cfg.apiKey?{Authorization:'Bearer '+cfg.apiKey}:{},toOpenAI(cfg,msgs,tools));return fromOpenAI(j);
}
