"use client";

import { useState, useMemo } from "react";
import useSWR from "swr";
import { format } from "date-fns";
import { FilterBar } from "@/components/layout/filter-bar";
import { fetcher, apiUrl } from "@/lib/api";
import type { DirectIncomeResponse } from "@/lib/types";
import { Card } from "@/components/ui/card";
import {
  ComposedChart,
  Bar,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
} from "recharts";

const LEDGER_ORDER = [
  "Commission Income EW/RSA",
  "Delivery Charges",
  "Insurance Commission Income",
  "Other Services Charges",
];

const LEDGER_COLORS: Record<string, string> = {
  "Commission Income EW/RSA": "oklch(0.546 0.245 262.881)",
  "Delivery Charges": "oklch(0.7 0.2 80)",
  "Insurance Commission Income": "oklch(0.627 0.194 149.214)",
  "Other Services Charges": "oklch(0.627 0.265 303.9)",
};

function fmt(v: number) {
  return `₹${v.toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
}

export default function DirectIncomesPage() {
  const [filters, setFilters] = useState<{ fromDate?: Date; toDate?: Date }>({});
  const from = filters.fromDate ? format(filters.fromDate, "yyyy-MM-dd") : "";
  const to = filters.toDate ? format(filters.toDate, "yyyy-MM-dd") : "";

  const { data, isLoading } = useSWR<DirectIncomeResponse>(
    apiUrl("/direct-income-monthwise", { from, to }),
    fetcher
  );

  const rows = data?.rows || [];
  const labels = data?.labels || [];

  const orderedRows = useMemo(() => {
    const rowMap = new Map(rows.map((r) => [r.ledger, r]));
    return LEDGER_ORDER.map((name) => rowMap.get(name)).filter(Boolean) as DirectIncomeResponse["rows"];
  }, [rows]);

  const chartData = useMemo(() => {
    return labels.map((month, mi) => {
      const entry: Record<string, number | string> = { month };
      let total = 0;
      for (const row of orderedRows) {
        const amt = row.amounts[mi] || 0;
        entry[row.ledger] = amt;
        total += amt;
      }
      entry.total = total;
      return entry;
    });
  }, [labels, orderedRows]);

  const ledgerTotals = useMemo(
    () => orderedRows.map((row) => row.amounts.reduce((s, a) => s + a, 0)),
    [orderedRows]
  );

  const grandTotal = ledgerTotals.reduce((s, v) => s + v, 0);

  return (
    <div>
      <FilterBar onFilterChange={setFilters} />

      <Card className="overflow-hidden border p-5 shadow-sm">
        <h3 className="mb-1 text-base font-semibold">Direct Income Overview</h3>
        <p className="mb-4 text-xs text-muted-foreground">
          Monthly direct income breakdown by category
        </p>

        <div className="h-[380px]">
          {isLoading ? (
            <div className="flex h-full items-center justify-center">
              <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
            </div>
          ) : chartData.length === 0 ? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              No data available
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={chartData}>
                <CartesianGrid strokeDasharray="3 3" stroke="oklch(0.922 0 0)" vertical={false} />
                <XAxis dataKey="month" tick={{ fontSize: 12 }} axisLine={false} tickLine={false} />
                <YAxis
                  tick={{ fontSize: 12 }}
                  axisLine={false}
                  tickLine={false}
                  tickFormatter={(v: number) => `₹${(v / 1000).toFixed(0)}k`}
                />
                <Tooltip
                  contentStyle={{ borderRadius: 8, border: "1px solid oklch(0.922 0 0)" }}
                  formatter={(value) => fmt(Number(value) || 0)}
                />
                <Legend />
                {LEDGER_ORDER.map((name) => (
                  <Bar
                    key={name}
                    dataKey={name}
                    name={name}
                    stackId="income"
                    fill={LEDGER_COLORS[name]}
                    barSize={32}
                  />
                ))}
                <Line
                  type="monotone"
                  dataKey="total"
                  name="Total Direct Income"
                  stroke="#D8232A"
                  strokeWidth={2}
                  strokeDasharray="5 5"
                  dot={{ r: 4, fill: "#D8232A", strokeWidth: 2, stroke: "#fff" }}
                />
              </ComposedChart>
            </ResponsiveContainer>
          )}
        </div>
      </Card>

      <Card className="mt-6 overflow-hidden border shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b bg-muted/30">
                <th className="sticky left-0 z-20 whitespace-nowrap bg-card px-4 py-3 font-medium text-muted-foreground shadow-[2px_0_8px_-4px_rgba(0,0,0,0.15)]">
                  Income Ledger
                </th>
                {labels.map((m) => (
                  <th key={m} className="whitespace-nowrap px-4 py-3 font-medium text-muted-foreground">
                    {m}
                  </th>
                ))}
                <th className="whitespace-nowrap px-4 py-3 font-medium text-muted-foreground">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {orderedRows.map((row, ri) => (
                <tr key={row.ledger} className="border-b last:border-0 hover:bg-muted/20">
                  <td className="sticky left-0 z-20 bg-card px-4 py-3 font-medium shadow-[2px_0_8px_-4px_rgba(0,0,0,0.15)]">{row.ledger}</td>
                  {row.amounts.map((amt, mi) => (
                    <td key={mi} className="px-4 py-3 tabular-nums">{fmt(amt)}</td>
                  ))}
                  <td className="px-4 py-3 font-semibold tabular-nums">{fmt(ledgerTotals[ri])}</td>
                </tr>
              ))}
              <tr className="border-t-2 bg-muted/10 font-semibold">
                <td className="sticky left-0 z-20 bg-card px-4 py-3 shadow-[2px_0_8px_-4px_rgba(0,0,0,0.15)]">Total</td>
                {chartData.map((d, mi) => (
                  <td key={mi} className="px-4 py-3 tabular-nums">
                    {fmt(typeof d.total === "number" ? d.total : 0)}
                  </td>
                ))}
                <td className="px-4 py-3 tabular-nums">{fmt(grandTotal)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
