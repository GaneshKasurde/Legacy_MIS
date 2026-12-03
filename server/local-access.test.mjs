import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localAccessRequest } from './local-access.mjs';

test('local add and role changes persist independently of the report database and cloud policy',async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'tally-access-test-'));
    fs.mkdirSync(path.join(root,'server'));
    fs.writeFileSync(path.join(root,'server','allowlist.json'),JSON.stringify({users:[{email:'primary@example.test',role:'superadmin'}]}));
    const request=(url,method='GET',body)=>({originalUrl:url,method,body,get:key=>key==='host'?'localhost:3004':key==='origin'?'http://localhost:3004':undefined});
    let response=await localAccessRequest(request('/api/access/users'),root);
    const initial=await response.json();assert.equal(initial.localOnly,true);assert.equal(initial.users[0].role,'admin');
    response=await localAccessRequest(request('/api/access/users','POST',{email:'viewer@example.test'}),root);
    assert.equal(response.status,201);
    response=await localAccessRequest(request('/api/access/users/viewer@example.test/role','PUT',{role:'admin'}),root);
    assert.equal(response.status,200);
    response=await localAccessRequest(request('/api/access/users'),root);
    const users=(await response.json()).users;
    assert.equal(users.find(u=>u.email==='viewer@example.test').role,'admin');
    assert.ok(fs.existsSync(path.join(root,'.local','access.sqlite')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(root,'server','allowlist.json'))).users.length,1);
});
