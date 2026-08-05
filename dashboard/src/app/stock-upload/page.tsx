"use client";

import { useState, useRef } from "react";
import useSWR, { mutate } from "swr";
import { fetcher } from "@/lib/api";
import type { StockUploadResponse } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Upload, FileSpreadsheet, CheckCircle, XCircle } from "lucide-react";
import { motion } from "framer-motion";

export default function StockUploadPage() {
  const [uploading, setUploading] = useState(false);
  const [uploadResult, setUploadResult] = useState<{ success: boolean; message: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const { data, isLoading } = useSWR<StockUploadResponse>("/stock/uploaded", fetcher);

  const rows = data?.rows || [];

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setUploading(true);
    setUploadResult(null);

    const formData = new FormData();
    formData.append("file", file);

    try {
      const res = await fetch("http://localhost:3001/api/stock/upload", {
        method: "POST",
        body: formData,
      });
      const result = await res.json();
      setUploadResult({ success: res.ok, message: result.message || result.error || "Upload complete" });
      mutate("/stock/uploaded");
    } catch {
      setUploadResult({ success: false, message: "Upload failed" });
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  return (
    <div>
      <Card className="mb-6 border p-6 shadow-sm">
        <div className="flex flex-col items-center gap-4 text-center">
          <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-primary/10">
            <Upload className="h-8 w-8 text-primary" />
          </div>
          <div>
            <h2 className="text-lg font-semibold">Upload Stock File</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Upload Excel or CSV files to update stock inventory
            </p>
          </div>
          <div className="flex items-center gap-3">
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx,.xls,.csv"
              onChange={handleUpload}
              className="hidden"
              id="file-upload"
            />
            <Button disabled={uploading} onClick={() => fileRef.current?.click()}>
              {uploading ? <>Uploading...</> : <><FileSpreadsheet className="mr-2 h-4 w-4" /> Select File</>}
            </Button>
          </div>
          {uploadResult && (
            <motion.div
              initial={{ opacity: 0, y: -10 }}
              animate={{ opacity: 1, y: 0 }}
              className={uploadResult.success ? "text-emerald-600" : "text-red-500"}
            >
              <span className="inline-flex items-center gap-1.5 text-sm">
                {uploadResult.success ? <CheckCircle className="h-4 w-4" /> : <XCircle className="h-4 w-4" />}
                {uploadResult.message}
              </span>
            </motion.div>
          )}
        </div>
      </Card>

      <div className="overflow-hidden rounded-xl border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50">
            <tr>
              <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-muted-foreground">Month</th>
              <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground">Opening</th>
              <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wider text-muted-foreground">Closing</th>
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              Array.from({ length: 3 }).map((_, i) => (
                <tr key={i}>
                  {Array.from({ length: 3 }).map((_, j) => (
                    <td key={j} className="px-4 py-3"><div className="h-4 animate-pulse rounded bg-muted" /></td>
                  ))}
                </tr>
              ))
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={3} className="px-4 py-8 text-center text-muted-foreground">No uploaded stock data</td>
              </tr>
            ) : (
              rows.map((row, i) => (
                <tr key={i} className="border-b transition-colors hover:bg-muted/30">
                  <td className="px-4 py-3 font-medium">{row.month_date}</td>
                  <td className="px-4 py-3 text-right tabular-nums">₹{(row.opening_value || 0).toLocaleString("en-IN")}</td>
                  <td className="px-4 py-3 text-right tabular-nums">₹{(row.closing_value || 0).toLocaleString("en-IN")}</td>
                </tr>
              ))
            )}
          </tbody>
          {rows.length > 0 && (
            <tfoot className="bg-muted/30 font-semibold">
              <tr>
                <td className="px-4 py-3">Total</td>
                <td className="px-4 py-3 text-right tabular-nums">₹{(data?.total_opening || 0).toLocaleString("en-IN")}</td>
                <td className="px-4 py-3 text-right tabular-nums">₹{(data?.total_closing || 0).toLocaleString("en-IN")}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}
