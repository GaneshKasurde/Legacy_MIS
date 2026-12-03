import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { migrateAccess, handleAccessApi } from '../cloudflare/access-service.mjs';

let setup;
async function initialize(projectDir, workspace) {
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require(['node', ':sqlite'].join(''));
    const dir = workspace?.directory || path.join(projectDir, '.local');
    fs.mkdirSync(dir, {recursive:true});
    const sqlite = new DatabaseSync(path.join(dir, 'access.sqlite'));
    const db = {
        exec: async sql => sqlite.exec(sql),
        prepare(sql) {
            const statement=sqlite.prepare(sql);
            return {bind(...values){return {
                all:async()=>({results:statement.all(...values)}),
                first:async()=>statement.get(...values)||null,
                run:async()=>statement.run(...values),
            };}};
        },
    };
    const entries=workspace
        ? [{email:workspace.plan.ownerEmail, name:workspace.plan.name, role:'owner'}]
        : JSON.parse(fs.readFileSync(path.join(projectDir,'server','allowlist.json'),'utf8')).users||[];
    const primary=entries.find(u=>['admin','owner','superadmin'].includes(u.role))?.email;
    if(!primary)throw Error('Configure a primary local admin in the allowlist.');
    await migrateAccess(db,primary);
    const marker=sqlite.prepare("SELECT 1 FROM legacy_automotive__app_access_audit WHERE action='local_access_initialized'").get();
    if(!marker){
        const insert=sqlite.prepare("INSERT OR IGNORE INTO legacy_automotive__app_users(email,name,role,is_active) VALUES(?,?,?,1)");
        for(const user of entries)insert.run(user.email,user.name||'',user.email===primary?'admin':'viewer');
        sqlite.prepare("INSERT INTO legacy_automotive__app_access_audit(at,actor_email,action,target_email,source,detail) VALUES(?,?,'local_access_initialized','','local','Local access list; not synchronized to Cloudflare')").run(new Date().toISOString(),primary);
    }
    return {TALLY_DB:db,OWNER_EMAIL:primary,LOCAL_ACCESS:true};
}

export async function localAccessRequest(req,projectDir,workspace) {
    if(!setup)setup=initialize(projectDir,workspace).catch(error=>{setup=null;throw error;});
    const env=await setup;
    const base='http://'+req.get('host');
    const headers={'content-type':'application/json'};
    if(req.get('origin'))headers.origin=req.get('origin');
    const request=new Request(base+req.originalUrl,{method:req.method,headers,body:['GET','HEAD'].includes(req.method)?undefined:JSON.stringify(req.body||{})});
    const response=await handleAccessApi(request,env,{email:env.OWNER_EMAIL});
    return response;
}
