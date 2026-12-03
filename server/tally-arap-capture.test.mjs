import test from 'node:test';
import assert from 'node:assert/strict';
import {parseBills,packARAP,unpackARAP} from './tally-arap-capture.mjs';
import {billReport} from './arap-bills-report.mjs';
const xml=amount=>`<ENVELOPE><BILLFIXED><BILLDATE>1-Apr-26</BILLDATE><BILLREF>A&amp;B</BILLREF><BILLPARTY>Example</BILLPARTY></BILLFIXED><BILLCL>${amount}</BILLCL><BILLDUE>1-May-26</BILLDUE><BILLOVERDUE>30</BILLOVERDUE></ENVELOPE>`;
test('direct bill totals and overdue use Tally pending values without ledger netting',()=>{
 const bills=[...parseBills(xml('-120.50'),'AR'),...parseBills(xml('400.25'),'AP')];
 const snapshot={company:'Example',from:'2026-04-01',to:'2026-05-31',captured_at:new Date().toISOString(),bills};
 const packed=packARAP(snapshot);const saved=unpackARAP(Object.entries(packed).map(([name,value])=>({name,value})));
 const report=billReport(saved);assert.equal(report.ar_total,120.5);assert.equal(report.ap_total,400.25);assert.equal(report.ar_overdue,120.5);assert.equal(report.ap_overdue,400.25);assert.equal(report.parties[0].invoices[0].ref,'A&B');
 assert.equal(report.ar_buckets.b30,120.5);assert.equal(report.forecast_available,false);
});
test('malformed or incomplete captures cannot silently become zero balances',()=>{
 assert.throws(()=>parseBills('<ENVELOPE><LINEERROR>Not found</LINEERROR></ENVELOPE>','AR'));
 assert.throws(()=>parseBills(xml('invalid'),'AP'));
 assert.throws(()=>unpackARAP([{name:'Tally ARAP Header',value:JSON.stringify({chunks:1})}]));
});
