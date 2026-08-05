"use client";

import { useState, useEffect } from "react";
import useSWR from "swr";
import { fetcher, apiUrl } from "@/lib/api";
import { motion, AnimatePresence } from "framer-motion";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Expand, ChevronLeft, ChevronRight, Bike, Star, Trophy } from "lucide-react";
import type { SalesVehiclesResponse } from "@/lib/types";
import { useVehicleImage } from "@/lib/images";

interface HeroCardProps {
  from: string;
  to: string;
}

const BG_IMAGE = "http://localhost:3001/bg/Background%20image.png";

function VehicleHeroImage({ name }: { name: string }) {
  const { src } = useVehicleImage(name);
  const [error, setError] = useState(false);
  useEffect(() => { setError(false); }, [src]);
  if (error) return <Bike className="h-20 w-20 text-white/30" />;
  return (
    <motion.img
      src={src}
      alt={name}
      className="relative z-10 h-auto w-full select-none object-contain"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.6, ease: "easeOut" }}
      onError={() => setError(true)}
      draggable={false}
    />
  );
}

function CarouselImage({ name }: { name: string }) {
  const { src } = useVehicleImage(name);
  const [error, setError] = useState(false);
  useEffect(() => { setError(false); }, [src]);
  if (error) return <Bike className="h-20 w-20 text-white/30" />;
  return (
    <motion.img
      src={src}
      alt={name}
      className="max-h-full max-w-full select-none object-contain"
      style={{ filter: "drop-shadow(0 10px 30px rgba(0,0,0,0.6))" }}
      initial={{ opacity: 0, scale: 0.9 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.3 }}
      onError={() => setError(true)}
      draggable={false}
    />
  );
}

export function HeroCard({ from, to }: HeroCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [currentIndex, setCurrentIndex] = useState(0);

  const { data, isLoading } = useSWR<SalesVehiclesResponse>(
    apiUrl("/sales/vehicles", { from, to }),
    fetcher
  );

  const vehicles = data?.vehicles || [];

  useEffect(() => {
    if (currentIndex >= vehicles.length) setCurrentIndex(0);
  }, [vehicles.length]);

  return (
    <>
      <Card className="relative overflow-hidden border-0 shadow-2xl" style={{ minHeight: 420 }}>
        {/* Layer 1: Dark gradient hero background */}
        <div className="absolute inset-0 bg-gradient-to-r from-gray-950 via-gray-900 to-gray-950" />

        {/* Layer 2: Studio background image (full cover, no container boundaries) */}
        <div
          className="absolute inset-0"
          style={{
            backgroundImage: `url(${BG_IMAGE})`,
            backgroundSize: "cover",
            backgroundPosition: "center",
            backgroundRepeat: "no-repeat",
            opacity: 0.25,
          }}
        />

        {/* Layer 2b: Glow ring centered behind the motorcycle */}
        <div
          className="absolute"
          style={{
            left: "72%",
            top: "50%",
            transform: "translate(-50%, -50%)",
            width: "min(75vw, 700px)",
            height: "min(75vw, 700px)",
            borderRadius: "50%",
            background:
              "radial-gradient(circle, rgba(255,255,255,0.15) 0%, rgba(255,255,255,0.08) 30%, rgba(37,99,235,0.10) 50%, transparent 72%)",
            pointerEvents: "none",
          }}
        />

        {isLoading ? (
          <div className="relative z-20 p-10">
            <Skeleton className="mb-3 h-5 w-48 bg-white/10" />
            <Skeleton className="mb-8 h-3 w-32 bg-white/10" />
            <div className="mt-10 flex gap-6">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i}>
                  <Skeleton className="mb-1.5 h-3 w-16 bg-white/10" />
                  <Skeleton className="h-6 w-24 bg-white/10" />
                </div>
              ))}
            </div>
          </div>
        ) : vehicles.length > 0 ? (
          <>
          <div className="relative z-20 flex h-full">
            {/* Left: Content area - 42% width */}
            <div className="flex w-[42%] flex-col justify-center px-6 py-6 md:px-10 lg:px-12">
              <div className="mb-1.5 flex items-center gap-1.5">
                <Trophy className="h-3.5 w-3.5 text-amber-400" />
                <span className="text-[11px] font-semibold tracking-widest uppercase text-amber-400/80">
                  Top Seller
                </span>
              </div>
              <h2 className="mb-0.5 text-xl font-bold leading-tight text-white md:text-2xl lg:text-3xl">
                {vehicles[currentIndex]?.name}
              </h2>
              <p className="mb-4 text-xs text-gray-400">Premium Motorcycle</p>

              <div className="mb-4 flex items-center gap-3">
                <div className="flex items-center gap-0.5">
                  <Star className="h-3 w-3 fill-amber-400 text-amber-400" />
                  <Star className="h-3 w-3 fill-amber-400 text-amber-400" />
                  <Star className="h-3 w-3 fill-amber-400 text-amber-400" />
                  <Star className="h-3 w-3 fill-amber-400 text-amber-400" />
                  <Star className="h-3 w-3 fill-amber-400/50 text-amber-400/50" />
                  <span className="ml-1 text-[11px] text-gray-500">4.8</span>
                </div>
                <Badge
                  variant="secondary"
                  className="border-0 bg-white/10 px-2.5 py-0 text-[11px] font-medium text-gray-300 backdrop-blur-sm"
                >
                  #{vehicles.findIndex((v) => v.name === vehicles[currentIndex]?.name) + 1} of{" "}
                  {vehicles.length}
                </Badge>
              </div>

              <div className="mb-4 flex gap-6">
                <div>
                  <p className="mb-0.5 text-[11px] font-medium tracking-wider text-gray-500 uppercase">
                    Qty Sold
                  </p>
                  <p className="text-base font-bold text-white">{vehicles[currentIndex]?.sales_qty}</p>
                </div>
                <div>
                  <p className="mb-0.5 text-[11px] font-medium tracking-wider text-gray-500 uppercase">
                    Total Value
                  </p>
                  <p className="text-base font-bold text-white">
                    ₹{vehicles[currentIndex]?.sales_val.toLocaleString("en-IN")}
                  </p>
                </div>
                <div>
                  <p className="mb-0.5 text-[11px] font-medium tracking-wider text-gray-500 uppercase">
                    Avg Price
                  </p>
                  <p className="text-base font-bold text-white">
                    ₹
                    {(vehicles[currentIndex] && vehicles[currentIndex]!.sales_val / (vehicles[currentIndex]!.sales_qty || 1)).toLocaleString("en-IN", {
                      maximumFractionDigits: 0,
                    })}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  className="h-8 w-8 rounded-full border-0 bg-white/10 p-0 text-white backdrop-blur-sm hover:bg-white/20 disabled:opacity-30"
                  onClick={() => setCurrentIndex((i) => Math.max(0, i - 1))}
                  disabled={currentIndex === 0}
                >
                  <ChevronLeft className="h-4 w-4" />
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  className="h-8 w-8 rounded-full border-0 bg-white/10 p-0 text-white backdrop-blur-sm hover:bg-white/20 disabled:opacity-30"
                  onClick={() => setCurrentIndex((i) => Math.min(vehicles.length - 1, i + 1))}
                  disabled={currentIndex >= vehicles.length - 1}
                >
                  <ChevronRight className="h-4 w-4" />
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  className="gap-1.5 rounded-full border-0 bg-white/10 px-4 text-[11px] font-medium text-white backdrop-blur-sm hover:bg-white/20"
                  onClick={() => setExpanded(true)}
                >
                  <Expand className="h-3.5 w-3.5" />
                  View Gallery
                </Button>
              </div>
            </div>

            {/* Right: Empty spacer to maintain 58% width balance */}
            <div className="w-[58%]" />
          </div>

          {/* Motorcycle: absolute positioned on the right side */}
          <div
            className="absolute pointer-events-none"
            style={{
              right: "6%",
              bottom: "7%",
              width: "46%",
              zIndex: 15,
              transform: "translate(-20px, 30px) scale(1.4)",
            }}
          >
            <div className="relative">
              <VehicleHeroImage name={vehicles[currentIndex]?.name || ""} />

              {/* Soft shadow beneath tyres */}
              <div
                className="absolute -bottom-2 left-[8%] right-[8%] h-7 rounded-full bg-black/30"
                style={{ filter: "blur(28px)", transform: "translateY(6px)" }}
              />

              {/* Floor reflection */}
              <div
                className="absolute -bottom-7 left-0 right-0 h-24"
                style={{
                  background:
                    "linear-gradient(to top, rgba(255,255,255,0.06) 0%, transparent 100%)",
                  WebkitMaskImage:
                    "linear-gradient(to top, rgba(0,0,0,0.35) 0%, transparent 100%)",
                  maskImage:
                    "linear-gradient(to top, rgba(0,0,0,0.35) 0%, transparent 100%)",
                  transform: "scaleY(-1)",
                  pointerEvents: "none",
                  opacity: 0.18,
                  filter: "blur(4px)",
                }}
              />
            </div>
          </div>
          </>
        ) : (
          <div className="relative z-20 flex h-full items-center justify-center">
            <p className="text-sm text-gray-500">No sales data available</p>
          </div>
        )}
      </Card>

      <AnimatePresence>
        {expanded && vehicles.length > 0 && (
          <Dialog open={expanded} onOpenChange={setExpanded}>
            <DialogContent className="max-w-5xl border-0 bg-gray-950/95 p-0 backdrop-blur-xl">
              <div className="relative flex h-[75vh] items-center justify-center">
                <Button
                  variant="ghost"
                  size="icon"
                  className="absolute left-3 top-1/2 z-10 h-12 w-12 -translate-y-1/2 rounded-full bg-white/5 text-white/70 backdrop-blur-sm hover:bg-white/10 hover:text-white"
                  onClick={() => setCurrentIndex((i) => Math.max(0, i - 1))}
                  disabled={currentIndex === 0}
                >
                  <ChevronLeft className="h-6 w-6" />
                </Button>

                <div className="flex h-full w-full items-center justify-center p-8">
                  <CarouselImage name={vehicles[currentIndex]?.name || ""} />
                </div>

                <Button
                  variant="ghost"
                  size="icon"
                  className="absolute right-3 top-1/2 z-10 h-12 w-12 -translate-y-1/2 rounded-full bg-white/5 text-white/70 backdrop-blur-sm hover:bg-white/10 hover:text-white"
                  onClick={() => setCurrentIndex((i) => Math.min(vehicles.length - 1, i + 1))}
                  disabled={currentIndex >= vehicles.length - 1}
                >
                  <ChevronRight className="h-6 w-6" />
                </Button>

                <div className="absolute bottom-5 left-1/2 -translate-x-1/2 rounded-full bg-white/10 px-5 py-2 text-sm text-white/90 backdrop-blur-sm">
                  {vehicles[currentIndex]?.name}
                  <span className="ml-2 text-white/50">
                    {currentIndex + 1} / {vehicles.length}
                  </span>
                </div>
              </div>
            </DialogContent>
          </Dialog>
        )}
      </AnimatePresence>
    </>
  );
}
