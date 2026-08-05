"use client";

import { motion } from "framer-motion";
import { cn } from "@/lib/utils";
import { LucideIcon, TrendingUp, TrendingDown } from "lucide-react";
import { Card } from "@/components/ui/card";

interface KpiCardProps {
  title: string;
  value: string | number;
  icon: LucideIcon;
  trend?: number;
  trendLabel?: string;
  color?: string;
  prefix?: string;
  suffix?: string;
  loading?: boolean;
}

export function KpiCard({
  title,
  value,
  icon: Icon,
  trend,
  trendLabel,
  color = "primary",
  prefix = "",
  suffix = "",
  loading = false,
}: KpiCardProps) {
  const isPositive = trend !== undefined && trend >= 0;

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4 }}
      whileHover={{ y: -2 }}
    >
      <Card className="relative overflow-hidden border p-5 shadow-sm transition-shadow hover:shadow-md">
        <div className="flex items-start justify-between">
          <div className="space-y-2">
            <p className="text-sm font-medium text-muted-foreground">{title}</p>
            {loading ? (
              <div className="h-8 w-28 animate-pulse rounded bg-muted" />
            ) : (
              <motion.p
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                className="text-2xl font-bold tracking-tight"
              >
                {prefix}{typeof value === "number" ? value.toLocaleString("en-IN") : value}{suffix}
              </motion.p>
            )}
            {trend !== undefined && (
              <div className="flex items-center gap-1.5">
                <span className={cn("flex items-center text-xs font-medium", isPositive ? "text-emerald-600" : "text-red-500")}>
                  {isPositive ? <TrendingUp className="mr-0.5 h-3 w-3" /> : <TrendingDown className="mr-0.5 h-3 w-3" />}
                  {Math.abs(trend).toFixed(1)}%
                </span>
                {trendLabel && <span className="text-xs text-muted-foreground">{trendLabel}</span>}
              </div>
            )}
          </div>
          <div className={cn(
            "flex h-11 w-11 items-center justify-center rounded-xl",
            `bg-${color}/10 text-${color}`
          )}>
            <Icon className={cn("h-5 w-5", color === "primary" ? "text-primary" : `text-${color}`)} />
          </div>
        </div>
        <div className={cn(
          "absolute bottom-0 left-0 h-0.5 w-full",
          isPositive ? "bg-gradient-to-r from-emerald-500/40 to-emerald-500/10" : "bg-gradient-to-r from-red-500/40 to-red-500/10"
        )} />
      </Card>
    </motion.div>
  );
}
