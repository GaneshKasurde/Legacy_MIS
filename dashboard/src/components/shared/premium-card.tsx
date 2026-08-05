"use client";

import { motion } from "framer-motion";
import { cn } from "@/lib/utils";

interface PremiumCardProps {
  title: string;
  subtitle?: string;
  image?: string;
  stats?: { label: string; value: string | number }[];
  children?: React.ReactNode;
  onClick?: () => void;
  className?: string;
}

export function PremiumCard({ title, subtitle, image, stats, children, onClick, className }: PremiumCardProps) {
  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.95 }}
      animate={{ opacity: 1, scale: 1 }}
      whileHover={{ y: -4 }}
      transition={{ duration: 0.3 }}
      onClick={onClick}
      className={cn(
        "group relative cursor-pointer overflow-hidden rounded-xl border bg-card shadow-sm transition-all hover:shadow-lg",
        className
      )}
    >
      {image && (
        <div className="relative aspect-[4/3] overflow-hidden bg-muted">
          <img
            src={image}
            alt={title}
            className="h-full w-full object-contain p-4 transition-transform duration-500 group-hover:scale-105"
            loading="lazy"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-black/10 to-transparent" />
        </div>
      )}
      <div className="p-4">
        <h4 className="font-semibold leading-tight">{title}</h4>
        {subtitle && <p className="mt-0.5 text-xs text-muted-foreground">{subtitle}</p>}
        {stats && (
          <div className="mt-3 grid grid-cols-2 gap-2">
            {stats.map((stat) => (
              <div key={stat.label}>
                <p className="text-[11px] text-muted-foreground">{stat.label}</p>
                <p className="text-sm font-semibold tabular-nums">{stat.value}</p>
              </div>
            ))}
          </div>
        )}
        {children}
      </div>
    </motion.div>
  );
}
