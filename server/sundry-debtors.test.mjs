import test from 'node:test';
import assert from 'node:assert/strict';
import { debtorCustomerRows } from './sundry-debtors.mjs';

test('debtor breakdown uses gross customer postings once and includes advance receipts', () => {
    const entry = (voucher, voucher_type, paise, counterpart) => ({customer:'Example',voucher,voucher_type,paise,counterpart});
    const [row] = debtorCustomerRows([{customer:'Example',closing:606}],[
        entry('v1','Sales',-16637200,'Motorcycle Sales'),
        entry('v1','Sales',-16637200,'Output CGST 9%'),
        entry('v2','Sales',-960300,'Accessories Sales'),
        entry('v3','Debit Note EW/RSA',-349900,'EW/RSA'),
        entry('v4','Debit Note RTO',-2109800,'RTO Registration'),
        entry('v5','Debit Note Insu',-1694200,'Insurer'),
        entry('r1','Receipt',9500000,'Bank'),
        entry('r2','Receipt F',12312000,'Finance'),
    ]);
    assert.equal(row.vehicle,16637200);
    assert.equal(row.gma,960300);
    assert.equal(row.total,21751400);
    assert.equal(row.receipt,21812000);
    assert.equal(row.balance,60600);
    assert.equal(row.closing,60600);
    assert.equal(row.unmapped,0);
});

test('mixed charge vouchers stay flagged rather than being counted twice', () => {
    const entry = counterpart => ({customer:'Example',voucher:'x',voucher_type:'Sales',paise:-12500,counterpart});
    const [row] = debtorCustomerRows([{customer:'Example',closing:-125}],[entry('Motorcycle Sales'),entry('Gear Sales')]);
    assert.equal(row.total,0);
    assert.equal(row.unmapped,1);
    assert.equal(row.closing,-12500);
    assert.equal(row.adjustments,-12500);
    assert.equal(row.balance,-12500);
    assert.match(row.remarks[0].reason,/unallocated/);
});

test('recognized ledger overrides mismatched voucher type and journals reconcile separately', () => {
    const entry = (voucher,voucher_type,paise,counterpart,voucher_number) => ({customer:'Example',voucher,voucher_type,paise,counterpart,voucher_number});
    const [row] = debtorCustomerRows([{customer:'Example',closing:5021}],[
        entry('v1','Debit Note Insu',-2098500,'RTO Registration','101'),
        entry('v2','Debit Note Insu',-1514000,'Insurer','53'),
        entry('v3','Sales',-18740400,'Motorcycle Sales','28'),
        entry('r1','Receipt',21855000,'Bank','164'),
        entry('j1','Journal',1000000,'Discount Allowed','42'),
        entry('j1','Journal',1000000,'Another ledger','42'),
    ]);
    assert.equal(row.rto,2098500);
    assert.equal(row.insurance,1514000);
    assert.equal(row.adjustments,1000000);
    assert.equal(row.balance,502100);
    assert.equal(row.remarks.length,2);
    assert.equal(row.remarks[0].number,'101');
    assert.match(row.remarks[0].reason,/RTO/);
    assert.match(row.remarks[1].reason,/Journal included/);
});

test('legacy warranty, RSA and service ledgers reconcile the customer closing balance', () => {
    const entries = [
        ['v1','Sales',-16688300,'Motorcycle Sales'],
        ['v2','Sales',-1495800,'Accessories Sales'],
        ['v3','Sales Gear',-254000,'Gear Sales'],
        ['v4','Debit Note RTO',-2099700,'RTO Registration'],
        ['v5','Debit Note Insu',-1514000,'Insurer'],
        ['v6','Sales EW & RSA',-439800,'Extanded Warrenty'],
        ['v6','Sales EW & RSA',-439800,'Road Side Assistance'],
        ['v7','Sales Services Charges',-109800,'Other Services Charges'],
        ['v7','Sales Services Charges',-109800,'Output CGST 9%'],
        ['v8','Receipt',22601400,'Bank'],
    ].map(([voucher,voucher_type,paise,counterpart]) => ({customer:'Example',voucher,voucher_type,paise,counterpart}));
    const [row] = debtorCustomerRows([{customer:'Example',closing:0}],entries);
    assert.equal(row.ewRsa,439800);
    assert.equal(row.otherServices,109800);
    assert.equal(row.total,22601400);
    assert.equal(row.balance,0);
    assert.equal(row.unmapped,0);
});

test('credit notes reduce charges and customer refunds reduce net receipts', () => {
    const entries = [
        ['v1','Sales',-27190400,'Motorcycle Sales'],
        ['v2','Sales Services Charges',-182700,'Other Services Charges'],
        ['v3','Credit Note',172700,'Other Services Charges'],
        ['v4','Receipt',27363100,'HDFC BANK A/C'],
        ['v5','Payment',-172700,'HDFC BANK A/C'],
    ].map(([voucher,voucher_type,paise,counterpart]) => ({customer:'Example',voucher,voucher_type,paise,counterpart}));
    const [row] = debtorCustomerRows([{customer:'Example',closing:-100}],entries);
    assert.equal(row.otherServices,10000);
    assert.equal(row.total,27200400);
    assert.equal(row.receipt,27190400);
    assert.equal(row.balance,-10000);
    assert.equal(row.closing,-10000);
    assert.equal(row.unmapped,0);
});
