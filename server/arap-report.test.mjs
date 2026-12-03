import test from 'node:test';
import assert from 'node:assert/strict';
import {ledgerBalance,partySide,buildARAP} from './arap-report.mjs';
test('closing snapshot includes balances without activity; prior as-of reverses later movements',()=>{
 assert.equal(ledgerBalance({closing_balance:-500},[],'2026-10-30','2026-10-30'),-500);
 assert.equal(ledgerBalance({closing_balance:-500},[{date:'2026-10-01',amount:200}],'2026-09-30','2026-10-30'),-700);
 assert.equal(ledgerBalance({opening_balance:-700},[{date:'2026-10-01',amount:200}],'2026-10-30','2026-10-30'),-500);
});
test('nested debtor and creditor groups are classified without name heuristics',()=>{
 const groups=new Map([['Customers',{parent:'Sundry Debtors'}],['Suppliers',{primary_group:'Sundry Creditors'}]]);
 assert.equal(partySide('Customers',groups),'AR');assert.equal(partySide('Suppliers',groups),'AP');assert.equal(partySide('Other',groups),null);
});
test('opening-only parties remain visible and advances do not inflate outstanding; age is unavailable',async()=>{
 const query=async sql=>({data:sql.includes('FROM config')?[{name:'Period From',value:'2026-09-01'},{name:'Period To',value:'2026-10-30'}]:sql.includes('FROM mst_group')?[]:sql.includes('FROM mst_ledger')?[
  {name:'Customer',parent:'Sundry Debtors',closing_balance:-500},
  {name:'Advance',parent:'Sundry Debtors',closing_balance:100},
  {name:'Supplier',parent:'Sundry Creditors',closing_balance:300}
 ]:[]});
 const d=await buildARAP(query,{from:'2026-10-01'});
 assert.equal(d.ar_total,500);assert.equal(d.ap_total,300);assert.equal(d.ar_advances,100);
 assert.equal(d.ar_overdue,null);assert.equal(d.ar_expected.e7,null);assert.equal(d.aging_available,false);
 assert.equal(d.trend.at(-1).receivable,500);
});
