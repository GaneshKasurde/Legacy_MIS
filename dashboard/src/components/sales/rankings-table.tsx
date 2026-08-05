"use client";

import useSWR from "swr";
import { fetcher, apiUrl } from "@/lib/api";
import type { SalesVehiclesResponse } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { motion } from "framer-motion";

interface RankingsTableProps {
  from: string;
  to: string;
}

export function RankingsTable({ from, to }: RankingsTableProps) {
  const { data, isLoading } = useSWR<SalesVehiclesResponse>(
    apiUrl("/sales/vehicles", { from, to }),
    fetcher
  );

  const vehicles = data?.vehicles || [];

  return (
    <Card className="overflow-hidden border shadow-sm">
      <div className="border-b bg-muted/30 px-5 py-3">
        <h3 className="text-sm font-semibold">Vehicle Rankings</h3>
      </div>
      <ScrollArea className="h-[380px]">
        <div className="divide-y">
          {isLoading
            ? Array.from({ length: 10 }).map((_, i) => (
                <div key={i} className="flex items-center gap-3 p-4">
                  <div className="h-8 w-8 animate-pulse rounded bg-muted" />
                  <div className="flex-1 space-y-1">
                    <div className="h-4 w-40 animate-pulse rounded bg-muted" />
                    <div className="h-3 w-24 animate-pulse rounded bg-muted" />
                  </div>
                </div>
              ))
            : vehicles.map((v, i) => (
                <motion.div
                  key={v.name}
                  initial={{ opacity: 0, x: -10 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ delay: i * 0.02 }}
                  className="flex items-center gap-3 p-4 transition-colors hover:bg-muted/30"
                >
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-xs font-bold text-primary">
                    {i + 1}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="truncate text-sm font-medium">{v.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {v.sales_qty} units &middot; ₹{v.sales_val.toLocaleString("en-IN")}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-sm font-semibold tabular-nums">
                      ₹{(v.sales_val / (v.sales_qty || 1)).toLocaleString("en-IN", { maximumFractionDigits: 0 })}
                    </p>
                    <p className="text-xs text-muted-foreground">Avg</p>
                  </div>
                </motion.div>
              ))}
          </div>
      </ScrollArea>
    </Card>
  );
}
