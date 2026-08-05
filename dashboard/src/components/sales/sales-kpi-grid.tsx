"use client";

import useSWR from "swr";
import { fetcher, apiUrl } from "@/lib/api";
import type { SalesVehiclesResponse, SalesOverallResponse } from "@/lib/types";
import { KpiCard } from "@/components/shared/kpi-card";
import { Bike, IndianRupee, TrendingUp, DollarSign, Percent, Trophy } from "lucide-react";

interface SalesKpiGridProps {
  from: string;
  to: string;
}

export function SalesKpiGrid({ from, to }: SalesKpiGridProps) {
  const { data: vehicleData, isLoading: vLoading } = useSWR<SalesVehiclesResponse>(
    apiUrl("/sales/vehicles", { from, to }),
    fetcher
  );

  const { data: overallData } = useSWR<SalesOverallResponse>(
    apiUrl("/sales/overall", { from, to }),
    fetcher
  );

  const totals = vehicleData?.totals;
  const mostSold = totals?.most_sold;
  const totalVal = overallData
    ? overallData.vehicles_total + overallData.accessories_total + overallData.spares_total + overallData.welcome_kit_total
    : totals?.total_value || 0;

  const kpis = [
    { title: "Vehicles Sold", value: totals?.total_qty ?? 0, icon: Bike },
    { title: "Total Value", value: totalVal, icon: IndianRupee, prefix: "₹" },
    { title: "Vehicles Value", value: totals?.total_value ?? 0, icon: TrendingUp, prefix: "₹" },
    { title: "Avg. Selling Price", value: totals?.total_qty ? Math.round((totals?.total_value ?? 0) / totals.total_qty) : 0, icon: DollarSign, prefix: "₹" },
    { title: "Accessories", value: overallData?.accessories_total ?? 0, icon: Percent, prefix: "₹" },
    { title: "Best Model", value: mostSold?.name ?? "-", icon: Trophy, trendLabel: `${mostSold?.sales_qty ?? 0} units` },
  ];

  return (
    <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
      {kpis.map((kpi) => (
        <KpiCard key={kpi.title} {...kpi} loading={vLoading} />
      ))}
    </div>
  );
}
