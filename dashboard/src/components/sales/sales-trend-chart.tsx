"use client";

import { useState } from "react";
import useSWR from "swr";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
} from "recharts";
import { fetcher, apiUrl } from "@/lib/api";
import type { TrendPoint } from "@/lib/types";
import { ChartCard } from "@/components/shared/chart-card";

interface SalesTrendChartProps {
  from: string;
  to: string;
}

const tabs = [
  { label: "Monthly", value: "monthly" },
  { label: "Daily", value: "daily" },
];

export function SalesTrendChart({ from, to }: SalesTrendChartProps) {
  const [mode, setMode] = useState("monthly");
  const { data, isLoading } = useSWR<TrendPoint[]>(
    apiUrl(`/sales/${mode === "monthly" ? "monthly-trend" : "daily-trend"}`, { from, to }),
    fetcher
  );

  return (
    <ChartCard title="Sales Trend" tabs={tabs} onTabChange={setMode}>
      <div className="h-[300px]">
        {isLoading ? (
          <div className="flex h-full items-center justify-center">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={data || []}>
              <CartesianGrid strokeDasharray="3 3" stroke="oklch(0.922 0 0)" vertical={false} />
              <XAxis
                dataKey={mode === "monthly" ? "month" : "date"}
                tick={{ fontSize: 12, fill: "oklch(0.556 0 0)" }}
                axisLine={false}
                tickLine={false}
              />
              <YAxis
                tick={{ fontSize: 12, fill: "oklch(0.556 0 0)" }}
                axisLine={false}
                tickLine={false}
                tickFormatter={(v) => `₹${(v / 1000).toFixed(0)}k`}
              />
              <Tooltip
                contentStyle={{
                  borderRadius: 8,
                  border: "1px solid oklch(0.922 0 0)",
                  boxShadow: "0 4px 12px rgba(0,0,0,0.08)",
                }}
              />
              <Legend />
              <Line
                type="monotone"
                dataKey="total_amount"
                name="Total Amount"
                stroke="oklch(0.546 0.245 262.881)"
                strokeWidth={2}
                dot={{ r: 3, fill: "oklch(0.546 0.245 262.881)" }}
              />
              <Line
                type="monotone"
                dataKey="total_gp"
                name="Gross Profit"
                stroke="oklch(0.5 0.2 145)"
                strokeWidth={2}
                dot={{ r: 3, fill: "oklch(0.5 0.2 145)" }}
              />
              <Line
                type="monotone"
                dataKey="total_sold"
                name="Units Sold"
                stroke="oklch(0.7 0.2 80)"
                strokeWidth={2}
                dot={{ r: 3, fill: "oklch(0.7 0.2 80)" }}
                yAxisId="right"
              />
            </LineChart>
          </ResponsiveContainer>
        )}
      </div>
    </ChartCard>
  );
}
