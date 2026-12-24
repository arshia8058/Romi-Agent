import * as fs from 'fs'; import * as path from 'path';
import {telegramApiBase} from './config'; import {fetchWithTimeout,redact,truncate} from './util'; import {log} from './log';
export interface TgUser{id:number;username?:string;first_name?:string}
export interface TgUpdate{update_id:number;message?:{message_id:number;from?:TgUser;chat:{id:number};text?:string;
  document?:{file_id:string;file_name?:string;file_size?:number};photo?:unknown;voice?:unknown;video?:unknown;sticker?:unknown;caption?:string};
  callback_query?:{id:string;from:TgUser;data?:string;message?:{message_id:number;chat:{id:number}}}}
export class Telegram{
  constructor(private token:string,private base=telegramApiBase()){}
  private async call<T>(method:string,body:Record<string,unknown>={},timeoutMs=30000):Promise<T>{
    const r=await fetchWithTimeout(`${this.base}/bot${this.token}/${method}`,
      {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)},timeoutMs);
    const j=await r.json().catch(()=>null) as {ok:boolean;result:T;description?:string}|null;
    if(!j||!j.ok)throw new Error(redact(`Telegram ${method} failed: HTTP ${r.status} ${j?.description??''}`));
    return j.result;
  }
  getMe(){return this.call<TgUser&{is_bot:boolean}>('getMe')}
  async send(chatId:number|string,text:string,keyboard?:{text:string;callback_data:string}[][]){
    const chunks:string[]=[];let rest=redact(text)||'(empty)';
    while(rest.length>4000){let cut=4000;const c=rest.charCodeAt(cut-1);
      if(c>=0xd800&&c<=0xdbff)cut--; // lone surrogates make Telegram reject the message
      chunks.push(rest.slice(0,cut));rest=rest.slice(cut)}chunks.push(rest);
    let lastId=0;
    for(let i=0;i<chunks.length;i++){const r=await this.call<{message_id:number}>('sendMessage',
      {chat_id:chatId,text:chunks[i],...(keyboard&&i===chunks.length-1?{reply_markup:{inline_keyboard:keyboard}}:{})});
      lastId=r.message_id}
    return lastId;
  }
  async edit(chatId:number|string,messageId:number,text:string){
    try{await this.call('editMessageText',{chat_id:chatId,message_id:messageId,text:truncate(redact(text),4000)})}
    catch(e){log('warn','edit failed: '+(e as Error).message)}}
  answerCallback(id:string,text=''){return this.call('answerCallbackQuery',{callback_query_id:id,text}).catch(()=>{})}
  deleteMessage(chatId:number|string,messageId:number){return this.call('deleteMessage',{chat_id:chatId,message_id:messageId}).catch(()=>{})}
  deleteWebhook(){return this.call('deleteWebhook',{drop_pending_updates:false}).catch(()=>{})}
  getUpdates(offset:number,timeoutSec=25){return this.call<TgUpdate[]>('getUpdates',
    {offset,timeout:timeoutSec,allowed_updates:['message','callback_query']},(timeoutSec+10)*1000)}
  async sendDocument(chatId:number|string,filePath:string,caption=''){
    const form=new FormData();
    form.append('chat_id',String(chatId));if(caption)form.append('caption',caption.slice(0,1000));
    form.append('document',new Blob([fs.readFileSync(filePath)]),path.basename(filePath));
    const r=await fetchWithTimeout(`${this.base}/bot${this.token}/sendDocument`,{method:'POST',body:form},60000);
    const j=await r.json().catch(()=>null) as {ok:boolean;description?:string}|null;
    if(!j?.ok)throw new Error('sendDocument failed: '+(j?.description??r.status));
  }
  async sendPhoto(chatId:number|string,filePath:string,caption=''){
    const form=new FormData();
    form.append('chat_id',String(chatId));if(caption)form.append('caption',caption.slice(0,1000));
    form.append('photo',new Blob([fs.readFileSync(filePath)],{type:'image/png'}),path.basename(filePath));
    const r=await fetchWithTimeout(`${this.base}/bot${this.token}/sendPhoto`,{method:'POST',body:form},60000);
    const j=await r.json().catch(()=>null) as {ok:boolean;description?:string}|null;
    if(!j?.ok)throw new Error('sendPhoto failed: '+(j?.description??r.status));
  }
  async downloadFile(fileId:string,destDir:string,fileName:string):Promise<string>{
    const f=await this.call<{file_path:string}>('getFile',{file_id:fileId});
    const r=await fetchWithTimeout(`${this.base}/file/bot${this.token}/${f.file_path}`,{},60000);
    if(!r.ok)throw new Error('file download HTTP '+r.status);
    const safe=path.basename(fileName||path.basename(f.file_path)).replace(/[^\w.\- ]/g,'_');
    const dest=path.join(destDir,Date.now()+'_'+safe);
    fs.writeFileSync(dest,Buffer.from(await r.arrayBuffer()));return dest;
  }
}
export async function validateBotToken(token:string,base=telegramApiBase()):Promise<TgUser>{
  if(!/^\d{6,}:[A-Za-z0-9_-]{30,}$/.test(token.trim()))throw new Error('Token format looks wrong (expected like 123456:ABC-...)');
  const tg=new Telegram(token.trim(),base);const me=await tg.getMe();
  if(!me.is_bot)throw new Error('Token is valid but not a bot account');
  return me;
}
