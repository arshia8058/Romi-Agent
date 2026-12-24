import {Store} from './db'; import {Telegram} from './telegram'; import {botToken} from './db';
import {systemInfo} from './system'; import {log} from './log';
// Low-overhead threshold monitor; alerts admin on Telegram, 30-min cooldown per metric.
export function startMonitor(store:Store):NodeJS.Timeout|null{
  // Timer always runs (cheap); tick checks the setting so /settings monitor_enabled
  // takes effect without a restart.
  const intervalSec=Math.max(60,Number(store.getSetting('monitor_interval_sec'))||300);
  const lastAlert=new Map<string,number>();
  const tick=()=>monitorTick(store,lastAlert);
  const timer=setInterval(tick,intervalSec*1000);timer.unref();return timer;
}
export async function monitorTick(store:Store,lastAlert=new Map<string,number>()){if(store.getSetting('monitor_enabled')!=='1')return;try{const s=systemInfo();
    const checks:[string,number,number][]=[
      ['CPU',s.cpuPct,Number(store.getSetting('monitor_cpu_pct'))||90],
      ['RAM',s.mem.usedPct,Number(store.getSetting('monitor_mem_pct'))||90],
      ['Disk',s.disk.usedPct,Number(store.getSetting('monitor_disk_pct'))||90]];
    for(const[name,val,thr]of checks){if(val>=thr&&Date.now()-(lastAlert.get(name)??0)>1800000){
      lastAlert.set(name,Date.now());
      await new Telegram(botToken(store)).send(store.kvGet('admin_user_id'),
        `🚨 Monitor alert: ${name} at ${val}% (threshold ${thr}%) on ${s.hostname}`)}}
  }catch(e){log('warn','monitor: '+(e as Error).message)}}
