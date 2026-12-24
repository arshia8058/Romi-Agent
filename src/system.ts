import * as os from 'os'; import * as fs from 'fs'; import * as path from 'path'; import {execFile} from 'child_process';
export interface ExecResult{code:number;stdout:string;stderr:string;timedOut:boolean}
// Never uses a shell: argv array only. This is the command-injection boundary.
export function runArgv(argv:string[],opts:{cwd?:string;timeoutMs?:number;maxBytes?:number}={}):Promise<ExecResult>{
  return new Promise(resolve=>{
    if(!argv.length||/[\0]/.test(argv.join(' ')))return resolve({code:2,stdout:'',stderr:'invalid argv',timedOut:false});
    execFile(argv[0],argv.slice(1),{cwd:opts.cwd,timeout:opts.timeoutMs??30000,maxBuffer:opts.maxBytes??8*1024*1024,env:{...process.env,LC_ALL:'C'}},
      (err,stdout,stderr)=>{const e=err as (Error&{code?:number|string;killed?:boolean})|null;
        resolve({code:typeof e?.code==='number'?e.code:(e?1:0),stdout:String(stdout),stderr:String(stderr||(e&&!stdout?e.message:'')),timedOut:!!e?.killed})});
  });
}
export async function which(cmd:string):Promise<string>{const r=await runArgv(['which',cmd],{timeoutMs:3000});return r.code===0?r.stdout.trim():''}
export function diskInfo(p='/'){try{const s=fs.statfsSync(p);const total=s.blocks*s.bsize,free=s.bavail*s.bsize;return{total,free,used:total-free,usedPct:total?Math.round((total-free)/total*100):0}}catch{return{total:0,free:0,used:0,usedPct:0}}}
export function memInfo(){const total=os.totalmem(),free=os.freemem();return{total,free,used:total-free,usedPct:Math.round((total-free)/total*100)}}
let lastCpu: {idle:number,total:number}|null=null;
export function cpuPct():number{ // delta since last call; first call returns load-based estimate
  let idle=0,total=0;for(const c of os.cpus()){for(const v of Object.values(c.times))total+=v;idle+=c.times.idle}
  if(!lastCpu){lastCpu={idle,total};return Math.min(100,Math.round(os.loadavg()[0]/os.cpus().length*100))}
  const dT=total-lastCpu.total,dI=idle-lastCpu.idle;lastCpu={idle,total};
  return dT>0?Math.round((1-dI/dT)*100):0;
}
export function systemInfo(){
  return{hostname:os.hostname(),platform:os.platform(),arch:os.arch(),release:os.release(),
   uptimeSec:Math.round(os.uptime()),load:os.loadavg().map(x=>Math.round(x*100)/100),cpus:os.cpus().length,
   cpuModel:os.cpus()[0]?.model??'',cpuPct:cpuPct(),mem:memInfo(),disk:diskInfo('/'),
   node:process.version,agentRssMb:Math.round(process.memoryUsage().rss/1048576)};
}
export const fmtBytes=(n:number)=>n>=1073741824?(n/1073741824).toFixed(1)+' GiB':n>=1048576?(n/1048576).toFixed(0)+' MiB':Math.round(n/1024)+' KiB';
// Dangerous classification: anything matching requires explicit admin approval.
const DANGEROUS:RegExp[]=[
 /\brm\b.*\s-[a-z]*[rf]/i,/\bmkfs\b/i,/\bdd\b.*\bof=\/dev\//i,/>\s*\/dev\/(sd|nvme|vd)/i,
 /\b(shutdown|reboot|poweroff|halt)\b/i,/\bsystemctl\b.*\b(stop|disable|mask|restart)\b/i,
 /\b(iptables|nft|ufw)\b/i,/\b(useradd|userdel|usermod|passwd|chmod|chown)\b/i,
 /\b(drop\s+(database|table)|truncate\s+table)\b/i,/\bkill(all)?\b.*\s-9/i,
 /\b(curl|wget)\b.*\|\s*(sh|bash)/i,/\bsshd?_config\b/i,/\/etc\/(passwd|shadow|sudoers)/,
 /\bsudo\b/i,/\b(env|printenv)\b/,
 /\b(apt|apt-get|dpkg|yum|dnf|pacman)\b.*\b(install|remove|purge|upgrade)\b/i,
 /master\.key|romi\.db|\.ssh\/|id_(rsa|ed25519|ecdsa)|\.env\b|credentials/i,
 /\brm\b/i,/\btruncate\b.*-s\s*0/i,
 /\b(mount|umount|nc|netcat|ncat|ssh|scp|sftp|shred)\b/i,/\bfind\b.*-delete\b/,
 /\bsystemctl\b.*\b(start|enable|reload|daemon-reload)\b/i,
 /\bgit\b.*\bpush\b.*--force/i,/\bdocker\b.*\b(rm|prune|kill|stop)\b/i,/\bpm2\b.*\b(delete|kill)\b/i,
];
export function classifyCommand(argv:string[]):{dangerous:boolean;reason:string}{
  const s=argv.join(' ');
  const bin=(argv[0]||'').split('/').pop()||'';
  // Shells/interpreters can run arbitrary code: always approval in preview.
  if(/^(sh|bash|zsh|dash|python\d*|node|perl|ruby|php)$/.test(bin))
    return{dangerous:true,reason:'shell/interpreter invocation ('+bin+')'};
  for(const re of DANGEROUS)if(re.test(s))return{dangerous:true,reason:'matches sensitive pattern '+re.source.slice(0,40)};
  // writing outside workspace via shell tools
  if(/^(tee|cp|mv|install)$/.test(argv[0]||'')&&argv.some(a=>a.startsWith('/etc/')||a.startsWith('/usr/')||a.startsWith('/boot')))return{dangerous:true,reason:'writes to system path'};
  return{dangerous:false,reason:''};
}
export function detectFramework(dir:string):{framework:string;packageManager:string;nodeVersion:string;name:string}{
  let pkg:Record<string,unknown>={};try{pkg=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'))}catch{}
  const deps={...(pkg.dependencies as object||{}),...(pkg.devDependencies as object||{})} as Record<string,string>;
  const table:[string,string][]=[['@nestjs/core','NestJS'],['next','Next.js'],['nuxt','Nuxt'],['@adonisjs/core','AdonisJS'],['fastify','Fastify'],['hono','Hono'],['koa','Koa'],['express','Express']];
  let framework='unknown';for(const[dep,name]of table)if(deps[dep]){framework=name;break}
  if(framework==='unknown'&&Object.keys(pkg).length)framework='Node.js (generic)';
  const pm=fs.existsSync(path.join(dir,'pnpm-lock.yaml'))?'pnpm':fs.existsSync(path.join(dir,'yarn.lock'))?'yarn':fs.existsSync(path.join(dir,'bun.lockb'))?'bun':'npm';
  const engines=(pkg.engines as Record<string,string>|undefined)?.node??'';
  return{framework,packageManager:pm,nodeVersion:engines,name:String(pkg.name||path.basename(dir))};
}
export async function nodeEnv(){
  const tools=['node','npm','pnpm','yarn','pm2','nginx','docker','certbot','git','systemctl'];
  const out:Record<string,string>={};
  for(const t of tools){const p=await which(t);if(!p){out[t]='not installed';continue}
    const r=await runArgv([t,'--version'],{timeoutMs:5000});out[t]=(r.stdout||r.stderr).split('\n')[0].trim()||'installed';}
  return out;
}
