"use client";

import { FilterBar } from "@/components/layout/filter-bar";
import { KpiGrid } from "@/components/dashboard/kpi-grid";
import { TrendChart } from "@/components/dashboard/trend-chart";
import { TopVehicles } from "@/components/dashboard/top-vehicles";
import { TopAccessories } from "@/components/dashboard/top-accessories";
import { useState } from "react";
import { format } from "date-fns";

export default function DashboardPage() {
  const [filters, setFilters] = useState<{ fromDate?: Date; toDate?: Date }>({});
  const from = filters.fromDate ? format(filters.fromDate, "yyyy-MM-dd") : "";
  const to = filters.toDate ? format(filters.toDate, "yyyy-MM-dd") : "";

  return (
    <div>
      <FilterBar onFilterChange={setFilters} />
      <KpiGrid from={from} to={to} />
      <div className="mb-6">
        <TrendChart from={from} to={to} />
      </div>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <TopVehicles from={from} to={to} />
        <TopAccessories from={from} to={to} />
      </div>
    </div>
  );
}
