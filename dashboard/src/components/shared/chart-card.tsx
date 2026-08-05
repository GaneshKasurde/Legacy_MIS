"use client";

import { motion } from "framer-motion";
import { Card } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { useState } from "react";

interface ChartCardProps {
  title: string;
  tabs?: { label: string; value: string }[];
  onTabChange?: (value: string) => void;
  children: React.ReactNode;
  className?: string;
}

export function ChartCard({ title, tabs, onTabChange, children, className }: ChartCardProps) {
  const [activeTab, setActiveTab] = useState(tabs?.[0]?.value || "");

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, delay: 0.1 }}
    >
      <Card className={cn("overflow-hidden border p-5 shadow-sm", className)}>
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-base font-semibold">{title}</h3>
          {tabs && tabs.length > 0 && (
            <Tabs
              value={activeTab}
              onValueChange={(v) => {
                setActiveTab(v);
                onTabChange?.(v);
              }}
            >
              <TabsList className="h-8">
                {tabs.map((tab) => (
                  <TabsTrigger key={tab.value} value={tab.value} className="px-3 text-xs">
                    {tab.label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          )}
        </div>
        {children}
      </Card>
    </motion.div>
  );
}
