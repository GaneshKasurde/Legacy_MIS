"use client";

import { useState } from "react";
import useSWR from "swr";
import { format } from "date-fns";
import { FilterBar } from "@/components/layout/filter-bar";
import { fetcher, apiUrl } from "@/lib/api";
import type { SalesOverallResponse, MonthlyTrendWrapper, SalesVehiclesResponse } from "@/lib/types";
import { ChartCard } from "@/components/shared/chart-card";
import { DataTable } from "@/components/shared/data-table";
import { KpiCard } from "@/components/shared/kpi-card";
import { Bike, Wrench, WrenchIcon, Gift } from "lucide-react";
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

export default function OverallSalesPage() {
  const [filters, setFilters] = useState<{ fromDate?: Date; toDate?: Date }>({});
  const from = filters.fromDate ? format(filters.fromDate, "yyyy-MM-dd") : "";
  const to = filters.toDate ? format(filters.toDate, "yyyy-MM-dd") : "";

  const { data: overall, isLoading: olLoading } = useSWR<SalesOverallResponse>(
    apiUrl("/sales/overall", { from, to }),
    fetcher
  );

  const { data: trend } = useSWR<MonthlyTrendWrapper>(
    apiUrl("/monthly-trend", { from, to }),
    fetcher
  );

  const { data: vehicles } = useSWR<SalesVehiclesResponse>(
    apiUrl("/sales/vehicles", { from, to }),
    fetcher
  );

  const chartData = (trend?.data || []).map((d) => ({
    month: d.month?.slice(5) ?? "",
    sales: parseFloat(d.sales) || 0,
    purchases: parseFloat(d.purchases) || 0,
  }));

  const kpis = [
    { title: "Vehicles", value: overall?.vehicles_total ?? 0, icon: Bike, prefix: "₹" },
    { title: "Accessories", value: overall?.accessories_total ?? 0, icon: Wrench, prefix: "₹" },
    { title: "Spares", value: overall?.spares_total ?? 0, icon: WrenchIcon, prefix: "₹" },
    { title: "Welcome Kit", value: overall?.welcome_kit_total ?? 0, icon: Gift, prefix: "₹" },
  ];

  return (
    <div>
      <FilterBar onFilterChange={setFilters} />

      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {kpis.map((kpi) => (
          <KpiCard key={kpi.title} {...kpi} loading={olLoading} />
        ))}
      </div>

      <ChartCard title="Monthly Sales vs Purchases">
        <div className="h-[300px]">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={chartData}>
              <CartesianGrid strokeDasharray="3 3" stroke="oklch(0.922 0 0)" vertical={false} />
              <XAxis dataKey="month" tick={{ fontSize: 12 }} axisLine={false} tickLine={false} />
              <YAxis tick={{ fontSize: 12 }} axisLine={false} tickLine={false} tickFormatter={(v) => `₹${(v / 1000).toFixed(0)}k`} />
              <Tooltip contentStyle={{ borderRadius: 8, border: "1px solid oklch(0.922 0 0)" }} />
              <Legend />
              <Bar dataKey="sales" name="Sales" fill="oklch(0.546 0.245 262.881)" radius={[4, 4, 0, 0]} barSize={20} />
              <Bar dataKey="purchases" name="Purchases" fill="oklch(0.7 0.2 80)" radius={[4, 4, 0, 0]} barSize={20} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </ChartCard>

      <div className="mt-6">
        <DataTable
          columns={[
            { key: "name", label: "Vehicle", sortable: true },
            { key: "sales_qty", label: "Qty Sold", sortable: true, numeric: true },
            { key: "sales_val", label: "Total Amount", sortable: true, numeric: true, render: (v) => `₹${(v.sales_val as number).toLocaleString("en-IN")}` },
          ]}
          data={(vehicles?.vehicles || []) as unknown as Record<string, unknown>[]}
          searchable
          searchKeys={["name"]}
          pageSize={15}
          loading={olLoading}
        />
      </div>
    </div>
  );
}
