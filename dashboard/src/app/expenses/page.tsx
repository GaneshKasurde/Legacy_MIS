"use client";

import { useState, useMemo } from "react";
import useSWR from "swr";
import { format } from "date-fns";
import { FilterBar } from "@/components/layout/filter-bar";
import { fetcher, apiUrl } from "@/lib/api";
import type { ExpensesResponse, MonthlyTrendWrapper } from "@/lib/types";
import { KpiCard } from "@/components/shared/kpi-card";
import { ChartCard } from "@/components/shared/chart-card";
import { DataTable } from "@/components/shared/data-table";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
  Line,
  ComposedChart,
} from "recharts";
import { Package, ShoppingCart, TrendingUp, IndianRupee, Percent, Archive } from "lucide-react";

export default function ExpensesPage() {
  const [filters, setFilters] = useState<{ fromDate?: Date; toDate?: Date; group?: string }>({});
  const from = filters.fromDate ? format(filters.fromDate, "yyyy-MM-dd") : "";
  const to = filters.toDate ? format(filters.toDate, "yyyy-MM-dd") : "";

  const { data: expData, isLoading: expLoading } = useSWR<ExpensesResponse>(
    apiUrl("/expenses", { from, to }),
    fetcher
  );

  const { data: trendData, isLoading: trendLoading } = useSWR<MonthlyTrendWrapper>(
    apiUrl("/monthly-trend", { from, to }),
    fetcher
  );

  const kpis = [
    { title: "Total Expenses", value: expData?.total_expenses ?? 0, icon: Package, prefix: "₹" },
    { title: "Purchases", value: expData?.total_purchases ?? 0, icon: ShoppingCart, prefix: "₹" },
    { title: "Indirect Expenses", value: expData?.total_indirect ?? 0, icon: TrendingUp, prefix: "₹" },
  ];

  const rows = expData?.rows || [];

  const chartData = rows.slice(0, 15).map((r) => ({
    name: r.particulars.length > 20 ? r.particulars.slice(0, 20) + "..." : r.particulars,
    amount: r.amount,
  }));

  const trendChartData = useMemo(() => {
    return (trendData?.data || []).map((d) => ({
      month: (d.month || "").slice(5),
      purchases: parseFloat(d.purchases) || 0,
      sales: parseFloat(d.sales) || 0,
    }));
  }, [trendData]);

  return (
    <div>
      <FilterBar onFilterChange={setFilters} />

      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {kpis.map((kpi) => (
          <KpiCard key={kpi.title} {...kpi} loading={expLoading} />
        ))}
      </div>

      <div className="mb-6 grid grid-cols-1 gap-6 lg:grid-cols-2">
        <ChartCard title="Expenses by Group">
          <div className="h-[350px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chartData} layout="vertical">
                <CartesianGrid strokeDasharray="3 3" stroke="oklch(0.922 0 0)" horizontal={false} />
                <XAxis type="number" tick={{ fontSize: 12 }} axisLine={false} tickLine={false} tickFormatter={(v) => `₹${(v / 1000).toFixed(0)}k`} />
                <YAxis type="category" dataKey="name" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} width={140} />
                <Tooltip contentStyle={{ borderRadius: 8, border: "1px solid oklch(0.922 0 0)" }} />
                <Bar dataKey="amount" fill="oklch(0.546 0.245 262.881)" radius={[0, 4, 4, 0]} barSize={14} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>

        <ChartCard title="Monthly Trend">
          <div className="h-[350px]">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={trendChartData}>
                <CartesianGrid strokeDasharray="3 3" stroke="oklch(0.922 0 0)" vertical={false} />
                <XAxis dataKey="month" tick={{ fontSize: 12 }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 12 }} axisLine={false} tickLine={false} />
                <Tooltip contentStyle={{ borderRadius: 8, border: "1px solid oklch(0.922 0 0)" }} />
                <Legend />
                <Bar dataKey="purchases" name="Purchases" fill="oklch(0.7 0.2 80)" radius={[4, 4, 0, 0]} barSize={16} />
                <Line type="monotone" dataKey="sales" name="Sales" stroke="oklch(0.546 0.245 262.881)" strokeWidth={2} dot={{ r: 3 }} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>
      </div>

      <DataTable
        columns={[
          { key: "particulars", label: "Expense Group", sortable: true },
          { key: "category", label: "Category", sortable: true },
          { key: "amount", label: "Total Amount", sortable: true, numeric: true, render: (v) => `₹${(v.amount as number).toLocaleString("en-IN")}` },
        ]}
        data={rows as unknown as Record<string, unknown>[]}
        searchable
        searchKeys={["particulars"]}
        pageSize={20}
        loading={expLoading}
      />
    </div>
  );
}
