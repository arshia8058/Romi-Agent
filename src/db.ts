import * as fs from 'fs'; import {DatabaseSync} from 'node:sqlite';
import {DEFAULT_SETTINGS,paths} from './config'; import {ensureDir,id,nowIso} from './util'; import {SecretBox} from './crypto';
export interface ProviderRow{id:string;type:string;name:string;base_url:string;api_key_enc:string;default_model:string;models:string;status:string;last_error:string;created_at:string}
export interface TaskRow{id:string;chat_id:string;user_id:string;role:string;project_id:string;prompt:string;status:string;plan:string;progress:string;result:string;error:string;steps:number;tokens_used:number;created_at:string;updated_at:string}
export interface ProjectRow{id:string;name:string;path:string;repo_url:string;framework:string;node_version:string;package_manager:string;branch:string;created_at:string}
export interface MemoryRow{id:string;kind:string;project_id:string;content:string;tags:string;created_at:string}
const MIGRATIONS=[`
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS providers(id TEXT PRIMARY KEY,type TEXT,name TEXT,base_url TEXT,api_key_enc TEXT,default_model TEXT,models TEXT DEFAULT '[]',status TEXT DEFAULT 'untested',last_error TEXT DEFAULT '',created_at TEXT);
CREATE TABLE IF NOT EXISTS conversations(chat_id TEXT PRIMARY KEY,summary TEXT DEFAULT '',updated_at TEXT);
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT,chat_id TEXT,role TEXT,content TEXT,created_at TEXT);
CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY,kind TEXT,project_id TEXT DEFAULT '',content TEXT,tags TEXT DEFAULT '',created_at TEXT);
CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,chat_id TEXT,user_id TEXT,role TEXT,project_id TEXT DEFAULT '',prompt TEXT,status TEXT,plan TEXT DEFAULT '',progress TEXT DEFAULT '',result TEXT DEFAULT '',error TEXT DEFAULT '',steps INTEGER DEFAULT 0,tokens_used INTEGER DEFAULT 0,created_at TEXT,updated_at TEXT);
CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,name TEXT,path TEXT UNIQUE,repo_url TEXT DEFAULT '',framework TEXT DEFAULT '',node_version TEXT DEFAULT '',package_manager TEXT DEFAULT '',branch TEXT DEFAULT '',created_at TEXT);
CREATE TABLE IF NOT EXISTS audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT,action TEXT,detail TEXT,created_at TEXT);
CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY,task_id TEXT,user_id TEXT,action TEXT,detail TEXT,status TEXT DEFAULT 'pending',expires_at TEXT,created_at TEXT);
CREATE TABLE IF NOT EXISTS plugins(name TEXT PRIMARY KEY,enabled INTEGER DEFAULT 0,version TEXT DEFAULT '',updated_at TEXT);
CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY,value TEXT);
CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id,id);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
`];
export class Store{
  db:DatabaseSync; box:SecretBox; p:ReturnType<typeof paths>;
  constructor(home?:string){this.p=paths(home);ensureDir(this.p.home,0o700,true);ensureDir(this.p.workspace);ensureDir(this.p.inbox);ensureDir(this.p.backups);ensureDir(this.p.plugins);ensureDir(this.p.checkpoints);
    this.box=new SecretBox(this.p.home);
    this.db=new DatabaseSync(this.p.db);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
    const cur=Number((this.db.prepare("PRAGMA user_version").get() as {user_version:number}).user_version);
    for(let i=cur;i<MIGRATIONS.length;i++){this.db.exec(MIGRATIONS[i]);this.db.exec(`PRAGMA user_version=${i+1}`)}
    for(const[k,v]of Object.entries(DEFAULT_SETTINGS))this.db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').run(k,v);
    try{fs.chmodSync(this.p.db,0o600)}catch{}
  }
  close(){try{this.db.close()}catch{}}
  getSetting(k:string){const r=this.db.prepare('SELECT value FROM settings WHERE key=?').get(k) as {value:string}|undefined;return r?.value??DEFAULT_SETTINGS[k]??''}
  setSetting(k:string,v:string){this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k,v)}
  allSettings(){return this.db.prepare('SELECT key,value FROM settings ORDER BY key').all() as unknown as {key:string,value:string}[]}
  kvGet(k:string){const r=this.db.prepare('SELECT value FROM kv WHERE key=?').get(k) as {value:string}|undefined;return r?.value??''}
  kvSet(k:string,v:string){this.db.prepare('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k,v)}
  audit(actor:string,action:string,detail:string){this.db.prepare('INSERT INTO audit_log(actor,action,detail,created_at) VALUES(?,?,?,?)').run(actor,action,detail.slice(0,1000),nowIso())}
  // providers
  addProvider(type:string,name:string,baseUrl:string,apiKey:string,model:string,models:string[],status='untested'):string{
    const pid=id('prov');this.db.prepare('INSERT INTO providers(id,type,name,base_url,api_key_enc,default_model,models,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(pid,type,name,baseUrl,apiKey?this.box.encrypt(apiKey):'',model,JSON.stringify(models),status,nowIso());return pid}
  listProviders(){return this.db.prepare('SELECT * FROM providers ORDER BY created_at').all() as unknown as ProviderRow[]}
  getProvider(pid:string){return this.db.prepare('SELECT * FROM providers WHERE id=?').get(pid) as unknown as ProviderRow|undefined}
  providerKey(p:ProviderRow){return p.api_key_enc?this.box.decrypt(p.api_key_enc):''}
  updateProvider(pid:string,fields:Partial<ProviderRow>){const allowed=['type','name','base_url','default_model','models','status','last_error'];
    const keys=Object.keys(fields).filter(k=>allowed.includes(k));if(!keys.length)return;
    this.db.prepare(`UPDATE providers SET ${keys.map(k=>k+'=?').join(',')} WHERE id=?`).run(...keys.map(k=>(fields as Record<string,string>)[k]),pid)}
  deleteProvider(pid:string){this.db.prepare('DELETE FROM providers WHERE id=?').run(pid)}
  activeProvider():ProviderRow|undefined{const aid=this.getSetting('active_provider_id');return (aid?this.getProvider(aid):undefined)??this.listProviders()[0]}
  // memory
  addMemory(kind:string,content:string,projectId='',tags=''){const mid=id('mem');
    this.db.prepare('INSERT INTO memories(id,kind,project_id,content,tags,created_at) VALUES(?,?,?,?,?,?)').run(mid,kind,projectId,content,tags,nowIso());
    // size policy: keep newest 2000 memories
    this.db.exec("DELETE FROM memories WHERE id IN (SELECT id FROM memories ORDER BY created_at DESC LIMIT -1 OFFSET 2000)");return mid}
  listMemories(limit=50){return this.db.prepare('SELECT * FROM memories ORDER BY created_at DESC LIMIT ?').all(limit) as unknown as MemoryRow[]}
  searchMemories(q:string,limit=20){return this.db.prepare('SELECT * FROM memories WHERE content LIKE ? OR tags LIKE ? ORDER BY created_at DESC LIMIT ?').all('%'+q+'%','%'+q+'%',limit) as unknown as MemoryRow[]}
  deleteMemory(mid:string){const r=this.db.prepare('DELETE FROM memories WHERE id=?').run(mid);return Number(r.changes)>0}
  // conversations
  addMessage(chatId:string,role:string,content:string){this.db.prepare('INSERT INTO messages(chat_id,role,content,created_at) VALUES(?,?,?,?)').run(chatId,role,content,nowIso());
    this.db.prepare('INSERT INTO conversations(chat_id,updated_at) VALUES(?,?) ON CONFLICT(chat_id) DO UPDATE SET updated_at=excluded.updated_at').run(chatId,nowIso());
    this.db.prepare('DELETE FROM messages WHERE chat_id=? AND id NOT IN (SELECT id FROM messages WHERE chat_id=? ORDER BY id DESC LIMIT 500)').run(chatId,chatId)}
  recentMessages(chatId:string,limit=40){const rows=this.db.prepare('SELECT role,content FROM messages WHERE chat_id=? ORDER BY id DESC LIMIT ?').all(chatId,limit) as unknown as {role:string,content:string}[];return rows.reverse()}
  // tasks
  createTask(chatId:string,userId:string,role:string,prompt:string,projectId=''):string{const tid=id('task');
    this.db.prepare('INSERT INTO tasks(id,chat_id,user_id,role,project_id,prompt,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(tid,chatId,userId,role,projectId,prompt,'queued',nowIso(),nowIso());return tid}
  getTask(tid:string){return this.db.prepare('SELECT * FROM tasks WHERE id=?').get(tid) as unknown as TaskRow|undefined}
  listTasks(limit=20){return this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?').all(limit) as unknown as TaskRow[]}
  updateTask(tid:string,fields:Record<string,string|number>){const allowed=['status','plan','progress','result','error','steps','tokens_used','role','project_id'];
    const keys=Object.keys(fields).filter(k=>allowed.includes(k));if(!keys.length)return;
    this.db.prepare(`UPDATE tasks SET ${keys.map(k=>k+'=?').join(',')},updated_at=? WHERE id=?`).run(...keys.map(k=>fields[k]),nowIso(),tid)}
  // projects
  addProject(name:string,p:string,info:Partial<ProjectRow>):string{const pid=id('proj');
    this.db.prepare('INSERT INTO projects(id,name,path,repo_url,framework,node_version,package_manager,branch,created_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET name=excluded.name,framework=excluded.framework,package_manager=excluded.package_manager,branch=excluded.branch')
      .run(pid,name,p,info.repo_url??'',info.framework??'',info.node_version??'',info.package_manager??'',info.branch??'',nowIso());
    const row=this.db.prepare('SELECT id FROM projects WHERE path=?').get(p) as {id:string};return row.id}
  listProjects(){return this.db.prepare('SELECT * FROM projects ORDER BY created_at').all() as unknown as ProjectRow[]}
  // approvals
  createApproval(taskId:string,userId:string,action:string,detail:string,ttlSec=600):string{const aid=id('appr');
    this.db.prepare('INSERT INTO approvals(id,task_id,user_id,action,detail,expires_at,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(aid,taskId,userId,action,detail,new Date(Date.now()+ttlSec*1000).toISOString(),nowIso());return aid}
  getApproval(aid:string){return this.db.prepare('SELECT * FROM approvals WHERE id=?').get(aid) as unknown as {id:string,task_id:string,user_id:string,action:string,detail:string,status:string,expires_at:string}|undefined}
  setApproval(aid:string,status:string){this.db.prepare('UPDATE approvals SET status=? WHERE id=?').run(status,aid)}
  // plugins
  pluginEnabled(name:string){const r=this.db.prepare('SELECT enabled FROM plugins WHERE name=?').get(name) as {enabled:number}|undefined;return r?r.enabled===1:false}
  setPlugin(name:string,enabled:boolean,version=''){this.db.prepare('INSERT INTO plugins(name,enabled,version,updated_at) VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET enabled=excluded.enabled,version=excluded.version,updated_at=excluded.updated_at').run(name,enabled?1:0,version,nowIso())}
}
export function isConfigured(store:Store){return !!(store.kvGet('bot_token_enc')&&store.kvGet('admin_user_id'))}
export function botToken(store:Store){const e=store.kvGet('bot_token_enc');return e?store.box.decrypt(e):''}
