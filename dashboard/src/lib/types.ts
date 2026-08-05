export interface DashboardResponse {
  opening_stock: number;
  sales: number;
  purchases: number;
  closing_stock: number;
  direct_income: number;
  gross_profit: number;
  uploaded_opening: number | null;
  uploaded_closing: number | null;
}

export interface TrendPoint {
  month?: string;
  day?: string;
  sales: string;
  purchases: string;
}

export interface TopItemVehicle {
  name: string;
  sales_qty: number;
  sales_val: number;
  gp: number;
}

export interface TopItemAccessory {
  name: string;
  sales_qty: number;
  sales_val: number;
  gp?: number;
}

export interface TopItemsResponse {
  vehicles: TopItemVehicle[];
  accessories: TopItemAccessory[];
}

export interface SalesVehiclesResponse {
  totals: {
    total_qty: number;
    total_value: number;
    most_sold: { name: string; sales_qty: number; sales_val: number } | null;
  };
  vehicles: SalesVehicleItem[];
}

export interface SalesVehicleItem {
  name: string;
  sales_qty: number;
  sales_val: number;
}

export interface SalesOverallResponse {
  vehicles_total: number;
  accessories_total: number;
  spares_total: number;
  welcome_kit_total: number;
}

export interface MonthlyTrendWrapper {
  data: TrendPoint[];
}

export interface DailyTrendWrapper {
  data: TrendPoint[];
}

export interface ExpenseRow {
  particulars: string;
  group: string;
  category: string;
  amount: number;
  sub_groups: string[];
}

export interface ExpensesResponse {
  rows: ExpenseRow[];
  total_purchases: number;
  total_indirect: number;
  total_expenses: number;
}

export interface PLMonthwiseResponse {
  months: string[];
  labels: string[];
  data: PLDataPoint[];
}

export interface PLDataPoint {
  month?: string;
  sales?: number;
  purchases?: number;
  direct_income?: number;
  indirect_income?: number;
  gross_profit?: number;
  direct_expenses?: number;
  indirect_expenses?: number;
  net_profit?: number;
  opening_stock?: number;
  closing_stock?: number;
  [key: string]: string | number | undefined;
}

export interface BudgetLedger {
  id: number;
  ledger_name: string;
  budget: number;
  actual: number;
  variance: number;
  variance_pct: number;
  utilization: number;
  remaining: number;
  growth_pct: number;
  distribution_mode: string;
}

export interface BudgetGroup {
  group_name: string;
  ledgers: BudgetLedger[];
  total_budget: number;
  total_actual: number;
  total_variance: number;
  total_variance_pct: number;
  total_utilization: number;
}

export interface BudgetKpis {
  total_budget: number;
  total_actual: number;
  total_variance: number;
  total_variance_pct: number;
  total_utilization: number;
  remaining_budget: number;
  projected_year_end: number;
}

export interface BudgetMonthly {
  labels: string[];
  budget: number[];
  actual: number[];
}

export interface BudgetInsight {
  type: "over" | "near";
  ledger: string;
  group: string;
  pct: number;
  actual: number;
  budget: number;
}

export interface BudgetResponse {
  groups: BudgetGroup[];
  kpis: BudgetKpis;
  monthly: BudgetMonthly;
  insights: BudgetInsight[];
  financial_year: string;
}

export interface DirectIncomeRow {
  ledger: string;
  amounts: number[];
}

export interface DirectIncomeResponse {
  labels: string[];
  rows: DirectIncomeRow[];
  totals: number[];
}

export interface AuditCheck {
  check: string;
  status: "error" | "warn" | "info";
  msg: string;
  count: number;
  rows: unknown[];
}

export interface AuditResponse {
  checks: AuditCheck[];
  total: number;
  errors: number;
  warnings: number;
  infos: number;
}

export interface StockUploadRow {
  month_date: string;
  opening_value: number;
  closing_value: number;
}

export interface StockUploadResponse {
  rows: StockUploadRow[];
  total_opening: number;
  total_closing: number;
}

export interface BikeCatalogueResponse {
  models: BikeModel[];
}

export interface BikeModel {
  name: string;
  display_name?: string;
  images?: string[];
  variants?: BikeVariant[];
}

export interface BikeVariant {
  name: string;
  studio: string;
  swatch: string | null;
}

export interface ItemSummaryRow {
  name: string;
  parent: string;
  purch_qty: number;
  purch_val: number;
  sales_qty: number;
  sales_val: number;
  cn_qty: number;
  cn_val: number;
  gp: number;
  gp_pct: number;
  balance_qty: number;
  balance_val: number;
}

export interface ItemSummaryResponse {
  data: ItemSummaryRow[];
  total: number;
  page: number;
  limit: number;
}
