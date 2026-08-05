"use client";

import { useState, useMemo } from "react";
import useSWR from "swr";
import { fetcher, apiUrl } from "@/lib/api";
import type { BudgetResponse, BudgetGroup, BudgetLedger } from "@/lib/types";
import { KpiCard } from "@/components/shared/kpi-card";
import { ChartCard } from "@/components/shared/chart-card";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
  PieChart,
  Pie,
  Cell,
  LineChart,
  Line,
} from "recharts";
import { motion } from "framer-motion";
import { Plus, Save, Download, Lightbulb, TrendingUp, TrendingDown, Minus, Wallet, AlertTriangle } from "lucide-react";

const COLORS = ["oklch(0.546 0.245 262.881)", "oklch(0.5 0.2 145)", "oklch(0.7 0.2 80)", "oklch(0.5 0.2 25)", "oklch(0.8 0.1 280)"];

export default function BudgetPage() {
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);

  const { data, isLoading } = useSWR<BudgetResponse>(
    "/budget/data",
    fetcher
  );

  const groups = data?.groups || [];
  const kpis = data?.kpis;
  const monthly = data?.monthly;
  const insights = data?.insights || [];

  const monthlyChartData = useMemo(() => {
    if (!monthly) return [];
    return monthly.labels.map((label, i) => ({
      month: label,
      budget: monthly.budget[i] || 0,
      actual: monthly.actual[i] || 0,
    }));
  }, [monthly]);

  const groupChartData = useMemo(() => {
    return groups.map((g) => ({
      name: g.group_name,
      value: g.total_budget,
    }));
  }, [groups]);

  const kpiCards = [
    { title: "Total Budget", value: kpis?.total_budget ?? 0, icon: Wallet, prefix: "₹" },
    { title: "Total Actual", value: kpis?.total_actual ?? 0, icon: Wallet, prefix: "₹" },
    { title: "Variance", value: Math.abs(kpis?.total_variance ?? 0), icon: kpis && kpis.total_variance > 0 ? TrendingUp : TrendingDown, prefix: "₹" },
    { title: "Utilization", value: kpis?.total_utilization ?? 0, icon: Minus, suffix: "%" },
  ];

  const allLedgers = useMemo(() => {
    return groups.flatMap((g) =>
      g.ledgers.map((l) => ({ ...l, group_name: g.group_name }))
    );
  }, [groups]);

  const visibleLedgers = expandedGroup
    ? allLedgers.filter((l) => l.group_name === expandedGroup)
    : allLedgers;

  return (
    <div>
      <div className="mb-6 flex items-center justify-between">
        <div />
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm"><Plus className="mr-1.5 h-4 w-4" /> Generate</Button>
          <Button variant="outline" size="sm"><Save className="mr-1.5 h-4 w-4" /> Save</Button>
          <Button variant="outline" size="sm"><Download className="mr-1.5 h-4 w-4" /> Export</Button>
        </div>
      </div>

      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {kpiCards.map((kpi) => (
          <KpiCard key={kpi.title} {...kpi} loading={isLoading} />
        ))}
      </div>

      <div className="mb-6 grid grid-cols-1 gap-6 lg:grid-cols-[1fr_350px]">
        <div className="space-y-6">
          <ChartCard title="Monthly Budget vs Actual">
            <div className="h-[300px]">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={monthlyChartData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="oklch(0.922 0 0)" vertical={false} />
                  <XAxis dataKey="month" tick={{ fontSize: 12 }} axisLine={false} tickLine={false} />
                  <YAxis tick={{ fontSize: 12 }} axisLine={false} tickLine={false} tickFormatter={(v) => `₹${(v / 1000).toFixed(0)}k`} />
                  <Tooltip contentStyle={{ borderRadius: 8, border: "1px solid oklch(0.922 0 0)" }} />
                  <Legend />
                  <Bar dataKey="budget" name="Budget" fill="oklch(0.546 0.245 262.881)" radius={[4, 4, 0, 0]} barSize={16} />
                  <Bar dataKey="actual" name="Actual" fill="oklch(0.5 0.2 145)" radius={[4, 4, 0, 0]} barSize={16} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </ChartCard>

          <Card className="overflow-hidden border shadow-sm">
            <div className="border-b bg-muted/30 px-5 py-3">
              <h3 className="text-sm font-semibold">Budget Ledgers</h3>
            </div>
            <ScrollArea className="max-h-[400px]">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-muted/50">
                  <tr>
                    <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wider text-muted-foreground">Ledger</th>
                    <th className="px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground">Budget</th>
                    <th className="px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground">Actual</th>
                    <th className="px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground">Var %</th>
                    <th className="px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground">Util</th>
                  </tr>
                </thead>
                <tbody>
                  {isLoading ? (
                    Array.from({ length: 5 }).map((_, i) => (
                      <tr key={i}>
                        {Array.from({ length: 5 }).map((_, j) => (
                          <td key={j} className="px-4 py-2"><div className="h-4 animate-pulse rounded bg-muted" /></td>
                        ))}
                      </tr>
                    ))
                  ) : visibleLedgers.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">No budget data</td>
                    </tr>
                  ) : (
                    visibleLedgers.map((l, i) => (
                      <motion.tr
                        key={l.id}
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        transition={{ delay: i * 0.01 }}
                        className="border-b transition-colors hover:bg-muted/30"
                      >
                        <td className="px-4 py-2.5">
                          <button
                            className="text-left font-medium hover:text-primary"
                            onClick={() => setExpandedGroup(expandedGroup === l.group_name ? null : l.group_name)}
                          >
                            {l.ledger_name}
                          </button>
                          <span className="ml-2 text-xs text-muted-foreground">{l.group_name}</span>
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums">₹{(l.budget || 0).toLocaleString("en-IN")}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums">₹{(l.actual || 0).toLocaleString("en-IN")}</td>
                        <td className="px-4 py-2.5 text-right">
                          <Badge
                            variant={l.variance_pct > 10 ? "destructive" : l.variance_pct < -10 ? "secondary" : "outline"}
                            className="text-xs"
                          >
                            {l.variance_pct > 0 ? "+" : ""}{l.variance_pct.toFixed(1)}%
                          </Badge>
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums">{l.utilization.toFixed(0)}%</td>
                      </motion.tr>
                    ))
                  )}
                </tbody>
              </table>
            </ScrollArea>
          </Card>
        </div>

        <div className="space-y-6">
          <ChartCard title="Budget Allocation">
            <div className="h-[300px]">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={groupChartData}
                    cx="50%"
                    cy="50%"
                    innerRadius={50}
                    outerRadius={90}
                    paddingAngle={3}
                    dataKey="value"
                  >
                    {groupChartData.map((_, i) => (
                      <Cell key={i} fill={COLORS[i % COLORS.length]} />
                    ))}
                  </Pie>
                  <Tooltip contentStyle={{ borderRadius: 8, border: "1px solid oklch(0.922 0 0)" }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          </ChartCard>

          <ChartCard title="Variance Trend">
            <div className="h-[250px]">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={monthlyChartData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="oklch(0.922 0 0)" vertical={false} />
                  <XAxis dataKey="month" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
                  <YAxis tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
                  <Tooltip contentStyle={{ borderRadius: 8, border: "1px solid oklch(0.922 0 0)" }} />
                  <Line type="monotone" dataKey="budget" name="Budget" stroke="oklch(0.546 0.245 262.881)" strokeWidth={2} dot={false} />
                  <Line type="monotone" dataKey="actual" name="Actual" stroke="oklch(0.5 0.2 145)" strokeWidth={2} dot={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </ChartCard>

          <Card className="border p-5 shadow-sm">
            <div className="mb-3 flex items-center gap-2">
              <Lightbulb className="h-5 w-5 text-amber-500" />
              <h3 className="text-sm font-semibold">Insights</h3>
            </div>
            <div className="space-y-2">
              {insights.length === 0 ? (
                <p className="text-sm text-muted-foreground">No insights available</p>
              ) : (
                insights.slice(0, 5).map((insight, i) => (
                  <div
                    key={i}
                    className={cn(
                      "flex items-start gap-2 rounded-lg border p-3 text-sm",
                      insight.type === "over" && "border-red-200 bg-red-50",
                      insight.type === "near" && "border-amber-200 bg-amber-50"
                    )}
                  >
                    {insight.type === "over" ? (
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-500" />
                    ) : (
                      <TrendingUp className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
                    )}
                    <span>
                      <strong>{insight.ledger}</strong> ({insight.group}) — {insight.pct.toFixed(0)}% utilized
                      (₹{insight.actual.toLocaleString("en-IN")} / ₹{insight.budget.toLocaleString("en-IN")})
                    </span>
                  </div>
                ))
              )}
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
