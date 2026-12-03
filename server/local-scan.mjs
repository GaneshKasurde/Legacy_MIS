import {captureARAP,packARAP} from './tally-arap-capture.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { importLocalScan } from './local-database.mjs';

export function runLocalCommand(command, args, { cwd, env, signal, progress = () => {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true, stdio:['ignore','pipe','pipe'], signal });
    let failed = false;
    const output = chunk => {
      for (const line of chunk.toString().split(/\r?\n/).filter(Boolean)) {
        if (/Error in importing data|Error from database\.openConnectionPool/i.test(line)) failed = true;
        progress(line);
      }
    };
    child.stdout.on('data',output); child.stderr.on('data',output);
    child.on('error',reject);
    child.on('close',code => code === 0 && !failed ? resolve() : reject(new Error('Scan did not complete. Review the Tally export log.')));
  });
}

function readJsonRows(file) {
  const rows = JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  if (!Array.isArray(rows)) throw new Error(`Scan export has invalid ${path.basename(file)} data.`);
  return rows;
}

function filterExportToSelectedPeriod(sourceDir, from, to) {
  const voucherFile = path.join(sourceDir,'trn_voucher.json');
  const vouchers = readJsonRows(voucherFile).filter(row => {
    const date = String(row.date || '').slice(0,10);
    return /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= from && date <= to;
  });
  if (!vouchers.length) throw new Error(`Tally has no vouchers between ${from} and ${to}. Check the selected company and scan dates.`);
  const permittedGuids = new Set(vouchers.map(row => String(row.guid || '')).filter(Boolean));
  fs.writeFileSync(voucherFile,JSON.stringify(vouchers));
  for (const entry of fs.readdirSync(sourceDir)) {
    if (!/^trn_.*\.json$/i.test(entry) || entry === 'trn_voucher.json') continue;
    const file = path.join(sourceDir,entry);
    const rows = readJsonRows(file);
    const filtered = rows.filter(row => {
      if (row.guid) return permittedGuids.has(String(row.guid));
      const date = String(row.date || '').slice(0,10);
      return !/^\d{4}-\d{2}-\d{2}$/.test(date) || (date >= from && date <= to);
    });
    fs.writeFileSync(file,JSON.stringify(filtered));
  }
  return vouchers.length;
}

export async function scanToLocalDatabase({ projectDir, file, config, signal, progress = () => {}, command = runLocalCommand, captureOutstanding = captureARAP, workspaceDir, verifyCompany }) {
  const started = Date.now();
  const workDir = workspaceDir || projectDir;
  const sourceDir = path.join(workDir,'csv');
  const stockFile = workspaceDir ? path.join(workDir,'tally-pl-stock.json') : path.join(projectDir,'cloudflare','.migration','access-v2-sync','tally-pl-stock.json');
  const tally = config.tally || {};
  if (!tally.company || !tally.fromdate || !tally.todate) throw new Error('Select the Tally company and scan dates first.');
  const tallyGuid = verifyCompany ? await verifyCompany() : null;
  if (workspaceDir) {
    fs.mkdirSync(workDir,{recursive:true});
    for (const definition of ['tally-export-config.yaml','tally-export-config.json']) {
      fs.copyFileSync(path.join(projectDir,definition),path.join(workDir,definition));
    }
    fs.writeFileSync(path.join(workDir,'config.json'),JSON.stringify(config));
  }
  const options = { cwd: workDir, env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}, signal, progress };
  const exportArgs = (from, to) => [path.join(projectDir,'dist','sync.cjs'),'--database-technology','json','--tally-sync','full','--tally-frequency','0',
    '--tally-company',tally.company,'--tally-fromdate',from,'--tally-todate',to];
  progress(`Exporting the selected Tally period (${tally.fromdate} to ${tally.todate}) to local files. Cloud databases are not contacted.`);
  await command(process.execPath,exportArgs(tally.fromdate,tally.todate),options);
  const vouchers = path.join(sourceDir,'trn_voucher.json');
  if (!fs.existsSync(vouchers) || fs.statSync(vouchers).mtimeMs < started - 2000) throw new Error('Tally did not produce a fresh voucher export. Your previous local database is retained.');
  let usedBroadRecovery = false;
  let kept;
  try {
    // Tally can ignore a date filter and return its whole company period. Do
    // not let that leak into the reviewed SQLite snapshot: this filter is
    // applied even when the initial export returned some vouchers.
    kept = filterExportToSelectedPeriod(sourceDir,tally.fromdate,tally.todate);
  } catch (error) {
    if (!/Tally has no vouchers between/i.test(String(error?.message || error))) throw error;
    usedBroadRecovery = true;
    progress('Tally did not return the selected dates directly. Retrying a broad local export, then retaining only the selected dates…');
    // This is a local recovery read only. filterExportToSelectedPeriod below
    // remains the sole decision point for what is written to SQLite.
    await command(process.execPath,exportArgs('2000-01-01','2030-12-31'),options);
    kept = filterExportToSelectedPeriod(sourceDir,tally.fromdate,tally.todate);
  }
  progress(`${usedBroadRecovery ? 'Recovered and kept' : 'Kept'} ${kept.toLocaleString('en-IN')} vouchers inside the selected scan period. The local snapshot contains no other voucher dates.`);
  progress('Capturing monthly opening and closing stock from Tally P&L…');
  await command('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',path.join(projectDir,'cloudflare','capture-tally-pl-stock.ps1'),
    '-Company',tally.company,'-From',tally.fromdate,'-To',tally.todate,'-HostName',String(tally.server || 'localhost'),'-Port',String(tally.port || 9000),'-Output',stockFile],options);
  const stockPayload = JSON.parse(fs.readFileSync(stockFile,'utf8').replace(/^\uFEFF/,''));
  progress('Capturing Tally Bills Receivable and Bills Payable…');
  let arapMeta = { 'Tally ARAP Capture Status':'captured' };
  try {
    const outstanding=await captureOutstanding(tally,{signal});
    arapMeta = { ...packARAP(outstanding), 'Tally ARAP Capture Status':'captured' };
  } catch (error) {
    // A valid scan must not replace bill-wise balances with zero when Tally's
    // outstanding report has no rows or uses an unsupported layout. The AR/AP
    // page falls back to saved ledger balances and makes that source explicit.
    if (!/Tally returned no bill rows/i.test(String(error?.message || error))) throw error;
    progress('Tally returned no bill-wise rows. Saving the scan with AR/AP ledger-balance estimates instead.');
    arapMeta = {
      'Tally ARAP Capture Status':'unavailable',
      'Tally ARAP Capture Warning':'Tally returned no bill-wise rows. AR/AP uses saved ledger-balance estimates for this scan.'
    };
  }
  const meta = { ...arapMeta, 'Company Name':tally.company,'Period From':tally.fromdate,'Period To':tally.todate,scan_started_at:new Date(started).toISOString() };
  if (verifyCompany) {
    if (await verifyCompany() !== tallyGuid) throw new Error('The Tally company changed during the scan. Run Scan again.');
    meta['Tally Company GUID'] = tallyGuid;
  }
  progress('Saving the complete scan to local SQLite…');
  const result = importLocalScan({ file,sourceDir,meta,stockPayload,periodFrom:tally.fromdate,requireFreshStock:true });
  fs.writeFileSync(path.join(sourceDir,'publish-meta.json'),JSON.stringify(meta));
  progress('Local SQLite is ready. Review the dashboard and P&L, then publish manually.');
  return result;
}
