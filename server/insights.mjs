export default function createInsightsModule(queryFn, quoteFn) {
    const q = quoteFn;
    const exclude = "a.ledger NOT LIKE '%CGST%' AND a.ledger NOT LIKE '%SGST%' AND a.ledger NOT LIKE '%IGST%' AND a.ledger NOT LIKE '%GST%'";

    function pctChange(cur, prev) {
        if (!prev || prev === 0) return null;
        return Math.round(((cur - prev) / Math.abs(prev)) * 100 * 10) / 10;
    }

    function fmtAmt(n) {
        if (Math.abs(n) >= 10000000) return '\u20B9' + (n / 10000000).toFixed(1) + ' Cr';
        if (Math.abs(n) >= 100000) return '\u20B9' + (n / 100000).toFixed(1) + ' L';
        if (Math.abs(n) >= 1000) return '\u20B9' + (n / 1000).toFixed(1) + 'K';
        return '\u20B9' + n.toFixed(0);
    }

    function prevPeriod(from, to) {
        let fd = new Date(from), td = new Date(to);
        let dur = Math.round((td - fd) / 86400000);
        let pf = new Date(fd); pf.setDate(pf.getDate() - dur - 1);
        let pt = new Date(fd); pt.setDate(pt.getDate() - 1);
        return { from: pf.toISOString().slice(0, 10), to: pt.toISOString().slice(0, 10) };
    }

    async function dashboardInsights(from, to) {
        let insights = [];
        let dw = `v.date >= ${q(from)} AND v.date <= ${q(to)}`;
        let pp = prevPeriod(from, to);
        let pdw = `v.date >= ${q(pp.from)} AND v.date <= ${q(pp.to)}`;

        let salesR = await queryFn(`SELECT ROUND(SUM(a.amount),2) v FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE v.voucher_type LIKE 'Sales%' AND a.amount>0 AND ${exclude} AND ${dw}`);
        let sales = +(salesR.data[0]?.v || 0);
        let prevSalesR = await queryFn(`SELECT ROUND(SUM(a.amount),2) v FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE v.voucher_type LIKE 'Sales%' AND a.amount>0 AND ${exclude} AND ${pdw}`);
        let prevSales = +(prevSalesR.data[0]?.v || 0);

        let gpR = await queryFn(`SELECT ROUND(SUM(a.amount),2) v FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (v.voucher_type LIKE 'Sales%' OR v.voucher_type='Credit Note') AND ${exclude} AND ${dw}`);
        let gp = +(gpR.data[0]?.v || 0);
        let gpPct = sales > 0 ? Math.round((gp / sales) * 1000) / 10 : 0;
        let prevGpR = await queryFn(`SELECT ROUND(SUM(a.amount),2) v FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (v.voucher_type LIKE 'Sales%' OR v.voucher_type='Credit Note') AND ${exclude} AND ${pdw}`);
        let prevGp = +(prevGpR.data[0]?.v || 0);
        let prevGpPct = prevSales > 0 ? Math.round((prevGp / prevSales) * 1000) / 10 : 0;

        let sc = pctChange(sales, prevSales);
        if (sc !== null) {
            if (sc > 5) insights.push({ type: 'success', icon: '\u2191', title: 'Sales Growing', description: `Sales up ${Math.abs(sc)}% vs previous period (${fmtAmt(sales)})` });
            else if (sc < -5) insights.push({ type: 'warning', icon: '\u2193', title: 'Sales Declining', description: `Sales down ${Math.abs(sc)}% vs previous period (${fmtAmt(sales)})` });
            else insights.push({ type: 'info', icon: '\u2192', title: 'Sales Stable', description: `Sales at ${fmtAmt(sales)}, flat vs previous period` });
        } else if (sales > 0) {
            insights.push({ type: 'info', icon: '\u2192', title: 'Sales', description: `Total sales: ${fmtAmt(sales)}` });
        }

        if (gpPct > 0) {
            let gc = pctChange(gpPct, prevGpPct);
            if (gpPct < 10) insights.push({ type: 'warning', icon: '\u26A0', title: 'Low Margin', description: `Gross profit margin at ${gpPct}% \u2014 review pricing or costs` });
            else if (gc !== null && gc > 3) insights.push({ type: 'success', icon: '\u2191', title: 'Margin Improved', description: `GP margin improved to ${gpPct}% (+${gc.toFixed(1)}pp)` });
            else insights.push({ type: 'info', icon: '\u2713', title: 'Healthy Margin', description: `Gross profit margin: ${gpPct}% (${fmtAmt(gp)})` });
        }

        let expR = await queryFn(`SELECT CASE WHEN l.parent IN ('Shop 11','Shop 12','Shop 13','Workshop Rent','Rent Expense') THEN 'Rent Expenses' ELSE l.parent END AS grp, ROUND(-SUM(a.amount),2) amt FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent IN ('Indirect Expenses','Other Expenses','Office Expense','Rent Expense','Showroom Expenses','Workshop Expense','Electricity Expenses','Bank Charges','Finance Cost','Professional Fees','Salary A/c','Transport Charges','Shop 11','Shop 12','Shop 13','Workshop Rent') AND ${exclude} AND ${dw} GROUP BY grp ORDER BY amt DESC LIMIT 1`);
        if (expR.data.length) insights.push({ type: 'info', icon: '\u2716', title: 'Top Expense', description: `${expR.data[0].grp} is largest at ${fmtAmt(expR.data[0].amt)}` });

        let voucherR = await queryFn(`SELECT COUNT(*) cnt FROM trn_voucher v WHERE ${dw}`);
        if (voucherR.data.length) insights.push({ type: 'info', icon: '\u2630', title: 'Transactions', description: `${(+voucherR.data[0].cnt).toLocaleString('en-IN')} vouchers in this period` });

        return insights;
    }

    async function itemsInsights(from, to) {
        let insights = [];
        let dw = `v.date >= ${q(from)} AND v.date <= ${q(to)}`;

        let negGpR = await queryFn(`SELECT i.item, ROUND(SUM(CASE WHEN v.voucher_type IN ('Sales','Sales Gear') THEN i.amount ELSE 0 END),2) sv, ROUND(SUM(CASE WHEN v.voucher_type='Purchase' THEN ABS(i.amount) ELSE 0 END),2) pv FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid WHERE ${dw} AND v.voucher_type IN ('Sales','Sales Gear','Purchase') GROUP BY i.item HAVING sv > 0 AND pv > sv`);
        if (negGpR.data.length > 0) {
            let names = negGpR.data.slice(0, 2).map(r => r.item).join(', ');
            insights.push({ type: 'warning', icon: '\u26A0', title: 'Negative GP Items', description: `${negGpR.data.length} item(s) selling below cost: ${names}${negGpR.data.length > 2 ? '...' : ''}` });
        }

        let topR = await queryFn(`SELECT i.item, ROUND(SUM(CASE WHEN v.voucher_type IN ('Sales','Sales Gear') THEN i.amount ELSE 0 END),2) val FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid WHERE ${dw} AND v.voucher_type IN ('Sales','Sales Gear') GROUP BY i.item ORDER BY val DESC LIMIT 1`);
        let totalR = await queryFn(`SELECT ROUND(SUM(CASE WHEN v.voucher_type IN ('Sales','Sales Gear') THEN i.amount ELSE 0 END),2) val FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid WHERE ${dw}`);
        if (topR.data.length && totalR.data.length) {
            let total = +(totalR.data[0]?.val || 0);
            let top = +(topR.data[0]?.val || 0);
            let pct = total > 0 ? Math.round((top / total) * 100) : 0;
            if (pct > 40) insights.push({ type: 'warning', icon: '\u25CF', title: 'Revenue Concentration', description: `${topR.data[0].item} contributes ${pct}% of total sales revenue` });
            else insights.push({ type: 'success', icon: '\u2713', title: 'Balanced Revenue', description: `Top item: ${topR.data[0].item} at ${pct}% of revenue` });
        }

        let itemsR = await queryFn(`SELECT COUNT(DISTINCT i.item) cnt FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid WHERE ${dw} AND v.voucher_type IN ('Sales','Sales Gear')`);
        if (itemsR.data.length) insights.push({ type: 'info', icon: '\u2302', title: 'Active Items', description: `${itemsR.data[0].cnt} unique items sold in this period` });

        return insights;
    }

    async function salesInsights(from, to) {
        let insights = [];
        let dw = `v.date >= ${q(from)} AND v.date <= ${q(to)}`;

        let bestR = await queryFn(`SELECT i.item, SUM(CASE WHEN v.voucher_type IN ('Sales','Sales Gear') THEN ABS(i.quantity) ELSE 0 END) units, ROUND(SUM(CASE WHEN v.voucher_type IN ('Sales','Sales Gear') THEN i.amount ELSE 0 END),2) val FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid JOIN mst_stock_item s ON s.name=i.item LEFT JOIN mst_stock_group sg ON s.parent=sg.name WHERE (sg.parent='Vehicles' OR sg.name='Vehicles') AND ${dw} GROUP BY i.item ORDER BY units DESC LIMIT 1`);
        if (bestR.data.length) insights.push({ type: 'success', icon: '\u2605', title: 'Best Seller', description: `${bestR.data[0].item}: ${bestR.data[0].units} units (${fmtAmt(bestR.data[0].val)})` });

        let top3R = await queryFn(`SELECT i.item, ROUND(SUM(CASE WHEN v.voucher_type IN ('Sales','Sales Gear') THEN i.amount ELSE 0 END),2) val FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid JOIN mst_stock_item s ON s.name=i.item LEFT JOIN mst_stock_group sg ON s.parent=sg.name WHERE (sg.parent='Vehicles' OR sg.name='Vehicles') AND ${dw} GROUP BY i.item ORDER BY val DESC LIMIT 3`);
        let totalR = await queryFn(`SELECT ROUND(SUM(CASE WHEN v.voucher_type IN ('Sales','Sales Gear') THEN i.amount ELSE 0 END),2) val FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid JOIN mst_stock_item s ON s.name=i.item LEFT JOIN mst_stock_group sg ON s.parent=sg.name WHERE (sg.parent='Vehicles' OR sg.name='Vehicles') AND ${dw}`);
        if (top3R.data.length && totalR.data.length) {
            let total = +(totalR.data[0]?.val || 0);
            let top3 = top3R.data.reduce((s, r) => s + +(r.val || 0), 0);
            let pct = total > 0 ? Math.round((top3 / total) * 100) : 0;
            if (pct > 70) insights.push({ type: 'warning', icon: '\u26A0', title: 'Concentrated Revenue', description: `Top 3 models account for ${pct}% of vehicle revenue` });
            else insights.push({ type: 'success', icon: '\u2713', title: 'Diversified Revenue', description: `Top 3 models: ${pct}% of vehicle revenue` });
        }

        let accR = await queryFn(`SELECT ROUND(SUM(CASE WHEN v.voucher_type IN ('Sales','Sales Gear') THEN i.amount ELSE 0 END),2) val FROM trn_inventory i JOIN trn_voucher v ON v.guid=i.guid JOIN mst_stock_item s ON s.name=i.item LEFT JOIN mst_stock_group sg ON s.parent=sg.name WHERE (sg.parent='Accessories' OR sg.name='Accessories') AND ${dw}`);
        let accSales = +(accR.data[0]?.val || 0);
        let vehSales = totalR?.data?.length ? +(totalR.data[0]?.val || 0) : 0;
        if (accSales > 0 && vehSales > 0) {
            let ratio = Math.round((accSales / vehSales) * 100);
            insights.push({ type: 'info', icon: '\u2699', title: 'Accessory Ratio', description: `Accessories at ${ratio}% of vehicle sales (${fmtAmt(accSales)})` });
        }

        return insights;
    }

    async function expensesInsights(from, to) {
        let insights = [];
        let dw = `v.date >= ${q(from)} AND v.date <= ${q(to)}`;
        let grpMap = "CASE WHEN l.parent IN ('Shop 11','Shop 12','Shop 13','Workshop Rent','Rent Expense') THEN 'Rent Expenses' WHEN l.parent='Purchase Accounts' THEN 'Purchase Accounts' ELSE l.parent END";

        let topR = await queryFn(`SELECT ${grpMap} AS grp, ROUND(-SUM(a.amount),2) amt FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (l.parent='Purchase Accounts' OR l.parent IN ('Indirect Expenses','Other Expenses','Office Expense','Rent Expense','Showroom Expenses','Workshop Expense','Electricity Expenses','Bank Charges','Finance Cost','Professional Fees','Salary A/c','Transport Charges','Shop 11','Shop 12','Shop 13','Workshop Rent')) AND ${exclude} AND ${dw} GROUP BY grp ORDER BY amt DESC`);
        if (topR.data.length) {
            let total = topR.data.reduce((s, r) => s + +(r.amt || 0), 0);
            let pct = total > 0 ? Math.round((+(topR.data[0].amt) / total) * 100) : 0;
            insights.push({ type: 'info', icon: '\u2716', title: 'Top Expense', description: `${topR.data[0].grp} is largest at ${fmtAmt(topR.data[0].amt)} (${pct}% of total)` });
        }

        let purchR = await queryFn(`SELECT ROUND(-SUM(a.amount),2) amt FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent='Purchase Accounts' AND ${exclude} AND ${dw}`);
        let indirR = await queryFn(`SELECT ROUND(-SUM(a.amount),2) amt FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent!='Purchase Accounts' AND l.parent IN ('Indirect Expenses','Other Expenses','Office Expense','Rent Expense','Showroom Expenses','Workshop Expense','Electricity Expenses','Bank Charges','Finance Cost','Professional Fees','Salary A/c','Transport Charges','Shop 11','Shop 12','Shop 13','Workshop Rent') AND ${exclude} AND ${dw}`);
        let pAmt = +(purchR.data[0]?.amt || 0);
        let iAmt = +(indirR.data[0]?.amt || 0);
        if (pAmt > 0 && iAmt > 0) {
            let ratio = Math.round((iAmt / pAmt) * 100);
            if (ratio > 50) insights.push({ type: 'warning', icon: '\u26A0', title: 'High Indirect Ratio', description: `Indirect expenses at ${ratio}% of purchase value \u2014 review overhead` });
            else insights.push({ type: 'success', icon: '\u2713', title: 'Lean Operations', description: `Indirect expenses at ${ratio}% of purchase value` });
        }

        let ledR = await queryFn(`SELECT COUNT(DISTINCT a.ledger) cnt FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (l.parent='Purchase Accounts' OR l.parent IN ('Indirect Expenses','Other Expenses','Office Expense','Rent Expense','Showroom Expenses','Workshop Expense','Electricity Expenses','Bank Charges','Finance Cost','Professional Fees','Salary A/c','Transport Charges','Shop 11','Shop 12','Shop 13','Workshop Rent')) AND ${exclude} AND ${dw}`);
        if (ledR.data.length) insights.push({ type: 'info', icon: '\u2302', title: 'Active Ledgers', description: `${ledR.data[0].cnt} expense ledgers active in this period` });

        return insights;
    }

    async function plInsights(from, to) {
        let insights = [];
        let dw = `v.date >= ${q(from)} AND v.date <= ${q(to)}`;

        let salesR = await queryFn(`SELECT ROUND(SUM(a.amount),2) v FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE v.voucher_type LIKE 'Sales%' AND a.amount>0 AND ${exclude} AND ${dw}`);
        let sales = +(salesR.data[0]?.v || 0);
        let gpR = await queryFn(`SELECT ROUND(SUM(a.amount),2) v FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE (v.voucher_type LIKE 'Sales%' OR v.voucher_type='Credit Note') AND ${exclude} AND ${dw}`);
        let gp = +(gpR.data[0]?.v || 0);
        let indirR = await queryFn(`SELECT ROUND(-SUM(a.amount),2) v FROM trn_accounting a JOIN trn_voucher v ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.parent IN ('Indirect Expenses','Other Expenses','Office Expense','Rent Expense','Showroom Expenses','Workshop Expense','Electricity Expenses','Bank Charges','Finance Cost','Professional Fees','Salary A/c','Transport Charges','Shop 11','Shop 12','Shop 13','Workshop Rent') AND ${exclude} AND ${dw}`);
        let indirect = +(indirR.data[0]?.v || 0);
        let np = gp - indirect;
        let npPct = sales > 0 ? Math.round((np / sales) * 1000) / 10 : 0;

        if (sales > 0) {
            if (npPct > 15) insights.push({ type: 'success', icon: '\u2605', title: 'Strong Profitability', description: `Net profit margin at ${npPct}% (${fmtAmt(np)})` });
            else if (npPct > 0) insights.push({ type: 'info', icon: '\u2713', title: 'Profitable', description: `Net profit margin: ${npPct}% (${fmtAmt(np)})` });
            else if (npPct > -10) insights.push({ type: 'warning', icon: '\u26A0', title: 'Low Profitability', description: `Net profit margin at ${npPct}% (${fmtAmt(np)})` });
            else insights.push({ type: 'error', icon: '\u2716', title: 'Loss Making', description: `Net loss of ${fmtAmt(Math.abs(np))} (${npPct}%)` });
        }

        if (sales > 0) {
            let ratio = Math.round((indirect / sales) * 100);
            if (ratio > 30) insights.push({ type: 'warning', icon: '\u26A0', title: 'High Overhead', description: `Indirect expenses at ${ratio}% of sales \u2014 targets should be under 25%` });
        }

        return insights;
    }

    async function reviewInsights() {
        let insights = [];
        let countR = await queryFn(`SELECT COUNT(*) cnt FROM trn_voucher`);
        if (countR.data.length) insights.push({ type: 'info', icon: '\u2630', title: 'Total Vouchers', description: `${(+countR.data[0].cnt).toLocaleString('en-IN')} vouchers in database` });

        let noGstR = await queryFn(`SELECT COUNT(DISTINCT v.guid) cnt FROM trn_voucher v JOIN trn_accounting a ON v.guid=a.guid LEFT JOIN mst_ledger l ON a.ledger=l.name WHERE l.gstn IS NULL AND l.parent NOT IN ('Sales Accounts','Purchase Accounts','Duties & Taxes','Bank Accounts','Cash-in-Hand') AND v.voucher_type IN ('Sales','Purchase','GST Purchase','GST SALES')`);
        if (noGstR.data.length && +(noGstR.data[0]?.cnt || 0) > 0) insights.push({ type: 'warning', icon: '\u26A0', title: 'Missing GSTIN', description: `${noGstR.data[0].cnt} vouchers from parties without GSTIN` });

        let dupR = await queryFn(`SELECT COUNT(*) cnt FROM (SELECT voucher_number, voucher_type, COUNT(*) c FROM trn_voucher WHERE voucher_number IS NOT NULL AND voucher_number != '' GROUP BY voucher_number, voucher_type HAVING c > 1) d`);
        if (dupR.data.length && +(dupR.data[0]?.cnt || 0) > 0) insights.push({ type: 'error', icon: '\u2716', title: 'Duplicates Found', description: `${dupR.data[0].cnt} duplicate voucher numbers detected` });

        let latestR = await queryFn(`SELECT MAX(date) latest FROM trn_voucher`);
        if (latestR.data.length && latestR.data[0].latest) {
            let daysAgo = Math.round((Date.now() - new Date(latestR.data[0].latest).getTime()) / 86400000);
            if (daysAgo > 7) insights.push({ type: 'warning', icon: '\u23F0', title: 'Data Stale', description: `Last voucher dated ${daysAgo} days ago \u2014 consider re-syncing` });
            else insights.push({ type: 'success', icon: '\u2713', title: 'Fresh Data', description: `Data up to ${new Date(latestR.data[0].latest).toLocaleDateString('en-IN')}` });
        }

        return insights;
    }

    async function stockInsights() {
        let insights = [];
        let r = await queryFn(`SELECT COUNT(*) cnt, SUM(opening_value) os, SUM(closing_value) cs FROM uploaded_stock`);
        if (r.data.length && +(r.data[0]?.cnt || 0) > 0) {
            let os = +(r.data[0].os || 0), cs = +(r.data[0].cs || 0);
            let change = os > 0 ? Math.round(((cs - os) / os) * 1000) / 10 : 0;
            insights.push({ type: 'info', icon: '\u2302', title: 'Stock Coverage', description: `${r.data[0].cnt} months uploaded (${fmtAmt(os)} opening \u2192 ${fmtAmt(cs)} closing)` });
            if (change > 0) insights.push({ type: 'success', icon: '\u2191', title: 'Stock Growing', description: `Stock value up ${change}% overall` });
            else if (change < -10) insights.push({ type: 'warning', icon: '\u2193', title: 'Stock Declining', description: `Stock value down ${Math.abs(change)}% \u2014 review inventory levels` });
        }
        return insights;
    }

    async function workshopInsights() {
        let insights = [];
        try {
            let r = await queryFn(`SELECT COUNT(DISTINCT invoice_number) cnt, SUM(taxable_value) total_val, SUM(cgst_amount+sgst_amount+igst_amount+cess_amount) total_tax, SUM(CASE WHEN item_type='S' THEN taxable_value ELSE 0 END) svc, SUM(CASE WHEN item_type='G' OR item_type!='S' THEN taxable_value ELSE 0 END) parts FROM workshop_data`);
            if (r.data.length && +(r.data[0]?.cnt || 0) > 0) {
                let row = r.data[0];
                let cnt = +row.cnt || 0, total = +row.total_val || 0, tax = +row.total_tax || 0;
                let svc = +row.svc || 0, parts = +row.parts || 0;
                insights.push({ type: 'info', icon: '\u2302', title: 'Workshop Data', description: cnt + ' invoices uploaded (' + fmtAmt(total) + ' taxable value)' });
                if (svc > 0 && parts > 0) {
                    let svcPct = Math.round((svc / total) * 1000) / 10;
                    insights.push({ type: 'info', icon: '\u2699', title: 'Parts vs Services', description: 'Services: ' + fmtAmt(svc) + ' (' + svcPct + '%) | Parts: ' + fmtAmt(parts) });
                }
                if (tax > 0) insights.push({ type: 'success', icon: '\u2714', title: 'Tax Collected', description: 'Total GST + Cess: ' + fmtAmt(tax) });
                let topChannel = await queryFn(`SELECT channel, SUM(taxable_value) revenue FROM workshop_data WHERE channel != '' GROUP BY channel ORDER BY revenue DESC LIMIT 1`);
                if (topChannel.data.length) insights.push({ type: 'info', icon: '\u2601', title: 'Top Channel', description: topChannel.data[0].channel + ': ' + fmtAmt(topChannel.data[0].revenue) });
                let topPerson = await queryFn(`SELECT sales_person, SUM(taxable_value) revenue FROM workshop_data WHERE sales_person != '' GROUP BY sales_person ORDER BY revenue DESC LIMIT 1`);
                if (topPerson.data.length) insights.push({ type: 'success', icon: '\u2605', title: 'Top Sales Person', description: topPerson.data[0].sales_person + ': ' + fmtAmt(topPerson.data[0].revenue) });
                let jobs = await queryFn(`SELECT COUNT(DISTINCT job_id) j FROM workshop_data WHERE job_id != ''`);
                if (jobs.data.length && +(jobs.data[0]?.j || 0) > 0) insights.push({ type: 'info', icon: '\u2692', title: 'Job Cards', description: jobs.data[0].j + ' unique jobs completed' });
            }
        } catch (e) { /* table may not exist yet */ }
        return insights;
    }

    async function getInsights(page, from, to) {
        try {
            switch (page) {
                case 'dashboard': return await dashboardInsights(from, to);
                case 'items': return await itemsInsights(from, to);
                case 'sales': return await salesInsights(from, to);
                case 'expenses': return await expensesInsights(from, to);
                case 'income-statement': return await plInsights(from, to);
                case 'review': return await reviewInsights();
                case 'stock-upload': return await stockInsights();
                case 'workshop': return await workshopInsights();
                default: return [];
            }
        } catch (e) {
            console.error('Insights error for', page, ':', e.message);
            return [];
        }
    }

    return { getInsights };
}
