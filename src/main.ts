#!/usr/bin/env node
import * as fs from 'fs'; import * as path from 'path';
import {Store,isConfigured} from './db'; import {VERSION,romiHome} from './config';
import {runInstaller,doctor,repair} from './installer'; import {Gateway} from './gateway';
import {createBackup,restoreBackup,verifyBackup,checkUpdate,applyUpdate} from './backup';
import {initLog,log} from './log'; import {systemInfo,fmtBytes} from './system'; import {redact,truncate} from './util'; import {startMonitor} from './monitor';
import {getBrowser} from './browser';
const HELP=`Romi-Agent ${VERSION} — autonomous server/coding/DevOps agent (Telegram-first)
Usage: romi-agent [command]
  (no command)   install if not configured, else run gateway
  install        interactive installer (Bot Token + authorized User ID)
  run            run Telegram gateway + agent
  doctor         health checks
  status         system + agent status
  backup [--with-key]
  restore <backup-dir>
  update [--check|--apply]
  repair         fix dirs/permissions/systemd
  browser status|install|remove|test   optional Lightpanda web browser (~78 MB)
  version | help
Env: ROMI_HOME (data dir), ROMI_NO_SYSTEMD=1, ROMI_TELEGRAM_API_BASE (tests)`;
async function runGateway(store:Store){
  const gw=new Gateway(store);startMonitor(store);
  process.on('SIGTERM',()=>{gw.stop();process.exit(0)});
  process.on('SIGINT',()=>{gw.stop();process.exit(0)});
  await gw.run();
}
async function main(){
  const cmd=process.argv[2]??'';const arg=process.argv[3]??'';
  if(cmd==='version'||cmd==='--version'){console.log('romi-agent '+VERSION);return}
  if(cmd==='help'||cmd==='--help'||cmd==='-h'){console.log(HELP);return}
  const store=new Store(romiHome());initLog(store.p.log);
  try{
    switch(cmd){
      case '':if(!isConfigured(store)){const{systemd}=await runInstaller(store);
          if(systemd.includes('installed + enabled')){console.log('Service is running under systemd. Done.')}
          else await runGateway(store);
        }else await runGateway(store);break;
      case 'install':{const{systemd}=await runInstaller(store);
        if(systemd.includes('installed + enabled'))console.log('Service is running under systemd. Done.');
        else if(process.stdout.isTTY){console.log('No systemd service — starting gateway in foreground (Ctrl+C to stop).\nTip: re-run with sudo for an always-on systemd service, or keep this terminal/tmux session open.');
          await runGateway(store)}
        else console.log('Start the gateway with: romi-agent run');
        break}
      case 'run':if(!isConfigured(store)){console.error('Not configured. Run: romi-agent install');process.exitCode=1;break}
        await runGateway(store);break;
      case 'doctor':{const d=await doctor(store);console.log(d.lines.join('\n'));process.exitCode=d.ok?0:1;break}
      case 'status':{const s=systemInfo();console.log(JSON.stringify({version:VERSION,configured:isConfigured(store),
        home:store.p.home,providers:store.listProviders().map(p=>p.name+'/'+p.default_model),
        hostname:s.hostname,cpuPct:s.cpuPct,load:s.load,memUsedPct:s.mem.usedPct,
        memFree:fmtBytes(s.mem.free),diskUsedPct:s.disk.usedPct,agentRssMb:s.agentRssMb},null,1));break}
      case 'backup':{const b=createBackup(store,arg==='--with-key');
        console.log('Backup: '+b.dir+'\nVerify: '+JSON.stringify(verifyBackup(b.dir)));break}
      case 'restore':if(!arg){console.error('Usage: romi-agent restore <backup-dir>');process.exitCode=1;break}
        {const pre=restoreBackup(store,path.resolve(arg));
         console.log('Restored from '+arg+'\nPre-restore backup kept at '+pre+'\nRestart the service.');return}
      case 'update':{const info=await checkUpdate();
        console.log(`Current ${VERSION}, latest ${info.latest}${info.newer?' (update available)':' (up to date)'}`);
        if(info.newer&&arg==='--apply')console.log(await applyUpdate(info));
        else if(info.newer)console.log('Run: romi-agent update --apply');break}
      case 'repair':console.log((await repair(store)).join('\n'));break;
      case 'browser':{const b=getBrowser(store);
        if(arg==='install'){let last=-1;
          const version=await b.install(pct=>{if(pct>=last+5||pct===100){last=pct;
            process.stdout.write(`\rDownloading Lightpanda (~78 MB)… ${pct}%`)}});
          console.log(`\n✅ Lightpanda ${version} installed (checksum verified) at ${b.binPath()}`)}
        else if(arg==='remove'){await b.remove();console.log('🗑 Lightpanda removed (binary + cookies).')}
        else if(arg==='test'){try{const s=await b.open('https://example.com');
          console.log('✅ Browser test OK\nTitle: '+s.title+'\n'+truncate(s.text,500))}
          finally{await b.close()}}
        else{const st=await b.status();
          console.log(st.installed?`🌐 Lightpanda ${st.version??'?'} installed at ${st.path} (${st.sizeBytes?fmtBytes(st.sizeBytes):'?'})`
            :'🌐 Lightpanda not installed (optional). Install: romi-agent browser install  (~78 MB, checksum-verified)')}
        break}
      default:console.error('Unknown command: '+cmd+'\n'+HELP);process.exitCode=1;
    }
  }catch(e){console.error('❌ '+redact((e as Error).message));log('error',(e as Error).message);process.exitCode=1}
  finally{try{store.close()}catch{}}
}
if(require.main===module)main();
export {main};
