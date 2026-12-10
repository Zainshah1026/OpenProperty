import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { Card } from "@/components/ui/card";
import { api } from "@/api";
import { cn } from "@/lib/utils";
import type { Property, WorkOrder } from "@/types";
import { buildBuildings, caption, CITY_MODES, LEGEND, TONE_CSS, type CityMode, type Tone } from "./portfolio-model";

// three.js is ~150 kB gzipped: load it only when this card is on screen.
const PortfolioScene = lazy(() => import("./portfolio-scene"));


const MODE_KEY = "portfolio3d.mode";

function savedMode(): CityMode {
  try {
    const v = localStorage.getItem(MODE_KEY);
    if (CITY_MODES.some((m) => m.value === v)) return v as CityMode;
  } catch { /* storage blocked */ }
  return "live";
}

/**
 * "Your portfolio, live": every home as a little building on one street.
 * Lit windows are let units; pins over a roof flag missed rent, urgent
 * repairs and expired certificates. Click a building to open the home.
 */
export function PortfolioLive({ navigate, version }: { navigate: (to: string) => void; version: number }) {
  const [properties, setProperties] = useState<Property[] | null>(null);
  const [jobs, setJobs] = useState<WorkOrder[]>([]);
  const [mode, setMode] = useState<CityMode>(savedMode);

  useEffect(() => {
    let cancelled = false;
    api<{ properties: Property[] }>("GET", "/api/properties")
      .then((d) => { if (!cancelled) setProperties(d.properties); })
      .catch(() => { if (!cancelled) setProperties([]); });
    api<{ work_orders: WorkOrder[] }>("GET", "/api/work-orders")
      .then((d) => { if (!cancelled) setJobs(d.work_orders); })
      .catch(() => { /* repairs pins just won't show */ });
    return () => { cancelled = true; };
  }, [version]);

  useEffect(() => {
    try { localStorage.setItem(MODE_KEY, mode); } catch { /* storage blocked */ }
  }, [mode]);

  const buildings = useMemo(() => buildBuildings(properties ?? [], jobs), [properties, jobs]);
  const open = (id: number) => navigate(`/properties/${id}`);

  if (properties && properties.length === 0) return null;

  return (
    <Card className="overflow-hidden p-0">
      <div className="flex flex-wrap items-start justify-between gap-3 px-5 pb-3 pt-5">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Your portfolio, live</h2>
          <p className="text-sm text-muted-foreground">
            Drag to turn, pinch or Ctrl + scroll to zoom, click a building to open it
          </p>
        </div>
        <div role="group" aria-label="Colour the buildings by" className="flex max-w-full overflow-x-auto rounded-lg bg-muted p-1">
          {CITY_MODES.map((m) => (
            <button
              key={m.value}
              type="button"
              aria-pressed={mode === m.value}
              onClick={() => setMode(m.value)}
              className={cn(
                "shrink-0 whitespace-nowrap rounded-md px-3 py-1 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground",
                mode === m.value && "bg-card text-foreground shadow-sm",
              )}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>

      <div className="relative">
        {properties ? (
          <Suspense fallback={<SceneLoading />}>
            <PortfolioScene buildings={buildings} mode={mode} onOpen={open} className="h-[340px] md:h-[440px]" />
          </Suspense>
        ) : (
          <SceneLoading />
        )}

        <ul className="pointer-events-none absolute bottom-3 left-3 flex max-w-[calc(100%-1.5rem)] flex-wrap gap-x-3 gap-y-1 rounded-lg border border-white/10 bg-black/60 px-3 py-1.5 text-xs text-white backdrop-blur-sm">
          {LEGEND[mode].map((l) => (
            <li key={l.label} className="flex items-center gap-1.5">
              <span
                className={cn("size-2.5 rounded-sm", l.tone === "dark" && "border border-white/50")}
                style={{ background: l.tone === "lit" ? "#ffc560" : l.tone === "dark" ? "transparent" : TONE_CSS[l.tone] }}
              />
              {l.label}
            </li>
          ))}
        </ul>
      </div>

      {/* The same homes as a list, for keyboards and screen readers. */}
      <ul className="sr-only">
        {buildings.map((b) => (
          <li key={b.id}>
            <button type="button" onClick={() => open(b.id)}>
              {b.name}: {caption(b, mode).text}
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function SceneLoading() {
  return (
    <div className="flex h-[340px] items-center justify-center text-sm text-muted-foreground md:h-[440px]">
      Building your street…
    </div>
  );
}
