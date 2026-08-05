"use client";

import { useState } from "react";
import { format } from "date-fns";
import { FilterBar } from "@/components/layout/filter-bar";
import { SalesKpiGrid } from "@/components/sales/sales-kpi-grid";
import { RankingsTable } from "@/components/sales/rankings-table";
import { HeroCard } from "@/components/sales/hero-card";

export default function SalesPage() {
  const [filters, setFilters] = useState<{ fromDate?: Date; toDate?: Date }>({});
  const from = filters.fromDate ? format(filters.fromDate, "yyyy-MM-dd") : "";
  const to = filters.toDate ? format(filters.toDate, "yyyy-MM-dd") : "";

  return (
    <div>
      <FilterBar onFilterChange={setFilters} />
      <SalesKpiGrid from={from} to={to} />
      <div className="mb-6 grid grid-cols-1 gap-6 lg:grid-cols-[35%_65%]">
        <RankingsTable from={from} to={to} />
        <HeroCard from={from} to={to} />
      </div>
    </div>
  );
}
