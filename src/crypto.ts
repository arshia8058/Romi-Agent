import * as fs from 'fs'; import * as path from 'path'; import * as crypto from 'crypto'; import {ensureDir} from './util';
// AES-256-GCM secret encryption. Master key: 32 random bytes, file mode 0600 in ROMI_HOME.
// Threat model: protects DB/backup copies taken without the key file; not a same-user attacker.
export class SecretBox{
  private key:Buffer;
  constructor(home:string){
    ensureDir(home); const p=path.join(home,'master.key');
    if(fs.existsSync(p)){this.key=Buffer.from(fs.readFileSync(p,'utf8').trim(),'base64');
      if(this.key.length!==32)throw new Error('master.key is corrupt (wrong length)');}
    else{this.key=crypto.randomBytes(32);fs.writeFileSync(p,this.key.toString('base64')+'\n',{mode:0o600});}
    try{fs.chmodSync(p,0o600)}catch{}
  }
  encrypt(plain:string):string{
    const iv=crypto.randomBytes(12);const c=crypto.createCipheriv('aes-256-gcm',this.key,iv);
    const ct=Buffer.concat([c.update(plain,'utf8'),c.final()]);const tag=c.getAuthTag();
    return ['v1',iv.toString('base64'),tag.toString('base64'),ct.toString('base64')].join('.');
  }
  decrypt(enc:string):string{
    const [v,iv,tag,ct]=enc.split('.'); if(v!=='v1'||!iv||!tag||!ct)throw new Error('bad secret format');
    const d=crypto.createDecipheriv('aes-256-gcm',this.key,Buffer.from(iv,'base64'));
    d.setAuthTag(Buffer.from(tag,'base64'));
    return Buffer.concat([d.update(Buffer.from(ct,'base64')),d.final()]).toString('utf8'); // throws on tamper
  }
}
