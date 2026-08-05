"use client";

import { useState } from "react";
import useSWR from "swr";
import { fetcher } from "@/lib/api";
import type { BikeCatalogueResponse } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Search, ChevronLeft, ChevronRight, Bike } from "lucide-react";
import { Button } from "@/components/ui/button";
import { motion, AnimatePresence } from "framer-motion";
import { imgUrl } from "@/lib/images";

interface GalleryImage {
  label: string;
  url: string;
}

export default function GalleryPage() {
  const [search, setSearch] = useState("");
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);

  const { data, isLoading } = useSWR<BikeCatalogueResponse>("/bike-catalogue", fetcher);
  const models = data?.models || [];

  const allImages: GalleryImage[] = models.flatMap((m) =>
    (m.variants || []).map((v) => ({
      label: `${m.name} - ${v.name}`,
      url: imgUrl(v.studio),
    }))
  );

  const filtered = search
    ? allImages.filter((img) => img.label.toLowerCase().includes(search.toLowerCase()))
    : allImages;

  return (
    <div>
      <div className="relative mb-6 max-w-sm">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          placeholder="Search vehicles..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="h-10 pl-9"
        />
      </div>

      {isLoading ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {Array.from({ length: 15 }).map((_, i) => (
            <div key={i} className="aspect-[3/4] animate-pulse rounded-xl bg-muted" />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {filtered.map((img, i) => (
            <motion.div
              key={`${img.label}-${i}`}
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ delay: i * 0.02 }}
              layout
            >
              <Card
                className="group cursor-pointer overflow-hidden border shadow-sm transition-all hover:shadow-lg"
                onClick={() => setSelectedIndex(i)}
              >
                <div className="relative flex aspect-[3/4] items-center justify-center bg-muted/30 p-4">
                  <img
                    src={img.url}
                    alt={img.label}
                    className="h-full w-full object-contain transition-transform duration-500 group-hover:scale-110"
                    loading="lazy"
                    onError={(e) => {
                      (e.target as HTMLImageElement).style.display = "none";
                      const parent = (e.target as HTMLImageElement).parentElement;
                      if (parent && !parent.querySelector(".fallback-icon")) {
                        const icon = document.createElement("div");
                        icon.className = "fallback-icon";
                        icon.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" class="text-muted-foreground/30"><path d="M5.5 20H8l4-7 3 5 2-3 3.5 5"/><circle cx="18" cy="5" r="1"/></svg>';
                        parent.appendChild(icon);
                      }
                    }}
                  />
                </div>
                <div className="p-3">
                  <p className="truncate text-sm font-medium">{img.label}</p>
                </div>
              </Card>
            </motion.div>
          ))}
        </div>
      )}

      <AnimatePresence>
        {selectedIndex !== null && (
          <Dialog open={true} onOpenChange={() => setSelectedIndex(null)}>
            <DialogContent className="max-w-4xl bg-black/95">
              <div className="relative flex h-[70vh] items-center justify-center">
                <Button
                  variant="ghost"
                  size="icon"
                  className="absolute left-2 top-1/2 z-10 h-10 w-10 -translate-y-1/2 rounded-full bg-white/10 text-white hover:bg-white/20"
                  onClick={() => setSelectedIndex(Math.max(0, selectedIndex - 1))}
                  disabled={selectedIndex === 0}
                >
                  <ChevronLeft className="h-6 w-6" />
                </Button>

                <motion.img
                  key={selectedIndex}
                  src={filtered[selectedIndex]?.url}
                  alt={filtered[selectedIndex]?.label}
                  className="max-h-full max-w-full object-contain"
                  initial={{ opacity: 0, scale: 0.9 }}
                  animate={{ opacity: 1, scale: 1 }}
                  onError={(e) => {
                    (e.target as HTMLImageElement).style.display = "none";
                  }}
                />

                <Button
                  variant="ghost"
                  size="icon"
                  className="absolute right-2 top-1/2 z-10 h-10 w-10 -translate-y-1/2 rounded-full bg-white/10 text-white hover:bg-white/20"
                  onClick={() => setSelectedIndex(Math.min(filtered.length - 1, selectedIndex + 1))}
                  disabled={selectedIndex >= filtered.length - 1}
                >
                  <ChevronRight className="h-6 w-6" />
                </Button>

                <div className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full bg-white/20 px-4 py-1.5 text-sm text-white backdrop-blur-sm">
                  {filtered[selectedIndex]?.label}
                  <span className="ml-2 opacity-70">{selectedIndex + 1} / {filtered.length}</span>
                </div>
              </div>
            </DialogContent>
          </Dialog>
        )}
      </AnimatePresence>
    </div>
  );
}
