"use client";

import { useState } from "react";
import useSWR from "swr";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
  ComposedChart,
  Line,
} from "recharts";
import { fetcher, apiUrl } from "@/lib/api";
import type { MonthlyTrendWrapper, DailyTrendWrapper, TrendPoint } from "@/lib/types";
import { ChartCard } from "@/components/shared/chart-card";

interface TrendChartProps {
  from: string;
  to: string;
}

const tabs = [
  { label: "Monthly", value: "monthly" },
  { label: "Daily", value: "daily" },
];

export function TrendChart({ from, to }: TrendChartProps) {
  const [mode, setMode] = useState("monthly");
  const endpoint = mode === "monthly" ? "/monthly-trend" : "/daily-trend";
  const { data, isLoading } = useSWR<MonthlyTrendWrapper | DailyTrendWrapper>(
    apiUrl(endpoint, { from, to }),
    fetcher
  );

  const trendData = (data as MonthlyTrendWrapper)?.data || [];

  const chartMapped = trendData.map((d: TrendPoint) => ({
    label: (d.month || d.day || "").slice(5),
    sales: parseFloat(d.sales) || 0,
    purchases: parseFloat(d.purchases) || 0,
  }));

  return (
    <ChartCard title="Trend" tabs={tabs} onTabChange={setMode}>
      <div className="h-[300px]">
        {isLoading ? (
          <div className="flex h-full items-center justify-center">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={chartMapped}>
              <CartesianGrid strokeDasharray="3 3" stroke="oklch(0.922 0 0)" vertical={false} />
              <XAxis dataKey="label" tick={{ fontSize: 12 }} axisLine={false} tickLine={false} />
              <YAxis tick={{ fontSize: 12 }} axisLine={false} tickLine={false} tickFormatter={(v) => `₹${(v / 1000).toFixed(0)}k`} />
              <Tooltip contentStyle={{ borderRadius: 8, border: "1px solid oklch(0.922 0 0)" }} />
              <Legend />
              <Bar dataKey="sales" name="Sales" fill="oklch(0.546 0.245 262.881)" radius={[4, 4, 0, 0]} barSize={24} />
              <Bar dataKey="purchases" name="Purchase" fill="oklch(0.7 0.2 80)" radius={[4, 4, 0, 0]} barSize={24} />
            </ComposedChart>
          </ResponsiveContainer>
        )}
      </div>
    </ChartCard>
  );
}
