"use client";

import useSWR from "swr";
import { fetcher, apiUrl } from "@/lib/api";
import type { DashboardResponse } from "@/lib/types";
import { KpiCard } from "@/components/shared/kpi-card";
import { Box, ShoppingCart, ArrowDown, TrendingUp, Percent, Archive } from "lucide-react";

interface KpiGridProps {
  from: string;
  to: string;
}

export function KpiGrid({ from, to }: KpiGridProps) {
  const { data, isLoading } = useSWR<DashboardResponse>(
    apiUrl("/dashboard", { from, to }),
    fetcher
  );

  const kpis = [
    { title: "Opening Stock", value: data?.opening_stock ?? 0, icon: Box },
    { title: "Sales", value: data?.sales ?? 0, icon: ShoppingCart, prefix: "₹" },
    { title: "Purchase", value: data?.purchases ?? 0, icon: ArrowDown, prefix: "₹" },
    { title: "Gross Profit", value: data?.gross_profit ?? 0, icon: TrendingUp, prefix: "₹" },
    { title: "Direct Income", value: data?.direct_income ?? 0, icon: Percent, prefix: "₹" },
    { title: "Closing Stock", value: data?.closing_stock ?? 0, icon: Archive },
  ];

  return (
    <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
      {kpis.map((kpi, i) => (
        <KpiCard key={kpi.title} {...kpi} loading={isLoading} />
      ))}
    </div>
  );
}
