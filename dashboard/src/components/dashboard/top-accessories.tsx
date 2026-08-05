"use client";

import useSWR from "swr";
import { fetcher, apiUrl } from "@/lib/api";
import type { TopItemsResponse } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Wrench, Star } from "lucide-react";
import { motion } from "framer-motion";

interface TopAccessoriesProps {
  from: string;
  to: string;
}

export function TopAccessories({ from, to }: TopAccessoriesProps) {
  const { data, isLoading } = useSWR<TopItemsResponse>(
    apiUrl("/dashboard/top-items", { from, to }),
    fetcher
  );

  const accessories = data?.accessories || [];

  return (
    <Card className="overflow-hidden border p-5 shadow-sm">
      <div className="mb-4 flex items-center gap-2">
        <Wrench className="h-5 w-5 text-primary" />
        <h3 className="text-base font-semibold">Top Accessories</h3>
      </div>
      <div className="space-y-3">
        {isLoading
          ? Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 rounded-xl border p-3">
                <div className="h-12 w-12 animate-pulse rounded-lg bg-muted" />
                <div className="flex-1 space-y-2">
                  <div className="h-4 w-32 animate-pulse rounded bg-muted" />
                  <div className="h-3 w-20 animate-pulse rounded bg-muted" />
                </div>
              </div>
            ))
          : accessories.slice(0, 5).map((a, i) => (
              <motion.div
                key={a.name}
                initial={{ opacity: 0, x: -20 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: i * 0.05 }}
                className="flex items-center gap-3 rounded-xl border p-3 transition-colors hover:bg-accent/50"
              >
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-muted/50">
                  {i === 0 ? <Star className="h-3.5 w-3.5 fill-amber-400 text-amber-400" /> : <Wrench className="h-5 w-5 text-muted-foreground" />}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="truncate text-sm font-semibold">{a.name}</p>
                  <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
                    <span>Qty: {a.sales_qty}</span>
                    <span>₹{a.sales_val.toLocaleString("en-IN")}</span>
                  </div>
                </div>
                <Badge variant="secondary" className="shrink-0 text-xs">#{i + 1}</Badge>
              </motion.div>
            ))}
      </div>
    </Card>
  );
}
