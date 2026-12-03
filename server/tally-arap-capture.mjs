const decode=s=>s.replace(/&#(x[0-9a-f]+|[0-9]+);/gi,(_,n)=>String.fromCodePoint(n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):+n)).replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&quot;','"').replaceAll('&apos;',"'").replaceAll('&amp;','&');
const escape=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
function date(s){const m=s.trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2}|\d{4})$/);if(!m)throw new Error('Unexpected Tally bill date: '+s);const mm=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'].indexOf(m[2])+1;if(!mm)throw new Error('Invalid bill month');return (m[3].length===2?'20':'')+m[3]+'-'+String(mm).padStart(2,'0')+'-'+m[1].padStart(2,'0');}
export function parseBills(xml,side){
 if(!xml.includes('<ENVELOPE>')||/<LINEERROR>|<ERROR>/i.test(xml))throw new Error('Tally did not return a valid outstanding report');
 const blocks=[...xml.matchAll(/<BILLFIXED>([\s\S]*?)<\/BILLFIXED>([\s\S]*?)(?=<BILLFIXED>|<\/ENVELOPE>)/g)];
 if(!blocks.length)throw new Error('Tally returned no bill rows; an empty report needs verification before replacing saved balances.');
 return blocks.map(([,fixed,rest])=>{
  const tag=(body,name)=>decode(body.match(new RegExp('<'+name+'>([\\s\\S]*?)</'+name+'>'))?.[1]||'').trim();
  const raw=tag(rest,'BILLCL'),signed=Number(raw.replaceAll(',',''));
  if(!raw||!Number.isFinite(signed))throw new Error('Invalid pending bill amount');
  const due=tag(rest,'BILLDUE'),overdue=tag(rest,'BILLOVERDUE');
  return {side,party:tag(fixed,'BILLPARTY'),ref:tag(fixed,'BILLREF'),date:date(tag(fixed,'BILLDATE')),due:due?date(due):null,overdue_days:overdue&&Number.isFinite(+overdue)?+overdue:null,amount:side==='AR'?-signed:signed};
 });
}
export function packARAP(snapshot){
 const {bills,...header}=snapshot;const chunks=[];
 for(let i=0;i<bills.length;i+=75)chunks.push(bills.slice(i,i+75));
 return Object.fromEntries([...chunks.map((chunk,i)=>['Tally ARAP Chunk '+i,JSON.stringify(chunk)]),['Tally ARAP Header',JSON.stringify({...header,chunks:chunks.length})]]);
}
export function unpackARAP(rows){const values=Object.fromEntries(rows.map(x=>[x.name,x.value]));if(!values['Tally ARAP Header'])return null;const header=JSON.parse(values['Tally ARAP Header']);const bills=[];for(let i=0;i<header.chunks;i++){if(!values['Tally ARAP Chunk '+i])throw new Error('Incomplete saved Tally outstanding report');bills.push(...JSON.parse(values['Tally ARAP Chunk '+i]));}return {...header,bills};}
export async function captureARAP(tally,{signal,fetcher=fetch}={}){
 const bills=[];
 for(const [side,name] of [['AR','Bills Receivable'],['AP','Bills Payable']]){
  const xml='<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>'+name+'</ID></HEADER><BODY><DESC><STATICVARIABLES><SVCURRENTCOMPANY>'+escape(tally.company)+'</SVCURRENTCOMPANY><SVFROMDATE TYPE="Date">'+tally.fromdate.replaceAll('-','')+'</SVFROMDATE><SVTODATE TYPE="Date">'+tally.todate.replaceAll('-','')+'</SVTODATE><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES></DESC></BODY></ENVELOPE>';
  const timeout=AbortSignal.timeout(60000);const response=await fetcher('http://'+(tally.server||'localhost')+':'+(tally.port||9000),{method:'POST',body:xml,signal:signal?AbortSignal.any([signal,timeout]):timeout});
  if(!response.ok)throw new Error('Tally outstanding export failed');bills.push(...parseBills(await response.text(),side));
 }
 return {company:tally.company,from:tally.fromdate,to:tally.todate,captured_at:new Date().toISOString(),source:'Tally Bills Receivable / Bills Payable',bills};
}
