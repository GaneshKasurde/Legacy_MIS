import useSWR from "swr";
import type { BikeCatalogueResponse } from "@/lib/types";

const IMG_BASE = "http://localhost:3001";

const catalogueFetcher = (url: string) => fetch(url).then((r) => r.json());

function stripPunct(s: string): string {
  return s.replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
}

function cleanKey(s: string): string {
  return stripPunct(s.toLowerCase())
    .replace(/\b[cb]\d+\b/g, "")
    .replace(/\bnt\b/g, "")
    .trim();
}

function findBestMatch(name: string, lookup: Record<string, string>): string | undefined {
  const cleaned = cleanKey(name);

  // 1. Exact match
  if (lookup[cleaned]) return lookup[cleaned];

  // 2. Shorter-by-one-word (handles truncated DB names like "Graphite Gr")
  const words = cleaned.split(" ");
  for (let i = words.length - 1; i > 1; i--) {
    const sub = words.slice(0, i).join(" ");
    if (lookup[sub]) return lookup[sub];
  }

  // 3. Best fuzzy match by word overlap (Jaccard)
  const cleanWords = new Set(words.filter((w) => w.length > 1));
  let best: { studio: string; score: number } | null = null;

  for (const [key, studio] of Object.entries(lookup)) {
    const keyWords = key.split(" ").filter((w) => w.length > 1);
    const common = [...cleanWords].filter((w) => keyWords.includes(w)).length;
    const union = new Set([...cleanWords, ...keyWords]).size;
    const score = union > 0 ? common / union : 0;

    if (score >= 0.4 && (!best || score > best.score)) {
      best = { studio, score };
    }
  }

  return best?.studio;
}

function buildLookup(data: BikeCatalogueResponse | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  if (data?.models) {
    for (const model of data.models) {
      for (const v of model.variants || []) {
        const raw = `${model.name} - ${v.name}`.toLowerCase();
        map[raw] = v.studio;
        map[`${model.name} ${v.name}`.toLowerCase()] = v.studio;
        map[stripPunct(raw)] = v.studio;
        map[cleanKey(`${model.name} ${v.name}`)] = v.studio;
      }
    }
  }
  return map;
}

export function useVehicleImage(vehicleName: string): { src: string; isLoading: boolean } {
  const { data, isLoading } = useSWR<BikeCatalogueResponse>(
    "http://localhost:3001/api/bike-catalogue",
    catalogueFetcher,
    { dedupingInterval: 60000 }
  );
  const lookup = buildLookup(data);
  const studio = findBestMatch(vehicleName, lookup);
  if (studio) return { src: `${IMG_BASE}${studio}`, isLoading };
  const clean = vehicleName.replace(/[^a-zA-Z0-9\s]/g, "").trim().replace(/\s+/g, "_");
  return { src: `${IMG_BASE}/images/${clean}-removebg-preview.png`, isLoading };
}

export function imgUrl(path: string): string {
  if (path.startsWith("http")) return path;
  if (path.startsWith("/")) return `${IMG_BASE}${path}`;
  return `${IMG_BASE}/${path}`;
}
