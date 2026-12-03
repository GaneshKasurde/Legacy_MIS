import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initializeLocalDatabase,importLocalScan,localDatabaseStatus,exportLocalPublish,markLocalPublished } from './local-database.mjs';
import { LocalReportPool } from './local-report-pool.mjs';
import { scanToLocalDatabase } from './local-scan.mjs';

function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'tally-local-sqlite-'));
  const file=path.join(root,'local.sqlite'),sourceDir=path.join(root,'csv');
  fs.mkdirSync(sourceDir);initializeLocalDatabase(file);
  const db=new DatabaseSync(file);
  const names=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'legacy_automotive__mst_%' OR name LIKE 'legacy_automotive__trn_%')").all();db.close();
  for(const row of names)fs.writeFileSync(path.join(sourceDir,row.name.replace('legacy_automotive__','')+'.json'),'[]');
  fs.writeFileSync(path.join(sourceDir,'trn_voucher.json'),JSON.stringify([{guid:'v1',date:'2026-09-10',voucher_type:'Sales'}]));
  const meta={'Company Name':'Example','Period From':'2026-09-01','Period To':'2026-09-30'};
  const stockPayload={company:'Example',period_from:'2026-09-01',period_to:'2026-09-30',captured_at:new Date().toISOString(),months:[{month:'2026-09',from:'2026-09-01',to:'2026-09-30',opening_stock:10,closing_stock:20}]};
  return {root,file,sourceDir,meta,stockPayload,periodFrom:'2026-09-01',close(){fs.rmSync(root,{recursive:true,force:true});}};
}
test('a complete local import is queryable and exports the reviewed SQLite data, not mutable files',async()=>{
  const f=fixture();let pool;
  try {
    const scan=importLocalScan(f);assert.equal(localDatabaseStatus(f.file).vouchers,1);
    pool=new LocalReportPool(f.file,'legacy_automotive',{readOnly:false});
    assert.equal((await pool.query('SELECT COUNT(*) n FROM trn_voucher'))[0][0].n,1);
    await pool.query("INSERT INTO config(name,value) VALUES ('test-local-setting','saved')");
    assert.equal((await pool.query("SELECT value FROM config WHERE name='test-local-setting'"))[0][0].value,'saved');
    fs.writeFileSync(path.join(f.sourceDir,'trn_voucher.json'),'[]');
    const destination=path.join(f.root,'frozen');exportLocalPublish({file:f.file,destination});
    assert.equal(JSON.parse(fs.readFileSync(path.join(destination,'trn_voucher.json')))[0].guid,'v1');
    assert.equal(JSON.parse(fs.readFileSync(path.join(destination,'tally-pl-stock.json'))).months[0].closing_stock,20);
    assert.equal(fs.existsSync(path.join(destination,'app_users.json')),false);
    markLocalPublished(f.file,scan.revision);assert.ok(localDatabaseStatus(f.file).lastPublishedAt);
  }finally{if(pool)await pool.end();f.close();}
});
test('failed import rolls back the whole scan and preserves the last reviewed revision',()=>{
  const f=fixture();try{
    importLocalScan(f);const before=localDatabaseStatus(f.file);
    fs.writeFileSync(path.join(f.sourceDir,'trn_voucher.json'),'[]');
    assert.throws(()=>importLocalScan(f),/no vouchers/);
    assert.equal(localDatabaseStatus(f.file).revision,before.revision);
    const db=new DatabaseSync(f.file,{readOnly:true});assert.equal(db.prepare('SELECT COUNT(*) n FROM legacy_automotive__trn_voucher').get().n,1);db.close();
  }finally{f.close();}
});
test('a snapshot for another company cannot be frozen for the Legacy publishing destination',()=>{
  const f=fixture();
  try {
    importLocalScan(f);
    const destination=path.join(f.root,'blocked');
    assert.throws(()=>exportLocalPublish({file:f.file,destination,expectedCompany:'LEGACY AUTOMOTIVE'}),{code:'publish_company_mismatch'});
    assert.equal(fs.existsSync(destination),false);
  } finally { f.close(); }
});
test('a registered workspace requires the verified Tally ID in the frozen snapshot',()=>{
  const f=fixture();
  try {
    const expectedGuid='11000000-0000-4000-8000-000000000001';
    const destination=path.join(f.root,'verified-export');
    const request={file:f.file,destination,expectedCompany:'Example',expectedGuid};
    importLocalScan(f);
    assert.throws(()=>exportLocalPublish(request),{code:'publish_company_mismatch'});
    f.meta['Tally Company GUID']='11000000-0000-4000-8000-000000000002';
    importLocalScan(f);
    assert.throws(()=>exportLocalPublish(request),{code:'publish_company_mismatch'});
    assert.equal(fs.existsSync(destination),false);
    f.meta['Tally Company GUID']=expectedGuid;
    importLocalScan(f);
    const scan=exportLocalPublish(request);
    const frozen=JSON.parse(fs.readFileSync(path.join(destination,'publish-meta.json'),'utf8'));
    assert.equal(frozen['Tally Company GUID'],expectedGuid);
    assert.equal(frozen['Snapshot Revision'],scan.revision);
  } finally { f.close(); }
});
test('Scan orchestrator exports JSON and captures Tally stock before committing SQLite, with no publisher calls',async()=>{
  const f=fixture();try{
    const calls=[];const stockFile=path.join(f.root,'cloudflare','.migration','access-v2-sync','tally-pl-stock.json');
    const command=async(exe,args)=>{
      calls.push({exe,args});
      if(exe==='powershell.exe') {fs.mkdirSync(path.dirname(stockFile),{recursive:true});fs.writeFileSync(stockFile,JSON.stringify({...f.stockPayload,captured_at:new Date(Date.now()+100).toISOString()}));}
    };
    const scan=await scanToLocalDatabase({projectDir:f.root,file:f.file,config:{tally:{company:'Example',fromdate:'2026-09-01',todate:'2026-09-30'}},command,captureOutstanding:async()=>({company:'Example',from:'2026-09-01',to:'2026-09-30',captured_at:new Date().toISOString(),bills:[]})});
    assert.equal(scan.vouchers,1);assert.equal(calls.length,2);
    assert.ok(calls[0].args.includes('--database-technology'));assert.ok(calls[0].args.includes('json'));
    assert.ok(calls.every(call=>!call.args.some(arg=>/wrangler|--remote|sync-tally-to-d1/.test(arg))));
  }finally{f.close();}
});
test('an unavailable Tally bill report completes the local scan without overwriting AR/AP with zero',async()=>{
  const f=fixture();try{
    const stockFile=path.join(f.root,'cloudflare','.migration','access-v2-sync','tally-pl-stock.json');
    const command=async(exe)=>{if(exe==='powershell.exe'){fs.mkdirSync(path.dirname(stockFile),{recursive:true});fs.writeFileSync(stockFile,JSON.stringify({...f.stockPayload,captured_at:new Date(Date.now()+100).toISOString()}));}};
    await scanToLocalDatabase({projectDir:f.root,file:f.file,config:{tally:{company:'Example',fromdate:'2026-09-01',todate:'2026-09-30'}},command,captureOutstanding:async()=>{throw new Error('Tally returned no bill rows; an empty report needs verification before replacing saved balances.');}});
    const db=new DatabaseSync(f.file,{readOnly:true});
    assert.equal(db.prepare("SELECT value FROM legacy_automotive__config WHERE name='Tally ARAP Capture Status'").get().value,'unavailable');
    assert.equal(db.prepare("SELECT COUNT(*) n FROM legacy_automotive__config WHERE name='Tally ARAP Header'").get().n,0);
    db.close();
  }finally{f.close();}
});
test('an empty date-filtered voucher export retries locally and keeps only the selected period',async()=>{
  const f=fixture();try{
    const stockFile=path.join(f.root,'cloudflare','.migration','access-v2-sync','tally-pl-stock.json');let exports=0;
    const command=async(exe,args)=>{
      if(exe==='powershell.exe'){fs.mkdirSync(path.dirname(stockFile),{recursive:true});fs.writeFileSync(stockFile,JSON.stringify({...f.stockPayload,captured_at:new Date(Date.now()+100).toISOString()}));return;}
      exports++;
      const rows=exports===1?[]:[{guid:'outside',date:'2026-08-31',voucher_type:'Sales'},{guid:'inside',date:'2026-09-10',voucher_type:'Sales'},{guid:'after',date:'2026-10-01',voucher_type:'Sales'}];
      fs.writeFileSync(path.join(f.sourceDir,'trn_voucher.json'),JSON.stringify(rows));
      fs.writeFileSync(path.join(f.sourceDir,'trn_accounting.json'),JSON.stringify(rows.map(row=>({guid:row.guid,ledger:'Sales',amount:100}))));
      if(exports===2)assert.deepEqual(args.slice(-4),['--tally-fromdate','2000-01-01','--tally-todate','2030-12-31']);
    };
    const scan=await scanToLocalDatabase({projectDir:f.root,file:f.file,config:{tally:{company:'Example',fromdate:'2026-09-01',todate:'2026-09-30'}},command,captureOutstanding:async()=>({company:'Example',from:'2026-09-01',to:'2026-09-30',captured_at:new Date().toISOString(),bills:[]})});
    assert.equal(exports,2);assert.equal(scan.vouchers,1);
    const db=new DatabaseSync(f.file,{readOnly:true});assert.equal(db.prepare('SELECT guid FROM legacy_automotive__trn_voucher').get().guid,'inside');db.close();
  }finally{f.close();}
});
test('a date-filtered export that includes extra vouchers is still saved as the selected period only',async()=>{
  const f=fixture();try{
    const stockFile=path.join(f.root,'cloudflare','.migration','access-v2-sync','tally-pl-stock.json');let exports=0;
    const command=async(exe,args)=>{
      if(exe==='powershell.exe'){fs.mkdirSync(path.dirname(stockFile),{recursive:true});fs.writeFileSync(stockFile,JSON.stringify({...f.stockPayload,captured_at:new Date(Date.now()+100).toISOString()}));return;}
      exports++;
      const rows=[{guid:'before',date:'2026-08-31',voucher_type:'Sales'},{guid:'inside',date:'2026-09-10',voucher_type:'Sales'},{guid:'after',date:'2026-10-01',voucher_type:'Sales'}];
      fs.writeFileSync(path.join(f.sourceDir,'trn_voucher.json'),JSON.stringify(rows));
      fs.writeFileSync(path.join(f.sourceDir,'trn_accounting.json'),JSON.stringify(rows.map(row=>({guid:row.guid,ledger:'Sales',amount:100}))));
    };
    const scan=await scanToLocalDatabase({projectDir:f.root,file:f.file,config:{tally:{company:'Example',fromdate:'2026-09-01',todate:'2026-09-30'}},command,captureOutstanding:async()=>({company:'Example',from:'2026-09-01',to:'2026-09-30',captured_at:new Date().toISOString(),bills:[]})});
    assert.equal(exports,1);assert.equal(scan.vouchers,1);
    const db=new DatabaseSync(f.file,{readOnly:true});assert.equal(db.prepare('SELECT guid FROM legacy_automotive__trn_voucher').get().guid,'inside');db.close();
  }finally{f.close();}
});
test('incomplete stock capture cannot replace the saved scan',()=>{
  const f=fixture();try{
    importLocalScan(f);const before=localDatabaseStatus(f.file).revision;
    assert.throws(()=>importLocalScan({...f,requireFreshStock:true,meta:{...f.meta,scan_started_at:'2099-01-01T00:00:00Z'}}),/stock capture/);
    assert.equal(localDatabaseStatus(f.file).revision,before);
  }finally{f.close();}
});
