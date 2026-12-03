import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {canExport} from '../cloudflare/access-rules.mjs';

const html=fs.readFileSync(new URL('./public/index.html',import.meta.url),'utf8');
test('Sundry Debtors displays thirteen aligned columns with filtered totals and signed balances',()=>{
 const nodes={};
 const context=vm.createContext({document:{querySelectorAll:()=>[],getElementById:id=>nodes[id]??={value:'',innerHTML:'',textContent:'',disabled:false}},fmtAmt:n=>'Rs '+n.toFixed(2),esc:s=>String(s)});
 vm.runInContext(html.slice(html.indexOf('let sundryDebtorsRequest'),html.indexOf('let billLedgerSide')),context);
 vm.runInContext(`sundryDebtorReport={customers:[
 {customer:'A',vehicle:10000,gma:0,gear:0,ewRsa:0,rto:0,insurance:0,otherServices:0,total:10000,receipt:9000,adjustments:0,balance:-1000,closing:-1000,remarks:[]},
 {customer:'B',vehicle:20000,gma:0,gear:0,ewRsa:0,rto:0,insurance:0,otherServices:0,total:20000,receipt:25000,adjustments:0,balance:5000,closing:4000,remarks:[]}]}; renderDebtorCustomers();`,context);
 const detail=html.slice(html.indexOf('id="debtorCustomerTable"'),html.indexOf('id="page-arap"'));
 assert.doesNotMatch(detail,/>Month<\/th>/);
 assert.equal((detail.match(/scope="col"/g)||[]).length,13);
 assert.equal((nodes.debtorCustomerTotals.innerHTML.match(/<(?:td|th)\b/g)||[]).length,13);
 assert.match(nodes.debtorCustomerRows.innerHTML,/debtor-due/);
 assert.match(nodes.debtorCustomerRows.innerHTML,/debtor-extra/);
 assert.match(nodes.debtorCustomerRows.innerHTML,/Check Tally/);
 assert.match(nodes.debtorCustomerTotals.innerHTML,/\+Rs 40\.00/);
 assert.ok(nodes.debtorCustomerRows.innerHTML.indexOf('>B</th>') < nodes.debtorCustomerRows.innerHTML.indexOf('>A</th>'));
 context.setDebtorSort('customer','balance');
 assert.ok(nodes.debtorCustomerRows.innerHTML.indexOf('>A</th>') < nodes.debtorCustomerRows.innerHTML.indexOf('>B</th>'));
 context.resetDebtorSort('customer');
 assert.ok(nodes.debtorCustomerRows.innerHTML.indexOf('>B</th>') < nodes.debtorCustomerRows.innerHTML.indexOf('>A</th>'));
 nodes.debtorBalanceFilter.value='due';context.renderDebtorCustomers();
 assert.match(nodes.debtorCustomerTotals.innerHTML,/−Rs 10\.00/);
 assert.equal(nodes.debtorStatus.textContent,'1 of 2 customers');
 nodes.debtorSearch.value='missing';context.renderDebtorCustomers();
 assert.equal(nodes.debtorExport.disabled,true);
 assert.equal(nodes.debtorCustomerTotals.innerHTML,'');
});
test('both debtor views sort numeric magnitude, preserve signed values, handle missing values, and reverse',()=>{
 const context=vm.createContext({});
 vm.runInContext(html.slice(html.indexOf('let sundryDebtorsRequest'),html.indexOf('let billLedgerSide')),context);
 const groups=[{group:'October',net:100},{group:'September',net:-1000},{group:'November',net:null},{group:'December',net:0}];
 assert.deepEqual(Array.from(context.sortDebtorRows(groups,'group'),r=>r.group),['September','October','December','November']);
 vm.runInContext('debtorSort.group.direction=1',context);
 assert.deepEqual(Array.from(context.sortDebtorRows(groups,'group'),r=>r.group),['December','October','September','November']);
 const customers=[{customer:'A',balance:-100},{customer:'B',balance:1000},{customer:'C',balance:-2000}];
 assert.deepEqual(Array.from(context.sortDebtorRows(customers,'customer'),r=>r.balance),[-2000,1000,-100]);
 vm.runInContext("debtorSort.customer={key:'customer',direction:1}",context);
 assert.deepEqual(Array.from(context.sortDebtorRows(customers,'customer'),r=>r.customer),['A','B','C']);
});
test('Sundry Debtors export requires explicit page and format permission',()=>{
 assert.equal(canExport({enabled:true,formats:['excel'],pages:['sundry-debtors']},'excel','sundry-debtors'),true);
 assert.equal(canExport({enabled:true,formats:['excel'],pages:['arap']},'excel','sundry-debtors'),false);
 assert.equal(canExport({enabled:true,formats:['excel'],pages:['sundry-debtors']},'pdf','sundry-debtors'),false);
 assert.match(html,/authorizeBrowserExport\(format,'sundry-debtors'\)/);
});
