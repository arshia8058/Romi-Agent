import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path'; import * as readline from 'readline';
import {Store,isConfigured} from './db'; import {Telegram,validateBotToken} from './telegram';
import {diskInfo,fmtBytes,memInfo,runArgv,which} from './system'; import {VERSION} from './config'; import {ensureDir,redact} from './util'; import {getBrowser} from './browser';
// Piped stdin: buffer lines once (a fresh readline per question loses buffered input).
let pipedLines:string[]|null=null;let pipedIdx=0;
async function nextPipedLine():Promise<string>{
  if(pipedLines===null){pipedLines=[];process.stdin.setEncoding('utf8');
    for await(const chunk of process.stdin)pipedLines.push(...String(chunk).split(/\r?\n/));
    if(pipedLines.length&&pipedLines[pipedLines.length-1]==='')pipedLines.pop()}
  return (pipedLines[pipedIdx++]??'').trim();
}
export function promptLine(question:string,masked=false):Promise<string>{
  if(!process.stdin.isTTY){process.stdout.write(question);return nextPipedLine()}
  return new Promise(resolve=>{
    if(masked&&process.stdin.isTTY){
      process.stdout.write(question);let buf='';
      process.stdin.setRawMode(true);process.stdin.resume();process.stdin.setEncoding('utf8');
      const onData=(ch:string)=>{for(const c of ch){
        if(c==='\r'||c==='\n'){process.stdin.setRawMode(false);process.stdin.pause();
          process.stdin.removeListener('data',onData);process.stdout.write('\n');resolve(buf.trim());return}
        if(c==='\u0003'){process.stdout.write('\n');process.exit(130)}
        if(c==='\u007f')buf=buf.slice(0,-1);else buf+=c}};
      process.stdin.on('data',onData);return;
    }
    const rl=readline.createInterface({input:process.stdin,output:process.stdout});
    rl.question(question,ans=>{rl.close();resolve(ans.trim())});
  });
}
export function systemCheck():string[]{
  const lines=[`OS: ${os.platform()} ${os.release()} (${os.arch()})`,
   `CPU: ${os.cpus().length} core(s) • RAM: ${fmtBytes(memInfo().total)} total, ${fmtBytes(memInfo().free)} free`,
   `Disk /: ${fmtBytes(diskInfo('/').free)} free of ${fmtBytes(diskInfo('/').total)}`];
  if(memInfo().total<512*1048576)lines.push('⚠️ Less than 512 MiB RAM — Romi-Agent may be tight but should run.');
  if(diskInfo('/').free<200*1048576)lines.push('⚠️ Less than 200 MiB free disk.');
  return lines;
}
export function systemdUnit(home:string,exe:string):string{
  // No ProtectSystem/NoNewPrivileges: they silently break editing projects
  // outside the data dir and managing services — the agent's core job.
  return `[Unit]\nDescription=Romi-Agent\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nExecStart=${exe} run\nEnvironment=ROMI_HOME=${home}\nRestart=on-failure\nRestartSec=5\nPrivateTmp=true\n\n[Install]\nWantedBy=multi-user.target\n`;
}
export async function writeSystemdUnit(home:string):Promise<string>{
  if(process.env.ROMI_NO_SYSTEMD==='1')return 'skipped (ROMI_NO_SYSTEMD=1)';
  if(!await which('systemctl'))return 'systemd not found — run manually: romi-agent run';
  if(typeof process.getuid==='function'&&process.getuid()!==0)
    return 'not root — systemd unit not installed. Run manually (romi-agent run) or re-run installer with sudo.';
  const exe=process.execPath.includes('node')&&process.argv[1]?`${process.execPath} ${path.resolve(process.argv[1])}`:process.execPath;
  const unit=systemdUnit(home,exe);
  fs.writeFileSync('/etc/systemd/system/romi-agent.service',unit);
  await runArgv(['systemctl','daemon-reload']);
  const r=await runArgv(['systemctl','enable','--now','romi-agent']);
  return r.code===0?'installed + enabled + started (romi-agent.service)':'unit written but enable failed: '+r.stderr.slice(0,200);
}
export async function runInstaller(store:Store,opts:{token?:string;userId?:string}={}):Promise<{systemd:string;botName:string}>{
  console.log(`\n🤖 Romi-Agent ${VERSION} installer\n`+systemCheck().join('\n')+`\nData dir: ${store.p.home}\n`);
  if(isConfigured(store))console.log('ℹ️ Already configured — re-running will replace bot token/admin (data kept).\n');
  let token=opts.token??'';let botName='';
  for(let attempt=1;attempt<=3;attempt++){
    if(!token)token=await promptLine('Please enter your Telegram Bot Token: ',true);
    try{const me=await validateBotToken(token);botName='@'+(me.username??me.id);break}
    catch(e){console.log('❌ Token validation failed: '+redact((e as Error).message));
      token='';if(attempt===3)throw new Error('Bot token validation failed 3 times. Check token + internet, then re-run.');}}
  let userId=opts.userId??'';
  for(let attempt=1;attempt<=3;attempt++){
    if(!userId)userId=await promptLine('Please enter your authorized Telegram User ID: ');
    if(/^\d{5,}$/.test(userId))break;
    console.log('❌ User ID must be numeric (get it from @userinfobot).');userId='';
    if(attempt===3)throw new Error('Invalid user ID.');}
  ensureDir(store.p.home);ensureDir(store.p.workspace);ensureDir(store.p.inbox);
  store.kvSet('bot_token_enc',store.box.encrypt(token.trim()));
  store.kvSet('admin_user_id',userId);
  store.audit('installer','install','bot '+botName);
  const systemd=await writeSystemdUnit(store.p.home);
  // health check + test message
  let testMsg='not sent';
  try{const tg=new Telegram(token.trim());
    await tg.send(userId,`✅ Romi-Agent ${VERSION} installed and connected.\nSend /start, then /addprovider to add your AI provider.`);
    testMsg='sent to admin on Telegram';}
  catch(e){testMsg='FAILED ('+redact((e as Error).message)+') — check that you have started a chat with '+botName+' first'}
  console.log(`\n✅ Installation complete\nBot: ${botName}\nAdmin ID: ${userId}\nDatabase: ${store.p.db}\nSystemd: ${systemd}\nTest message: ${testMsg}\nNext: open Telegram → ${botName} → /start → /addprovider\n`);
  return{systemd,botName};
}
export async function doctor(store:Store):Promise<{ok:boolean;lines:string[]}>{
  const lines:string[]=[];let ok=true;
  const check=(name:string,pass:boolean,detail='')=>{lines.push(`${pass?'✅':'❌'} ${name}${detail?' — '+detail:''}`);if(!pass)ok=false};
  check('data dir exists',fs.existsSync(store.p.home),store.p.home);
  check('database opens',true,store.p.db);
  check('master key permissions',(()=>{try{return (fs.statSync(path.join(store.p.home,'master.key')).mode&0o777)===0o600}catch{return false}})());
  check('configured (bot token + admin)',isConfigured(store));
  if(isConfigured(store)){try{const{botToken}=await import('./db');
      const me=await validateBotToken(botToken(store));check('telegram getMe',true,'@'+(me.username??me.id))}
    catch(e){check('telegram getMe',false,redact((e as Error).message))}}
  const ps=store.listProviders();
  lines.push(ps.length?'✅ AI provider configured — '+ps.map(p=>p.name+'/'+p.default_model).join(', ')
    :'⚠️ No AI provider yet — add one with /addprovider in Telegram (not a failure)');
  const bst=await getBrowser(store).status();
  lines.push(bst.installed?'✅ Browser: Lightpanda '+(bst.version??'?')+' installed — '+bst.path
    :'⚠️ Browser: Lightpanda not installed (optional, not a failure) — /browser in Telegram or: romi-agent browser install');
  lines.push(...systemCheck());
  return{ok,lines};
}
export async function repair(store:Store):Promise<string[]>{
  const lines:string[]=[];
  for(const d of[store.p.home,store.p.workspace,store.p.inbox,store.p.backups,store.p.plugins,store.p.checkpoints,store.p.browser]){
    ensureDir(d);lines.push('ensured dir '+d)}
  try{fs.chmodSync(path.join(store.p.home,'master.key'),0o600);lines.push('master.key chmod 600')}catch{}
  try{fs.chmodSync(store.p.db,0o600);lines.push('db chmod 600')}catch{}
  store.db.exec('PRAGMA integrity_check');lines.push('db integrity_check ran');
  lines.push('systemd: '+await writeSystemdUnit(store.p.home));
  return lines;
}
