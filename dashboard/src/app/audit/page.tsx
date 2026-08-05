"use client";

import useSWR from "swr";
import { fetcher } from "@/lib/api";
import type { AuditResponse, AuditCheck } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { KpiCard } from "@/components/shared/kpi-card";
import { SearchCheck, AlertTriangle, CheckCircle, XCircle, Info } from "lucide-react";
import { motion } from "framer-motion";

export default function AuditPage() {
  const { data, isLoading } = useSWR<AuditResponse>("/audit-holes", fetcher);

  const checks = data?.checks || [];
  const kpis = [
    { title: "Total Checks", value: data?.total ?? 0, icon: SearchCheck },
    { title: "Errors", value: data?.errors ?? 0, icon: XCircle },
    { title: "Warnings", value: data?.warnings ?? 0, icon: AlertTriangle },
    { title: "Info", value: data?.infos ?? 0, icon: Info },
  ];

  const statusColor = (status: string) => {
    switch (status) {
      case "error": return "destructive";
      case "warn": return "secondary";
      case "info": return "outline";
      default: return "outline";
    }
  };

  const statusIcon = (status: string) => {
    switch (status) {
      case "error": return <XCircle className="h-4 w-4" />;
      case "warn": return <AlertTriangle className="h-4 w-4" />;
      case "info": return <Info className="h-4 w-4" />;
      default: return null;
    }
  };

  return (
    <div>
      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {kpis.map((kpi) => (
          <KpiCard key={kpi.title} {...kpi} loading={isLoading} />
        ))}
      </div>

      <div className="space-y-3">
        {isLoading
          ? Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="h-24 animate-pulse rounded-xl bg-muted" />
            ))
          : checks.length === 0
          ? (
            <Card className="p-8 text-center text-sm text-muted-foreground">
              No audit issues found
            </Card>
          ) : (
            checks.map((check, i) => (
              <motion.div
                key={check.check}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: i * 0.03 }}
              >
                <Card className="border p-4 shadow-sm transition-colors hover:bg-muted/30">
                  <div className="flex items-start justify-between">
                    <div className="flex items-start gap-3">
                      <div className={`mt-0.5 ${check.status === "error" ? "text-red-500" : check.status === "warn" ? "text-amber-500" : "text-blue-500"}`}>
                        {statusIcon(check.status)}
                      </div>
                      <div>
                        <h4 className="text-sm font-semibold">{check.check}</h4>
                        <p className="mt-0.5 text-sm text-muted-foreground">{check.msg}</p>
                        {check.rows && check.rows.length > 0 && check.rows.length <= 5 && (
                          <div className="mt-2 text-xs text-muted-foreground">
                            {JSON.stringify(check.rows.slice(0, 3))}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Badge variant={statusColor(check.status)} className="text-xs">
                        {check.status}
                      </Badge>
                      <span className="text-xs text-muted-foreground">{check.count}</span>
                    </div>
                  </div>
                </Card>
              </motion.div>
            ))
          )}
      </div>
    </div>
  );
}
