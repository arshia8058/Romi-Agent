import * as os from 'os'; import * as path from 'path';
export const VERSION='0.2.1-preview';
export function romiHome():string{
  if(process.env.ROMI_HOME)return path.resolve(process.env.ROMI_HOME);
  // root installs to /opt/romi-agent, normal users to ~/.romi-agent
  return (typeof process.getuid==='function'&&process.getuid()===0)?'/opt/romi-agent':path.join(os.homedir(),'.romi-agent');
}
export interface Paths{home:string;db:string;log:string;workspace:string;inbox:string;backups:string;plugins:string;checkpoints:string;config:string;browser:string}
export function paths(home=romiHome()):Paths{return{home,db:path.join(home,'romi.db'),log:path.join(home,'romi.log'),
 workspace:path.join(home,'workspace'),inbox:path.join(home,'workspace','inbox'),backups:path.join(home,'backups'),
 plugins:path.join(home,'plugins'),checkpoints:path.join(home,'checkpoints'),config:path.join(home,'config.json'),
 browser:path.join(home,'browser')}}
export const DEFAULT_SETTINGS:Record<string,string>={
 max_steps:'25',task_timeout_sec:'600',token_budget:'120000',context_token_limit:'24000',
 monitor_enabled:'0',monitor_interval_sec:'300',monitor_cpu_pct:'90',monitor_mem_pct:'90',monitor_disk_pct:'90',
 provider_timeout_ms:'60000',provider_retries:'2',rate_limit_per_min:'30',
 role_models:'{}',failover_providers:'[]',workspace_roots:'[]',plugin_auto_approve:'[]',
 max_concurrent_tasks:'2',active_provider_id:'',active_project_id:'',
 browser_allow_private:'0',browser_idle_sec:'300',
};
export function telegramApiBase(){return (process.env.ROMI_TELEGRAM_API_BASE||'https://api.telegram.org').replace(/\/$/,'')}
