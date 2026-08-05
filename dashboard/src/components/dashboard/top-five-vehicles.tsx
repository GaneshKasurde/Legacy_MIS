"use client";

import { useState, useEffect, useMemo } from "react";
import useSWR from "swr";
import { fetcher, apiUrl } from "@/lib/api";
import type { TopItemsResponse } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Bike, Star, TrendingUp, IndianRupee, Package, Percent } from "lucide-react";
import { motion } from "framer-motion";
import { useVehicleImage } from "@/lib/images";

interface TopFiveVehiclesProps {
  from: string;
  to: string;
}

interface VehicleMappingsResponse {
  mappings: Record<string, { model: string; variant: string }>;
}

function VehicleCard({ v, index, mapping }: { v: TopItemsResponse["vehicles"][0]; index: number; mapping?: { model: string; variant: string } }) {
  const { src } = useVehicleImage(v.name);
  const [imgError, setImgError] = useState(false);
  useEffect(() => { setImgError(false); }, [src]);
  const modelName = mapping?.model || v.name;
  const variantName = mapping?.variant || "";
  const profit = v.gp || 0;
  const margin = v.sales_val > 0 ? ((profit / v.sales_val) * 100) : 0;

  const rankColors = ["#2563EB", "#6366F1", "#8B5CF6", "#A78BFA", "#C4B5FD"];

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: index * 0.08 }}
      className="relative flex flex-col overflow-hidden rounded-xl border bg-card shadow-sm transition-all hover:shadow-md"
    >
      <div className="relative flex items-center justify-center bg-gradient-to-b from-muted/30 to-card px-3 pt-3">
        <div
          className="absolute left-2 top-2 z-10 flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-bold text-white"
          style={{ backgroundColor: rankColors[index] }}
        >
          {index + 1}
        </div>
        {index === 0 && (
          <div className="absolute right-2 top-2 z-10">
            <Star className="h-4 w-4 fill-amber-400 text-amber-400" />
          </div>
        )}
        <div className="flex h-28 items-center justify-center p-2">
          {!imgError ? (
            <img
              src={src}
              alt={v.name}
              className="max-h-full max-w-full select-none object-contain drop-shadow-lg"
              loading="lazy"
              onError={() => setImgError(true)}
            />
          ) : (
            <Bike className="h-14 w-14 text-muted-foreground/30" />
          )}
        </div>
      </div>
      <div className="flex flex-col gap-1.5 p-3">
        <p className="truncate text-sm font-bold leading-tight">{modelName}</p>
        {variantName && (
          <p className="truncate text-[11px] text-muted-foreground">{variantName}</p>
        )}
        <div className="mt-1 space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="flex items-center gap-1 text-muted-foreground">
              <IndianRupee className="h-3 w-3" /> Sales
            </span>
            <span className="font-semibold tabular-nums">₹{v.sales_val.toLocaleString("en-IN")}</span>
          </div>
          <div className="flex items-center justify-between text-xs">
            <span className="flex items-center gap-1 text-muted-foreground">
              <Package className="h-3 w-3" /> Units
            </span>
            <span className="font-semibold tabular-nums">{v.sales_qty}</span>
          </div>
          <div className="flex items-center justify-between text-xs">
            <span className="flex items-center gap-1 text-muted-foreground">
              <TrendingUp className="h-3 w-3" /> Profit
            </span>
            <span className="font-semibold tabular-nums text-green-600">₹{profit.toLocaleString("en-IN")}</span>
          </div>
          <div className="flex items-center justify-between text-xs">
            <span className="flex items-center gap-1 text-muted-foreground">
              <Percent className="h-3 w-3" /> Margin
            </span>
            <span className="font-semibold tabular-nums text-primary">{margin.toFixed(2)}%</span>
          </div>
        </div>
      </div>
    </motion.div>
  );
}

export function TopFiveVehicles({ from, to }: TopFiveVehiclesProps) {
  const { data, isLoading } = useSWR<TopItemsResponse>(
    apiUrl("/dashboard/top-items", { from, to }),
    fetcher
  );
  const { data: mappingsData } = useSWR<VehicleMappingsResponse>(
    "/sales/vehicle-mappings",
    fetcher
  );

  const vehicles = data?.vehicles || [];
  const mappings = mappingsData?.mappings || {};

  const topFive = useMemo(() => vehicles.slice(0, 5), [vehicles]);

  return (
    <Card className="overflow-hidden border p-5 shadow-sm">
      <div className="mb-4 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Bike className="h-5 w-5 text-primary" />
          <h3 className="text-base font-semibold">Top 5 Vehicles</h3>
        </div>
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5">
        {isLoading
          ? Array.from({ length: 5 }).map((_, i) => (
              <Card key={i} className="overflow-hidden border shadow-sm">
                <div className="flex h-28 animate-pulse items-center justify-center bg-muted/50" />
                <div className="space-y-2 p-3">
                  <div className="h-4 w-24 animate-pulse rounded bg-muted" />
                  <div className="h-3 w-16 animate-pulse rounded bg-muted" />
                  <div className="space-y-1 pt-1">
                    {Array.from({ length: 4 }).map((_, j) => (
                      <div key={j} className="flex justify-between">
                        <div className="h-3 w-14 animate-pulse rounded bg-muted" />
                        <div className="h-3 w-20 animate-pulse rounded bg-muted" />
                      </div>
                    ))}
                  </div>
                </div>
              </Card>
            ))
          : topFive.map((v, i) => (
              <VehicleCard key={v.name} v={v} index={i} mapping={mappings[v.name]} />
            ))}
      </div>
    </Card>
  );
}
