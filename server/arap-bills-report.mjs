const round=n=>Math.round(n*100)/100;
const buckets=()=>({notDue:0,b30:0,b60:0,b90:0,b180:0,over180:0});
export function billReport(snapshot,options={}){
 const parties=new Map();
 for(const bill of snapshot.bills){
  const search=bill.side==='AR'?options.customer:options.supplier;
  if(search&&!bill.party.toLowerCase().includes(String(search).toLowerCase()))continue;
  const key=bill.side+'|'+bill.party;
  if(!parties.has(key))parties.set(key,{name:bill.party,ledger:bill.party,side:bill.side,group:'Tally outstanding bills',outstanding:0,balance:0,advance:0,overdue:0,oldest_days:0,aging:buckets(),invoices:[],lines:[],meta:{name:bill.party},total_in:null,total_out:null,last_pay_date:null,last_date:null,status:'Current'});
  const p=parties.get(key),days=bill.overdue_days;
  p.outstanding+=bill.amount;p.overdue+=days>0?bill.amount:0;p.oldest_days=Math.max(p.oldest_days,days||0);
  const bucket=days===null?null:days<=0?'notDue':days<=30?'b30':days<=60?'b60':days<=90?'b90':days<=180?'b180':'over180';
  if(bucket)p.aging[bucket]+=bill.amount;
  p.invoices.push({...bill,invoice_no:bill.ref,invoice_date:bill.date,vch_type:'Pending bill',age:days===null?'Unknown':days<=0?'Not due':days+' days',status:days>0?'Overdue':'Current'});
 }
 for(const p of parties.values()){p.outstanding=round(p.outstanding);p.overdue=round(p.overdue);p.balance=p.side==='AR'?-p.outstanding:p.outstanding;p.status=p.overdue>0?'Overdue':'Current';for(const key in p.aging)p.aging[key]=round(p.aging[key]);}
 const all=[...parties.values()],ar=all.filter(p=>p.side==='AR').sort((a,b)=>b.outstanding-a.outstanding),ap=all.filter(p=>p.side==='AP').sort((a,b)=>b.outstanding-a.outstanding);
 const sum=(rows,key)=>round(rows.reduce((s,p)=>s+p[key],0));
 const ages=rows=>Object.fromEntries(Object.keys(buckets()).map(key=>[key,round(rows.reduce((s,p)=>s+p.aging[key],0))]));
 const publicParty=({invoices,lines,meta,...p})=>p;
 return {as_of:snapshot.to,snapshot_to:snapshot.to,captured_at:snapshot.captured_at,source:snapshot.source,bill_source:true,aging_available:true,forecast_available:false,parties:all,
  warning:'Direct Tally pending-bill report: '+snapshot.from+' to '+snapshot.to+'. Captured '+snapshot.captured_at+'. Amounts and overdue days come from Tally, not net ledger balances. Historical bill trends and payment forecasts are not inferred.',
  ar_total:sum(ar,'outstanding'),ap_total:sum(ap,'outstanding'),ar_count:ar.length,ap_count:ap.length,ar_overdue:sum(ar,'overdue'),ap_overdue:sum(ap,'overdue'),ar_overdue_count:ar.filter(p=>p.overdue>0).length,ap_overdue_count:ap.filter(p=>p.overdue>0).length,
  ar_buckets:ages(ar),ap_buckets:ages(ap),ar_expected:{e7:null,e15:null,e30:null,e60:null},ap_expected:{e7:null,e15:null,e30:null,e60:null},allCustomers:ar.map(publicParty),allSuppliers:ap.map(publicParty),topCustomers:ar.slice(0,10).map(publicParty),topSuppliers:ap.slice(0,10).map(publicParty),trend:[],followUps:[],paymentsDue:[]};
}
