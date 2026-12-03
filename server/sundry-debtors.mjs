export const debtorChargeColumns = ['vehicle','gma','gear','ewRsa','rto','insurance','otherServices'];

function chargeCategory(ledger) {
    if (/^(?:motorcycle|vehicle)\s+sales$/i.test(ledger)) return 'vehicle';
    if (/^(?:accessories|gma)\s+sales$/i.test(ledger)) return 'gma';
    if (/^gear\s+sales$/i.test(ledger)) return 'gear';
    if (/^(?:ew\s*(?:\/|&)\s*rsa(?:\s|$)|ext[ea]nded\s+warr[ae]nty$|road\s*side\s+assistance$)/i.test(ledger)) return 'ewRsa';
    if (/^rto(?:\s|$)/i.test(ledger)) return 'rto';
    if (/^insurance$|\bgeneral\s+insurance\b|^go\s+digit\s+insurance\b/i.test(ledger)) return 'insurance';
    if (/^(?:other\s+services?\s+charges|labour\s+sales|spares\s+sales|amc\s+sales)$/i.test(ledger)) return 'otherServices';
    return '';
}

function voucherChargeCategory(type) {
    if (/^(?:debit|credit)\s+note\s+insu/i.test(type)) return 'insurance';
    if (/^(?:debit|credit)\s+note\s+rto/i.test(type)) return 'rto';
    if (/^(?:debit|credit)\s+note\s+ew\s*\/\s*rsa/i.test(type)) return 'ewRsa';
    return '';
}

const categoryNames = {vehicle:'Vehicle',gma:'GMA',gear:'Gear',ewRsa:'EW/RSA',rto:'RTO',insurance:'Insurance',otherServices:'Other Services'};

export function debtorCustomerRows(ledgers, entries) {
    const vouchers = new Map();
    for (const entry of entries) {
        const key = JSON.stringify([entry.customer,entry.voucher]);
        if (!vouchers.has(key)) vouchers.set(key,{...entry,categories:new Set()});
        const category = chargeCategory(String(entry.counterpart || '').trim());
        if (category) vouchers.get(key).categories.add(category);
    }

    const customers = new Map(ledgers.map(row => [row.customer,{
        ...row, charges:Object.fromEntries(debtorChargeColumns.map(column => [column,0])),receipt:0,
        adjustments:Math.round(Number(row.opening || 0) * 100),unmapped:0,remarks:[],
    }]));
    for (const row of customers.values()) {
        if (row.adjustments) row.remarks.push({type:'Opening balance',amount:row.adjustments,reason:'Included in Adjustments'});
    }
    for (const voucher of vouchers.values()) {
        const row = customers.get(voucher.customer);
        if (!row) continue;
        const amount = Number(voucher.paise);
        const type = String(voucher.voucher_type || '').trim();
        const parent = String(voucher.voucher_parent || '').trim();
        if (/^(?:receipt|payment)(?:\b|_)/i.test(type) || /^(?:receipt|payment)$/i.test(parent)) {
            row.receipt += amount;
            continue;
        }
        const remark = {type:type || 'Unknown voucher type',number:voucher.voucher_number || '',date:voucher.voucher_date || '',amount};
        if (/^journal(?:\b|_)/i.test(type) || /^journal$/i.test(parent)) {
            row.adjustments += amount;
            if (amount) row.remarks.push({...remark,reason:'Journal included in Adjustments'});
            continue;
        }
        const fallback = voucherChargeCategory(type);
        // The actual ledger wins when the voucher was entered under the wrong type.
        if (!voucher.categories.size && fallback) voucher.categories.add(fallback);
        if (voucher.categories.size === 1) {
            const [category] = voucher.categories;
            row.charges[category] -= amount;
            if (amount && fallback && fallback !== category) row.remarks.push({...remark,reason:'Classified as ' + categoryNames[category] + ' by ledger'});
        } else if (amount) {
            // Keep the real signed posting in total balance while leaving category allocation explicit.
            row.adjustments += amount;
            row.unmapped++;
            row.remarks.push({...remark,reason:voucher.categories.size ? 'Mixed charge categories; unallocated in Adjustments' : 'Unclassified; included in Adjustments'});
        }
    }

    return [...customers.values()].map(row => {
        const total = Object.values(row.charges).reduce((sum,charge) => sum + charge,0);
        const balance = row.receipt - total + row.adjustments;
        const closing = row.closing == null ? null : Math.round(Number(row.closing) * 100);
        return {customer:row.customer,...row.charges,total,receipt:row.receipt,adjustments:row.adjustments,balance,closing,unmapped:row.unmapped,remarks:row.remarks};
    }).filter(row => row.total || row.receipt || row.adjustments || row.closing || row.remarks.length || debtorChargeColumns.some(column => row[column]));
}
