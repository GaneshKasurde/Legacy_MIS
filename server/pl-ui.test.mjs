import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

test('Overall sales trends skip empty months per category and preserve a real zero profit margin', () => {
  const canvases = {};
  const chartData = {};
  const context = vm.createContext({ document: {
    getElementById(id) {
      return canvases[id] ||= {
        getContext: () => id,
        classList: { toggle() {} },
        after(element) { this.nextElementSibling = element; },
      };
    },
    createElement: () => ({ classList: { contains: () => true } }),
  }, Chart: function(id, options) {
    chartData[id] = JSON.parse(JSON.stringify(options.data));
    this.destroy = () => { delete chartData[id]; };
  } });
  vm.runInContext(html.slice(html.indexOf('let _overallCharts'), html.indexOf('let _forecastChart')), context);
  context.renderSalesOverallTrends({ labels: ['Sep-26', 'Oct-26', 'Nov-26'], vehicles: [0, 20, 5],
    accessories: [0, 0, 4], welcome_kit: [0, 0, 0], profit: [0, 0, -5], profit_available: [false, true, true] });
  assert.deepEqual(chartData.overallVehicleChart.labels, ['Oct-26', 'Nov-26']);
  assert.deepEqual(chartData.overallAccessoryChart.labels, ['Nov-26']);
  assert.deepEqual(chartData.overallProfitChart.datasets[0].data, [0, -5]);
  assert.equal(chartData.overallWelcomeKitChart, undefined);
  assert.match(canvases.overallWelcomeKitChart.nextElementSibling.textContent, /No sales/);
  context.renderSalesOverallTrends({ labels: [] });
  assert.equal(chartData.overallVehicleChart, undefined);
});

const html = fs.readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');

test('shared reporting picker applies saved bounds, fiscal presets and custom validation', async () => {
  const nodes = new Map();
  const loads = [];
  const element = () => ({
    value:'', dataset:{}, attributes:{}, focus() { this.focused = true; },
    setAttribute(name, value) { this.attributes[name] = value; },
    replaceChildren(...options) { this.options = options; this.value = options[0]?.value || ''; },
    classList:{ toggle() {} },
  });
  const elementFor = key => {
    if (!nodes.has(key)) nodes.set(key, element());
    return nodes.get(key);
  };
  const context = vm.createContext({
    document: {
      getElementById:elementFor,
      querySelector(selector) {
        const node = elementFor(selector);
        node.querySelector = child => elementFor(selector + ' ' + child);
        node.querySelectorAll = () => ['latest','last-three','financial-year','custom'].map(preset => {
          const button = elementFor(selector + ' ' + preset);
          button.dataset.preset = preset;
          return button;
        });
        return node;
      },
    },
    Option:function(label, value) { this.label = label; this.value = value; },
    async fetch(url) {
      assert.equal(url,'/api/reporting-periods');
      return {ok:true,json:async () => ({from:'2025-12-12',to:'2026-03-15',latestSalesMonth:'2026-02',latestVoucherMonth:'2026-03'})};
    },
  });
  vm.runInContext(html.slice(html.indexOf('const reportMonthPattern'), html.indexOf('function renderDashboardMetricCards')), context);
  vm.runInContext(html.slice(html.indexOf('function salesMonthEnd('), html.indexOf('let _sdHeroChart')), context);
  context.reportPeriodLoad = id => loads.push(id);

  await context.prepareReportPeriod('sales');
  await context.prepareReportPeriod('dashboard');
  await context.prepareReportPeriod('mindmap');
  const activePeriod = (id, defaults) => ({...context.reportPeriodDates(id, defaults)});
  assert.deepEqual(activePeriod('sales'),{from:null,to:null});
  assert.deepEqual(activePeriod('mindmap',true),{from:'2026-01-01',to:'2026-02-28'});
  const sales = context.mountReportPeriod('sales');
  const dashboard = context.mountReportPeriod('dashboard');
  sales.buttons[1].onclick();
  dashboard.buttons[0].onclick();
  assert.deepEqual(activePeriod('sales'),{from:'2025-12-12',to:'2026-02-28'});
  assert.deepEqual(activePeriod('dashboard'),{from:'2026-03-01',to:'2026-03-15'});
  assert.equal(context.salesPeriodLabel(),'Dec 2025 – Feb 2026');
  assert.deepEqual(Array.from(context.reportPresetRange('financial-year',
    ['2025-12','2026-01','2026-02','2026-03','2026-04'],'2026-02','2026-03')),['2025-12','2026-03']);

  sales.buttons[3].onclick();
  assert.equal(sales.start.focused,true);
  sales.start.value = '2026-03';
  sales.end.value = '2026-01';
  sales.fields.onsubmit({preventDefault() {}});
  assert.match(sales.status.textContent,/on or before/);
  assert.deepEqual(loads,['sales','dashboard']);
  sales.end.value = '2026-03';
  sales.fields.onsubmit({preventDefault() {}});
  assert.deepEqual(activePeriod('sales'),{from:'2026-03-01',to:'2026-03-15'});
  assert.equal(context.salesPeriodLabel(),'Mar 2026');
  assert.deepEqual(loads,['sales','dashboard','sales']);
  assert.equal(context.salesMonthEnd('2024-02'),'2024-02-29');

  for (const id of ['review','dashboard','items','sales','expenses','pl','arap','workshop','booking','mindmap']) {
    assert.ok(html.includes('data-report-period="' + id + '"'),id);
  }
});

test('dashboard Top 5 uses exact Profitability GP and margin for the same period', async () => {
  const grid = { innerHTML: '' };
  const urls = [];
  const vehicles = [{name:'CLASSIC 350 STEALTH BLACK A5', sales_val:2976849.30, sales_qty:16}, {name:'Unmatched',sales_val:100,sales_qty:1}];
  const context = vm.createContext({ document:{getElementById:()=>grid}, _dashTopItemsRequest:1,
    sdIsAiIllustration:()=>false, fetch:async url=>{ urls.push(url); return {json:async()=>url.includes('items/summary') ? {data:[{name:vehicles[0].name,gp:158230.30,gp_pct:5.32, purch_val:2818619, purch_qty:16, balance_qty:5},{name:'Unmatched',gp:0,gp_pct:null}]} : {mappings:{}}}; } });
  vm.runInContext(html.slice(html.indexOf('function dashRenderTopFiveImages('),html.indexOf('function renderTopChart(')),context);
  await context.dashRenderTopFiveImages(vehicles,'2026-10-01','2026-10-31',1);
  assert.match(grid.innerHTML,/1,58,230\.30/);
  assert.match(grid.innerHTML,/5\.32%/);
  assert.match(grid.innerHTML,/sd-topfive-margin">—</);
  assert.ok(urls.some(url=>url.includes('from=2026-10-01&to=2026-10-31')));
  grid.innerHTML='new period';
  await context.dashRenderTopFiveImages(vehicles,'2026-10-01','2026-10-31',0);
  assert.equal(grid.innerHTML,'new period');
});
test('P&L summary and detailed view display the same gross profit including direct expenses', () => {
  const elements = new Map();
  const getElementById = id => {
    if (!elements.has(id)) elements.set(id, { innerHTML: '', dataset: {} });
    return elements.get(id);
  };
  const context = vm.createContext({ document: { getElementById }, getMSValues: () => [], esc: String,
    plFmt: n => Number(n).toFixed(2), _plExp: {}, _plSubData: {}, _plLabels: [], _plData: [] });
  vm.runInContext(html.slice(html.indexOf('function plRenderSummary('), html.indexOf('function openPlGroupSlide(')), context);
  vm.runInContext(html.slice(html.indexOf('function renderPL('), html.indexOf('function plToggleSec(')), context);
  context.report = { labels: ['Jan-26'], data: [{ sales: 1000, direct_income: 100, purchases: 400,
    opening_stock: 200, closing_stock: -300, direct_expenses: 50, indirect_income: 40,
    indirect_expenses: 120, depreciation: 0, interest: 20, gross_profit: 750,
    ebitda: 690, ebit: 690, pbt: 670, net_profit: 670, tax: 0, pat: 670 }] };
  vm.runInContext('plRenderSummary(report); renderPL(report)', context);
  assert.match(getElementById('plSummaryCards').innerHTML, /Direct Expenses/);
  assert.match(getElementById('plSummaryGP').innerHTML, /670\.00/);
  const body = getElementById('plBody').innerHTML;
  const grossRow = body.slice(body.indexOf('>Gross Profit<'), body.indexOf('</tr>', body.indexOf('>Gross Profit<')));
  assert.match(grossRow, /750\.00/);
  assert.doesNotMatch(grossRow, /800\.00/);
});
test('Detailed P&L opens Finance Cost under Indirect Expenses with the selected months', () => {
  const elements = new Map();
  const getElementById = id => {
    if (!elements.has(id)) elements.set(id, { innerHTML: '', dataset: {} });
    return elements.get(id);
  };
  const labels = ['Oct-26', 'Nov-26'];
  const data = [{ indirect_expenses: 900, interest: 40, pbt: 500 }, { indirect_expenses: 800, interest: 0, pbt: 400 }];
  const body = getElementById('plBody');
  const context = vm.createContext({ document: { getElementById }, getMSValues: () => context.months, esc: String,
    plFmt: n => Number(n || 0).toFixed(2), _plExp: { sec_indirect_expenses: true }, _plLabels: labels, _plData: data,
    _lastFrom: '2026-10-01', _lastTo: '2026-11-30', months: ['0'],
    _plSubData: { indirect_expenses: { labels, rows: [{ ledger: 'Funding interest', parent: 'Finance Cost', is_finance: true, amounts: [40, 0] }] } } });
  vm.runInContext(html.slice(html.indexOf('function renderPL('), html.indexOf('/* ===== STOCK UPLOAD')), context);
  vm.runInContext('renderPL({ labels: _plLabels, data: _plData })', context);
  assert.match(body.innerHTML, /data-pl-sec="indirect_expenses"[^>]*>[^]*?<\/tr><tr[^>]+data-pl-parent="indirect_expenses" data-pl-subgroup="finance_cost"/);
  assert.doesNotMatch(body.innerHTML, /Funding interest/);
  context.plToggleIEGroup('finance_cost');
  assert.match(body.innerHTML, /data-pl-parent="indirect_finance_cost"[^>]*><td[^>]*>Funding interest<\/td><td>40\.00<\/td>/);
  assert.match(body.innerHTML, /data-pl-sec="indirect_expenses"[^>]*>[^]*?<td>860\.00<\/td>/);
  assert.match(body.innerHTML, />EBT<\/span><\/td><td[^>]*>500\.00<\/td>/);
  context.months = ['1'];
  vm.runInContext('renderPL({ labels: _plLabels, data: _plData })', context);
  assert.match(body.innerHTML, /data-pl-parent="indirect_finance_cost"[^>]*><td[^>]*>No finance cost activity in the selected months\./);
  assert.doesNotMatch(body.innerHTML, /Funding interest/);
});
test('frontend scripts remain valid JavaScript', () => {
  for (const [, script] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    if (script.trim()) new vm.Script(script);
  }
});

test('theme rules keep dashboard metrics, charts, and scan logs legible in both modes', () => {
  assert.match(html, /\[data-theme="light"\] #page-dashboard #dashCards \.dash-card/);
  assert.match(html, /\[data-theme="light"\] #page-dashboard #dashCards \.dash-card \.value/);
  assert.match(html, /html:not\(\[data-theme="light"\]\) \.scan-log/);
  assert.match(html, /function applyChartTheme\(\)/);
  assert.match(html, /chart\.update\('none'\)/);
});

test('light mode reverses legacy booking panels and table text instead of inheriting dark styles', () => {
  assert.match(html, /\[data-theme="light"\] \.bk-monthwise/);
  assert.match(html, /\[data-theme="light"\] \.bk-monthwise \.bk-call-table td/);
  assert.match(html, /\[data-theme="light"\] table td/);
  assert.match(html, /\[data-theme="light"\] tbody tr:hover/);
  assert.match(html, /Chart\.defaults\.plugins\.tooltip\.backgroundColor/);
});

test('light theme provides the showroom workspace layout without changing the dark mode contract', () => {
  assert.match(html, /Soft showroom workspace/);
  assert.match(html, /\[data-theme="light"\] \.sidebar \{ width:220px/);
  assert.match(html, /\[data-theme="light"\] \.menu-item\.active \{ background:#151515/);
  assert.match(html, /\[data-theme="light"\] \.stat-card,[\s\S]*?border-radius:22px/);
  assert.match(html, /@media\(max-width:700px\) \{[\s\S]*?\.mobile-bottom-nav/);
});

test('new workspace design opens in light mode once and preserves later theme choices', () => {
  assert.match(html, /const designVersion = 'showroom-workspace-v1'/);
  assert.match(html, /localStorage\.setItem\('theme', saved\)/);
  assert.match(html, /document\.documentElement\.setAttribute\('data-theme', dark \? 'dark' : 'light'\)/);
  assert.match(html, /let isDark = html\.getAttribute\('data-theme'\) === 'dark'/);
});

test('dark theme uses the same showroom workspace frame instead of legacy purple styling', () => {
  assert.match(html, /The dark switch uses the exact same workspace frame as light mode/);
  assert.match(html, /\[data-theme="dark"\] \.sidebar \{ width:220px/);
  assert.match(html, /\[data-theme="dark"\] \.menu-item\.active \{ background:#FFF/);
  assert.match(html, /\[data-theme="dark"\] \.stat-card,[\s\S]*?border-radius:22px/);
  assert.match(html, /\[data-theme="dark"\] \.bk-monthwise/);
});

test('monochrome operations surfaces cover reporting, administration, workshop and upload modules', () => {
  for (const selector of ['.pl-report', '.arap-filters', '.settings-section', '.sec-card', '.fm-tree-card', '.mv-table-wrap', '.gst-file-area']) {
    assert.match(html, new RegExp('\\[data-theme="light"\\][^\\n]*' + selector.replace('.', '\\.')));
    assert.match(html, new RegExp('\\[data-theme="dark"\\][^\\n]*' + selector.replace('.', '\\.')));
  }
  assert.match(html, /Legacy components are listed here so no page can retain its former/);
});

test('item totals, direct income, and P&L summary retain contrast and usable sizing in both themes', () => {
  assert.match(html, /\[data-theme="light"\] #page-items \.report-stats \.s/);
  assert.match(html, /\[data-theme="dark"\] #page-items \.report-stats \.s/);
  assert.match(html, /\[data-theme="dark"\] #salesDirectTable tbody tr:last-child td/);
  assert.match(html, /\.pl-statement \{ max-width:1320px/);
  assert.match(html, /directIncome:\{label:'Direct Income',amount:directIncome,rows:fmRows\(detail\.sections&&detail\.sections\.direct_income\)/);
});

test('reporting pages keep purchase warnings, workshop cards, sales model comparison, and sidebar controls usable', () => {
  assert.match(html, /\.purchase-unavailable \{ display:block;[\s\S]*?color:#D92D20!important/);
  assert.match(html, /sd-sales-primary-grid/);
  assert.doesNotMatch(html, />Vehicle Sales Trend</);
  assert.match(html, /purchases:\{label:'Purchases',amount:purchases,rows:fmRows\(detail\.sections&&detail\.sections\.purchases\)/);
  assert.match(html, /#page-income-statement \.pl-report \{ width:100%; max-width:none/);
  assert.match(html, /\[data-theme="light"\] #page-workshop #wsKpiCards \.dash-card/);
  assert.match(html, /setSidebarCollapsed\(localStorage\.getItem\('sidebarCollapsed'\) === '1'\)/);
  assert.match(html, /backdrop-filter:blur\(18px\)/);
});

test('dark dashboard uses the showroom backdrop and the sales page keeps its model comparison layout', () => {
  assert.match(html, /\[data-theme="dark"\] #page-dashboard \{ position:relative/);
  assert.match(html, /#page-dashboard::before/);
  assert.match(html, /function sdArrangeSalesOverview\(\)/);
  assert.match(html, /aria-label="Collapse navigation"/);
});

test('workshop statement hides zero-only periods and shows its commission source', () => {
  assert.match(html, /Object\.entries\(row\)\.some\(\(\[key, value\]\) => key !== 'month' && Math\.abs\(Number\(value\) \|\| 0\) > 0\.004\)/);
  assert.match(html, /Commission: Tally sync/);
  assert.match(html, /commission_source/);
  assert.doesNotMatch(html, /row\('Spare Parts Purchases 5%'/);
});

test('Workshop defaults to complete uploaded stock months in the Indian financial year', () => {
  const source = html.slice(html.indexOf('function wsUploadedFinancialYearMonths('), html.indexOf('function wsSetTab('));
  const select = new Function(source + '; return wsUploadedFinancialYearMonths;')();
  const rows = [
    {month_date:'2026-03-01',opening_value:20,closing_value:40},
    {month_date:'2026-04-01',opening_value:0,closing_value:40},
    {month_date:'2026-05-01',opening_value:40,closing_value:null},
    {month_date:'2027-04-01',opening_value:12,closing_value:23}
  ];
  assert.deepEqual(select(rows,new Date('2026-03-31T18:30:00Z')),['2026-04']);
  assert.deepEqual(select(rows,new Date('2026-03-31T18:29:59Z')),['2026-03']);
});

test('Workshop statement renders sales subgroups and keeps missing stock out of COGS and net', () => {
  const body = {innerHTML:''};
  const source = html.slice(html.indexOf('function fmtWsAmount('), html.indexOf('function destroyWsChart('));
  const render = new Function('document','fmtAmt','esc',source+'; return renderWsMonthlySummary;')(
    {getElementById:id=>id==='wsMonthlyBody'?body:null}, value=>Number(value).toFixed(2), String
  );
  render([{month:'2026-04',sales:650,labour_sales:100,spares_sales:200,workshop_sales:300,commission:50,opening_stock:0,closing_stock:0},
    {month:'2026-05',sales:60,labour_sales:10,spares_sales:20,workshop_sales:30,opening_stock:null,closing_stock:null}], 'tally');
  assert.match(body.innerHTML, /Labour Sales<\/td><td class="r">100\.00/);
  assert.match(body.innerHTML, /Spares Sales \(combined\)<\/td><td class="r">200\.00/);
  assert.match(body.innerHTML, /Workshop Sales<\/td><td class="r">300\.00/);
  assert.match(body.innerHTML, /Total COGS<\/td><td class="r">0\.00<\/td><td class="r">—/);
  assert.match(body.innerHTML, /Net<\/td><td class="r">650\.00<\/td><td class="r">—/);
});

test('booking call list has a twenty-row viewport with sticky context rows', () => {
  assert.match(html, /bk-call-scroll \{ height:912px; overflow:auto; \}/);
  assert.match(html, /<tfoot id="bkCallTotal"><\/tfoot>/);
  assert.match(html, /\.bk-call-table thead th \{ position:sticky!important; top:0/);
  assert.match(html, /\.bk-call-table tfoot td \{ position:sticky; bottom:0/);
});
