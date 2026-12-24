import * as fs from 'fs'; import {redact,nowIso} from './util';
let logFile='';
export function initLog(file:string){logFile=file}
export function log(level:string,msg:string){const line=`${nowIso()} [${level}] ${redact(msg)}\n`;
  if(logFile){try{if(fs.existsSync(logFile)&&fs.statSync(logFile).size>5*1048576)fs.renameSync(logFile,logFile+'.1');
    fs.appendFileSync(logFile,line,{mode:0o600})}catch{}}
  if(process.env.ROMI_LOG_STDERR)process.stderr.write(line);}
export function tailLog(file:string,n=50):string{try{const lines=fs.readFileSync(file,'utf8').split('\n');return redact(lines.slice(-n).join('\n'))}catch{return '(no log yet)'}}
