import { unpackARAP } from './tally-arap-capture.mjs';
import { billReport } from './arap-bills-report.mjs';
const round=n=>Math.round((Number(n)||0)*100)/100;
const empty=()=>({notDue:null,b30:null,b60:null,b90:null,b180:null,over180:null});
export function partySide(parent,groups) {
 const seen=new Set();
 while(parent&&!seen.has(parent)){seen.add(parent);const g=groups.get(parent);
  if(parent==='Sundry Debtors'||g?.primary_group==='Sundry Debtors')return 'AR';
  if(parent==='Sundry Creditors'||g?.primary_group==='Sundry Creditors')return 'AP';
  parent=g?.parent;
 }return null;
}
export function ledgerBalance(ledger,lines,asOf,snapshotTo) {
 if(ledger.closing_balance!==null&&ledger.closing_balance!==undefined)
  return round(Number(ledger.closing_balance)-lines.filter(x=>x.date>asOf&&x.date<=snapshotTo).reduce((s,x)=>s+Number(x.amount),0));
 return round(Number(ledger.opening_balance||0)+lines.filter(x=>x.date<=asOf).reduce((s,x)=>s+Number(x.amount),0));
}
export async function buildARAP(query,options={}) {
 const cfg=(await query("SELECT name,value FROM config WHERE name IN ('Period From','Period To')")).data;
 const values=Object.fromEntries(cfg.map(x=>[x.name,x.value]));
 const start=values['Period From'],snapshotTo=values['Period To'];
 if(!/^\d{4}-\d{2}-\d{2}$/.test(start||'')||!/^\d{4}-\d{2}-\d{2}$/.test(snapshotTo||''))throw new Error('Saved scan period is missing. Run a complete local Scan.');
 for(const key of ['from','to'])if(options[key]&&!/^\d{4}-\d{2}-\d{2}$/.test(options[key]))throw new Error('Invalid date');
 const asOf=options.to&&options.to<snapshotTo?options.to:snapshotTo;
 if(asOf<start)throw new Error('Selected date is before the saved scan period.');
 if(options.from&&options.from>asOf)throw new Error('From date must not be after the available as-of date.');
 const saved=unpackARAP((await query("SELECT name,value FROM config WHERE name LIKE 'Tally ARAP %'")).data);
 if(saved && (!options.to||saved.to===options.to) && (!options.from||options.from===saved.from))return billReport(saved,options);
 if(options.view==='ledger')return {as_of:options.to||asOf,bill_source:false,parties:[]};
 const groups=new Map((await query('SELECT name,parent,primary_group FROM mst_group')).data.map(x=>[x.name,x]));
 const ledgers=(await query('SELECT name,parent,opening_balance,closing_balance,mailing_address,mailing_state,email,mobile,gstn FROM mst_ledger')).data.filter(x=>partySide(x.parent,groups));
 const entries=(await query('SELECT a.ledger,a.amount,v.date,v.guid,v.voucher_number,v.voucher_type FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid WHERE v.date>=? AND v.date<=? ORDER BY v.date',[start,snapshotTo])).data;
 const byLedger=new Map();for(const x of entries){if(!byLedger.has(x.ledger))byLedger.set(x.ledger,[]);byLedger.get(x.ledger).push({...x,date:String(x.date).slice(0,10),amount:Number(x.amount)});}
 const parties=ledgers.map(l=>{
  const side=partySide(l.parent,groups),lines=byLedger.get(l.name)||[],balance=ledgerBalance(l,lines,asOf,snapshotTo);
  const periodLines=lines.filter(x=>x.date<=asOf&&(!options.from||x.date>=options.from));
  const signed=side==='AR'?-balance:balance;
  return {name:l.name,ledger:l.name,group:l.parent,side,balance,outstanding:round(Math.max(0,signed)),advance:round(Math.max(0,-signed)),state:l.mailing_state,email:l.email,mobile:l.mobile,gstn:l.gstn,
   overdue:null,oldest_days:null,status:'Age unavailable',aging:empty(),last_date:periodLines.at(-1)?.date||null,last_pay_date:null,
   total_in:null,total_out:null,lines:periodLines,meta:l};
 });
 const select=(side,search)=>parties.filter(p=>p.side===side&&(!search||p.name.toLowerCase().includes(String(search).toLowerCase())));
 const ar=select('AR',options.customer),ap=select('AP',options.supplier);
 const outstanding=rows=>rows.filter(p=>p.outstanding>0.005).sort((a,b)=>b.outstanding-a.outstanding);
 const allCustomers=outstanding(ar),allSuppliers=outstanding(ap),trend=[];
 const finish=new Date(asOf+'T00:00:00Z');finish.setUTCDate(1);
 for(let i=5;i>=0;i--){const dt=new Date(finish);dt.setUTCMonth(dt.getUTCMonth()-i);const month=dt.toISOString().slice(0,7);const end=new Date(Date.UTC(dt.getUTCFullYear(),dt.getUTCMonth()+1,0)).toISOString().slice(0,10);const cutoff=end<asOf?end:asOf;if(cutoff<start)continue;
  const sum=rows=>round(rows.reduce((n,p)=>{const balance=ledgerBalance(p.meta,byLedger.get(p.name)||[],cutoff,snapshotTo);return n+Math.max(0,p.side==='AR'?-balance:balance);},0));
  trend.push({month,receivable:sum(ar),payable:sum(ap)});
 }
 const total=rows=>round(rows.reduce((s,p)=>s+p.outstanding,0));
 const warning='Direct bill report is unavailable for this selection. LEDGER BALANCE ESTIMATE ONLY — not Tally pending bills. Balances use saved Tally ledger closing balances as of '+asOf+'. Earlier dates reverse subsequent saved transactions. From date limits detail activity, not brought-forward balances. Bill-wise ageing, overdue amounts and forecasts are unavailable until bill allocations and due dates are verified.';
 const publicParty=({lines,meta,...p})=>p;
 return {as_of:asOf,snapshot_to:snapshotTo,warning,aging_available:false,parties,
  ar_total:total(ar),ap_total:total(ap),ar_count:allCustomers.length,ap_count:allSuppliers.length,
  ar_advances:round(ar.reduce((s,p)=>s+p.advance,0)),ap_advances:round(ap.reduce((s,p)=>s+p.advance,0)),
  ar_overdue:null,ap_overdue:null,ar_overdue_count:null,ap_overdue_count:null,
  ar_expected:{e7:null,e15:null,e30:null,e60:null},ap_expected:{e7:null,e15:null,e30:null,e60:null},
  ar_buckets:empty(),ap_buckets:empty(),allCustomers:allCustomers.map(publicParty),allSuppliers:allSuppliers.map(publicParty),topCustomers:allCustomers.slice(0,10).map(publicParty),topSuppliers:allSuppliers.slice(0,10).map(publicParty),trend,followUps:[],paymentsDue:[]};
}
