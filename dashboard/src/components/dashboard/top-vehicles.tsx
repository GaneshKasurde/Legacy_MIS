"use client";

import { useState, useEffect } from "react";
import useSWR from "swr";
import { fetcher, apiUrl } from "@/lib/api";
import type { TopItemsResponse } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Bike, Star } from "lucide-react";
import { motion } from "framer-motion";
import { useVehicleImage } from "@/lib/images";

interface TopVehiclesProps {
  from: string;
  to: string;
}

function VehicleRow({ v, index }: { v: TopItemsResponse["vehicles"][0]; index: number }) {
  const { src } = useVehicleImage(v.name);
  const [imgError, setImgError] = useState(false);
  useEffect(() => { setImgError(false); }, [src]);
  return (
    <motion.div
      initial={{ opacity: 0, x: -20 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ delay: index * 0.05 }}
      className="flex items-center gap-3 rounded-xl border p-3 transition-colors hover:bg-accent/50"
    >
      <div className="relative flex h-16 w-16 shrink-0 items-center justify-center rounded-lg bg-muted/50 p-1">
        {index === 0 && (
          <div className="absolute -left-1 -top-1">
            <Star className="h-4 w-4 fill-amber-400 text-amber-400" />
          </div>
        )}
        {!imgError ? (
          <img
            src={src}
            alt={v.name}
            className="max-h-full max-w-full object-contain"
            loading="lazy"
            onError={() => setImgError(true)}
          />
        ) : (
          <Bike className="h-8 w-8 text-muted-foreground/50" />
        )}
      </div>
      <div className="flex-1 min-w-0">
        <p className="truncate text-sm font-semibold">{v.name}</p>
        <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
          <span>Qty: {v.sales_qty}</span>
          <span>₹{v.sales_val.toLocaleString("en-IN")}</span>
        </div>
      </div>
      <Badge variant={index === 0 ? "default" : "secondary"} className="shrink-0 text-xs">
        #{index + 1}
      </Badge>
    </motion.div>
  );
}

export function TopVehicles({ from, to }: TopVehiclesProps) {
  const { data, isLoading } = useSWR<TopItemsResponse>(
    apiUrl("/dashboard/top-items", { from, to }),
    fetcher
  );

  const vehicles = data?.vehicles || [];

  return (
    <Card className="overflow-hidden border p-5 shadow-sm">
      <div className="mb-4 flex items-center gap-2">
        <Bike className="h-5 w-5 text-primary" />
        <h3 className="text-base font-semibold">Top Vehicles</h3>
      </div>
      <div className="space-y-3">
        {isLoading
          ? Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 rounded-xl border p-3">
                <div className="h-16 w-16 animate-pulse rounded-lg bg-muted" />
                <div className="flex-1 space-y-2">
                  <div className="h-4 w-32 animate-pulse rounded bg-muted" />
                  <div className="h-3 w-20 animate-pulse rounded bg-muted" />
                </div>
              </div>
            ))
          : vehicles.slice(0, 5).map((v, i) => (
              <VehicleRow key={v.name} v={v} index={i} />
            ))}
      </div>
    </Card>
  );
}
