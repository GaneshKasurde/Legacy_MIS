"use client";

import { useState, useMemo } from "react";
import useSWR from "swr";
import { format } from "date-fns";
import { FilterBar } from "@/components/layout/filter-bar";
import { fetcher, apiUrl } from "@/lib/api";
import type { PLMonthwiseResponse } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";

export default function IncomeStatementPage() {
  const [filters, setFilters] = useState<{ fromDate?: Date; toDate?: Date }>({});
  const from = filters.fromDate ? format(filters.fromDate, "yyyy-MM-dd") : "";
  const to = filters.toDate ? format(filters.toDate, "yyyy-MM-dd") : "";

  const { data, isLoading } = useSWR<PLMonthwiseResponse>(
    apiUrl("/pl-monthwise", { from, to }),
    fetcher
  );

  const labels = data?.labels || [];
  const plData = data?.data || [];

  const rows = useMemo(() => {
    const keys = plData.length > 0 ? Object.keys(plData[0]).filter((k) => k !== "month") : [];
    return keys.map((key) => ({
      particular: key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
      months: labels.map((_, i) => plData[i]?.[key] as number ?? 0),
    }));
  }, [plData, labels]);

  if (rows.length === 0 && !isLoading) {
    return (
      <div>
        <FilterBar onFilterChange={setFilters} />
        <Card className="p-8 text-center text-sm text-muted-foreground">
          No P&L data available for the selected period
        </Card>
      </div>
    );
  }

  return (
    <div>
      <FilterBar onFilterChange={setFilters} />

      <Card className="overflow-hidden border shadow-sm">
        <ScrollArea className="max-h-[70vh]">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="sticky left-0 z-10 bg-card text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Particular
                </TableHead>
                {labels.map((l) => (
                  <TableHead key={l} className="text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {l}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading
                ? Array.from({ length: 8 }).map((_, i) => (
                    <TableRow key={i}>
                      {Array.from({ length: labels.length + 1 }).map((_, j) => (
                        <TableCell key={j}>
                          <div className="h-4 animate-pulse rounded bg-muted" />
                        </TableCell>
                      ))}
                    </TableRow>
                  ))
                : rows.map((row, i) => (
                    <TableRow
                      key={i}
                      className={cn(
                        "transition-colors hover:bg-muted/50",
                        (row.particular.includes("Profit") || row.particular.includes("Loss")) && "bg-primary/5 font-semibold"
                      )}
                    >
                      <TableCell className="sticky left-0 z-10 bg-card text-sm font-medium">
                        {row.particular}
                      </TableCell>
                      {row.months.map((val, j) => (
                        <TableCell key={j} className="text-right text-sm tabular-nums">
                          {val !== 0 ? `₹${val.toLocaleString("en-IN")}` : "-"}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
            </TableBody>
          </Table>
        </ScrollArea>
      </Card>
    </div>
  );
}
