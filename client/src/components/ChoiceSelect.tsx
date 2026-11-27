import { useEffect, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

export interface Choice {
  value: string;
  label: string;
}

interface ChoiceSelectProps {
  id: string;
  value: string | undefined;
  options: Choice[];
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  invalid?: boolean;
  "aria-label"?: string;
}

/** True on phones and tablets (touch is the main input). */
function useTouchScreen() {
  const query = "(pointer: coarse)";
  // Starts false so the prerendered page and the first browser render match; switches right after loading.
  const [touch, setTouch] = useState(false);
  useEffect(() => {
    const m = window.matchMedia?.(query);
    if (!m) return;
    const onChange = () => setTouch(m.matches);
    onChange();
    m.addEventListener?.("change", onChange);
    return () => m.removeEventListener?.("change", onChange);
  }, []);
  return touch;
}

/**
 * A dropdown that uses the phone's own picker on touch screens (the styled one was hard to tap on iPhones:
 * Clarity showed repeated taps on the Age box) and the styled dropdown on computers.
 */
export function ChoiceSelect({ id, value, options, onChange, placeholder = "Choose…", className, invalid, ...rest }: ChoiceSelectProps) {
  const touch = useTouchScreen();
  const invalidRing = invalid && "border-destructive ring-2 ring-destructive/30";

  if (touch) {
    return (
      <div className={cn("relative", className)}>
        <select
          id={id}
          aria-label={rest["aria-label"]}
          aria-invalid={invalid || undefined}
          value={value ?? ""}
          onChange={(e) => e.target.value && onChange(e.target.value)}
          // 16px text stops iPhones zooming in when the picker opens.
          className={cn(
            "h-10 w-full appearance-none rounded-md border border-input bg-background pl-3 pr-9 text-base focus:outline-none focus:ring-2 focus:ring-ring",
            !value && "text-muted-foreground",
            invalidRing,
          )}
        >
          <option value="" disabled>
            {placeholder}
          </option>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <ChevronDown className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 opacity-50" aria-hidden />
      </div>
    );
  }

  return (
    <Select value={value || undefined} onValueChange={onChange}>
      <SelectTrigger id={id} aria-label={rest["aria-label"]} aria-invalid={invalid || undefined} className={cn(className, invalidRing)}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
