"use client";

import { useState } from "react";
import useSWR from "swr";
import { format } from "date-fns";
import { FilterBar } from "@/components/layout/filter-bar";
import { fetcher, apiUrl } from "@/lib/api";
import type { ItemSummaryResponse } from "@/lib/types";
import { ChartCard } from "@/components/shared/chart-card";
import { DataTable } from "@/components/shared/data-table";
import { KpiCard } from "@/components/shared/kpi-card";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  PieChart,
  Pie,
  Cell,
  Legend,
} from "recharts";
import { Package, TrendingUp, ArrowDown, Percent } from "lucide-react";

const COLORS = ["oklch(0.546 0.245 262.881)", "oklch(0.5 0.2 145)", "oklch(0.7 0.2 80)", "oklch(0.5 0.2 25)", "oklch(0.8 0.1 280)"];

export default function ItemsPage() {
  const [filters, setFilters] = useState<{ fromDate?: Date; toDate?: Date }>({});
  const from = filters.fromDate ? format(filters.fromDate, "yyyy-MM-dd") : "";
  const to = filters.toDate ? format(filters.toDate, "yyyy-MM-dd") : "";

  const searchParams = new URLSearchParams();
  if (from) searchParams.set("periodFrom", from);
  if (to) searchParams.set("to", to);
  const queryStr = searchParams.toString();

  const { data, isLoading } = useSWR<ItemSummaryResponse>(
    `/items/summary${queryStr ? `?${queryStr}` : ""}`,
    fetcher
  );

  const items = data?.data || [];

  const totalSales = items.reduce((s, i) => s + i.sales_val, 0);
  const totalPurchases = items.reduce((s, i) => s + i.purch_val, 0);
  const totalGp = items.reduce((s, i) => s + i.gp, 0);

  const kpis = [
    { title: "Total Items", value: items.length, icon: Package },
    { title: "Total Sales", value: totalSales, icon: TrendingUp, prefix: "₹" },
    { title: "Total Purchase", value: totalPurchases, icon: ArrowDown, prefix: "₹" },
    { title: "Gross Profit", value: totalGp, icon: Percent, prefix: "₹" },
  ];

  const gpItems = items
    .filter((i) => i.gp !== 0)
    .sort((a, b) => Math.abs(b.gp) - Math.abs(a.gp))
    .slice(0, 15);

  return (
    <div>
      <FilterBar onFilterChange={setFilters} />

      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {kpis.map((kpi) => (
          <KpiCard key={kpi.title} {...kpi} loading={isLoading} />
        ))}
      </div>

      <div className="mb-6 grid grid-cols-1 gap-6 lg:grid-cols-2">
        <ChartCard title="GP by Item (Top 15)">
          <div className="h-[350px]">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={gpItems} layout="vertical">
                <CartesianGrid strokeDasharray="3 3" stroke="oklch(0.922 0 0)" horizontal={false} />
                <XAxis type="number" tick={{ fontSize: 12 }} axisLine={false} tickLine={false} />
                <YAxis type="category" dataKey="name" tick={{ fontSize: 10 }} axisLine={false} tickLine={false} width={140} />
                <Tooltip contentStyle={{ borderRadius: 8, border: "1px solid oklch(0.922 0 0)" }} />
                <Bar dataKey="gp" name="GP" fill="oklch(0.5 0.2 145)" radius={[0, 4, 4, 0]} barSize={12} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>

        <ChartCard title="GP % Distribution">
          <div className="h-[350px]">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={items.slice(0, 8).map((i) => ({ name: i.name.length > 15 ? i.name.slice(0, 15) + "..." : i.name, value: Math.abs(i.gp_pct) }))}
                  cx="50%"
                  cy="50%"
                  innerRadius={60}
                  outerRadius={100}
                  paddingAngle={3}
                  dataKey="value"
                >
                  {items.slice(0, 8).map((_, i) => (
                    <Cell key={i} fill={COLORS[i % COLORS.length]} />
                  ))}
                </Pie>
                <Tooltip contentStyle={{ borderRadius: 8, border: "1px solid oklch(0.922 0 0)" }} />
                <Legend />
              </PieChart>
            </ResponsiveContainer>
          </div>
        </ChartCard>
      </div>

      <DataTable
        columns={[
          { key: "name", label: "Item", sortable: true },
          { key: "sales_qty", label: "Qty Sold", sortable: true, numeric: true },
          { key: "sales_val", label: "Sales", sortable: true, numeric: true, render: (v) => `₹${(v.sales_val as number).toLocaleString("en-IN")}` },
          { key: "gp", label: "GP Amount", sortable: true, numeric: true, render: (v) => `₹${(v.gp as number).toLocaleString("en-IN")}` },
          { key: "gp_pct", label: "GP %", sortable: true, numeric: true, render: (v) => `${(v.gp_pct as number).toFixed(1)}%` },
          { key: "balance_qty", label: "Bal Qty", sortable: true, numeric: true },
        ]}
        data={items as unknown as Record<string, unknown>[]}
        searchable
        searchKeys={["name"]}
        pageSize={20}
        loading={isLoading}
      />
    </div>
  );
}
