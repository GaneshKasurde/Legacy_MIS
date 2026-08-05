"use client";

import { useState, useEffect, useCallback } from "react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { CalendarIcon, RotateCcw } from "lucide-react";
import { format } from "date-fns";
import { cn } from "@/lib/utils";

interface FilterBarProps {
  showBranch?: boolean;
  showGroup?: boolean;
  onFilterChange?: (filters: FilterValues) => void;
}

export interface FilterValues {
  fromDate?: Date;
  toDate?: Date;
  branch?: string;
  group?: string;
}

export function FilterBar({ showBranch, showGroup, onFilterChange }: FilterBarProps) {
  const [fromDate, setFromDate] = useState<Date | undefined>(undefined);
  const [toDate, setToDate] = useState<Date | undefined>(undefined);
  const [branch, setBranch] = useState("");
  const [group, setGroup] = useState("");

  const notify = useCallback(() => {
    onFilterChange?.({ fromDate, toDate, branch, group });
  }, [fromDate, toDate, branch, group, onFilterChange]);

  useEffect(() => { notify(); }, [notify]);

  const handleReset = useCallback(() => {
    setFromDate(undefined);
    setToDate(undefined);
    setBranch("");
    setGroup("");
  }, []);

  const filters = [
    { label: "From", value: fromDate, setValue: setFromDate },
    { label: "To", value: toDate, setValue: setToDate },
  ];

  return (
    <div className="mb-6 flex flex-wrap items-center gap-3 rounded-xl border bg-card p-4 shadow-sm">
      {filters.map(({ label, value, setValue }) => (
        <Popover key={label}>
          <PopoverTrigger>
            <Button
              variant="outline"
              className={cn(
                "h-9 justify-start gap-2 text-sm font-normal",
                !value && "text-muted-foreground"
              )}
            >
              <CalendarIcon className="h-4 w-4" />
              {value ? format(value, "dd MMM yyyy") : label}
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-auto p-0" align="start">
            <Calendar
              mode="single"
              selected={value}
              onSelect={(date) => { setValue(date); }}
            />
          </PopoverContent>
        </Popover>
      ))}

      {showBranch && (
        <Select value={branch} onValueChange={(v) => { setBranch(v ?? ""); }}>
          <SelectTrigger className="h-9 w-40">
            <SelectValue placeholder="Branch" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Branches</SelectItem>
          </SelectContent>
        </Select>
      )}

      {showGroup && (
        <Select value={group} onValueChange={(v) => { setGroup(v ?? ""); }}>
          <SelectTrigger className="h-9 w-40">
            <SelectValue placeholder="Group" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Groups</SelectItem>
          </SelectContent>
        </Select>
      )}

      <Button variant="ghost" size="icon" className="h-9 w-9" onClick={handleReset}>
        <RotateCcw className="h-4 w-4" />
      </Button>
    </div>
  );
}
