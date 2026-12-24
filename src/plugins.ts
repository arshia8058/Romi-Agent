import * as fs from 'fs'; import * as path from 'path';
import {Store} from './db'; import {Tool} from './tools'; import {VERSION} from './config'; import {log} from './log';
// Plugin = $ROMI_HOME/plugins/<name>/plugin.json + index.js (CommonJS exporting {tools:[{name,description,parameters,run}]}).
// HONEST LIMIT: plugins run in-process (not a hard sandbox). Mitigations: manifest validation,
// approval gate on every plugin tool (unless admin grants plugin_auto_approve), disabled by default.
export function cmpVer(a:string,b:string):number{const pa=a.replace(/-.*$/,'').split('.').map(Number),pb=b.replace(/-.*$/,'').split('.').map(Number);
  for(let i=0;i<3;i++){const d=(pa[i]||0)-(pb[i]||0);if(d)return d}return 0}
export interface PluginInfo{name:string;description:string;version:string;dir:string;enabled:boolean;tools:string[];error:string}
export function listPlugins(store:Store):PluginInfo[]{
  const out:PluginInfo[]=[];if(!fs.existsSync(store.p.plugins))return out;
  for(const e of fs.readdirSync(store.p.plugins,{withFileTypes:true})){if(!e.isDirectory())continue;
    const dir=path.join(store.p.plugins,e.name);const info:PluginInfo={name:e.name,description:'',version:'',dir,enabled:store.pluginEnabled(e.name),tools:[],error:''};
    try{const m=JSON.parse(fs.readFileSync(path.join(dir,'plugin.json'),'utf8')) as Record<string,unknown>;
      info.description=String(m.description??'');info.version=String(m.version??'');
      if(m.name!==e.name)info.error='manifest name != folder name';
      if(m.minRomiVersion&&cmpVer(String(m.minRomiVersion),VERSION)>0)info.error='requires Romi >= '+String(m.minRomiVersion);
      info.tools=((m.tools as {name:string}[]|undefined)??[]).map(t=>t.name);
    }catch(err){info.error='bad plugin.json: '+(err as Error).message}
    out.push(info)}
  return out;
}
export function loadPluginTools(store:Store):Tool[]{
  const tools:Tool[]=[];let autoList:string[]=[];
  try{const v=JSON.parse(store.getSetting('plugin_auto_approve')||'[]');if(Array.isArray(v))autoList=v.filter(x=>typeof x==='string')}catch{}
  const autoApprove=new Set(autoList);
  for(const info of listPlugins(store)){if(!info.enabled||info.error)continue;
    try{const entry=path.join(info.dir,'index.js');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod=require(entry) as {tools?:{name:string;description:string;parameters:Record<string,unknown>;run:(a:Record<string,unknown>)=>Promise<string>}[]};
      for(const t of mod.tools??[])tools.push({name:'plugin_'+info.name+'_'+t.name,
        description:`[plugin ${info.name}] ${t.description}`,parameters:t.parameters||{type:'object',properties:{}},
        sensitive:autoApprove.has(info.name)?false:true,
        run:async(args)=>String(await Promise.race([t.run(args),
          new Promise((_,rej)=>{const t=setTimeout(()=>rej(new Error('plugin tool timeout (30s)')),30000);t.unref()})]))});
    }catch(e){log('error',`plugin ${info.name} load failed: ${(e as Error).message}`)}}
  return tools;
}
