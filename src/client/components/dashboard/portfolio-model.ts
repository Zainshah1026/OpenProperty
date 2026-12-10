import type { Property, WorkOrder } from "@/types";
import { complianceState, type CertState } from "@/lib/portfolio";

/** The views the 3D portfolio can switch between. */
export type CityMode = "live" | "rent" | "repairs" | "compliance" | "empty";

export const CITY_MODES: { value: CityMode; label: string }[] = [
  { value: "live", label: "Live" },
  { value: "rent", label: "Rent" },
  { value: "repairs", label: "Repairs" },
  { value: "compliance", label: "Compliance" },
  { value: "empty", label: "Empty" },
];

export type BuildingKind = "block" | "terrace" | "semi" | "detached" | "bungalow" | "shop" | "maisonette";

/** Everything the scene needs to know about one home, worked out once. */
export interface Building {
  id: number;
  name: string;
  kind: BuildingKind;
  floors: number;
  /** Lettable units: rooms for an HMO, units for a block, otherwise 1. */
  total: number;
  let: number;
  vacant: boolean;
  eviction: boolean;
  /** missed = rent owed; agreed = paid late by arrangement. */
  rent: "ok" | "late" | "agreed" | "none";
  arrears: number;
  jobsOpen: number;
  jobsUrgent: number;
  cert: CertState;
}

/** Status colours, resolved from the app's door palette at runtime. */
export type Tone = "good" | "bad" | "warn" | "info" | "neutral" | "plum";

/**
 * The CSS colour for each tone. Mostly the app's door palette; "warn" is a
 * true amber because the coral door yellow is too close to red at pin size.
 */
export const TONE_CSS: Record<Tone, string> = {
  good: "var(--door-green)",
  bad: "var(--door-red)",
  warn: "#f2a516",
  info: "var(--info-solid)",
  plum: "var(--door-plum)",
  neutral: "var(--faint)",
};

const OPEN_JOB = new Set(["open", "assigned", "in_progress"]);

export function buildBuildings(properties: Property[], jobs: WorkOrder[]): Building[] {
  const byProperty = new Map<number, { open: number; urgent: number }>();
  for (const j of jobs) {
    if (!j.property_id || !OPEN_JOB.has(j.status)) continue;
    const e = byProperty.get(j.property_id) ?? { open: 0, urgent: 0 };
    e.open += 1;
    if (j.priority === "urgent" || j.priority === "high") e.urgent += 1;
    byProperty.set(j.property_id, e);
  }

  return properties.map((p) => {
    let total = 1;
    let letCount = p.occupancy === "vacant" ? 0 : 1;
    if ((p.room_count ?? 0) > 0) {
      total = p.room_count!;
      letCount = p.rooms_let ?? 0;
    } else if ((p.unit_count ?? 0) > 0) {
      total = p.unit_count!;
      letCount = p.occupied_count ?? 0;
    }
    if (p.occupancy === "vacant") letCount = 0;

    let kind: BuildingKind;
    switch (p.type) {
      case "flat": kind = total > 1 ? "block" : "maisonette"; break;
      case "maisonette": kind = "maisonette"; break;
      case "terraced": kind = "terrace"; break;
      case "semi_detached": kind = "semi"; break;
      case "detached": kind = "detached"; break;
      case "bungalow": kind = "bungalow"; break;
      case "commercial": kind = "shop"; break;
      default: kind = total > 2 ? "block" : "semi";
    }

    let floors: number;
    if (kind === "block") floors = Math.max(3, Math.min(9, Math.ceil(total / 2) + 1));
    else if (kind === "bungalow") floors = 1;
    else if (kind === "maisonette") floors = 3;
    else if (kind === "shop") floors = 2;
    else floors = p.hmo || total > 4 ? 3 : 2;

    const rent: Building["rent"] =
      p.rent_status === "missed" || p.arrears_amount > 0 ? "late"
      : p.rent_status === "in_arrears" ? "agreed"
      : p.rent_status === "ground_rent" || !p.rent_in ? "none"
      : "ok";

    const j = byProperty.get(p.id) ?? { open: 0, urgent: 0 };
    return {
      id: p.id,
      name: p.name,
      kind,
      floors,
      total,
      let: Math.min(letCount, total),
      vacant: p.occupancy === "vacant" || letCount < total,
      eviction: p.occupancy === "eviction",
      rent,
      arrears: p.arrears_amount || 0,
      jobsOpen: j.open,
      jobsUrgent: j.urgent,
      cert: complianceState(p),
    };
  });
}

/** What colour a building's walls lean toward in a given view (null = its own brick). */
export function wallTone(b: Building, mode: CityMode): Tone | null {
  switch (mode) {
    case "live": return null;
    case "rent": return b.rent === "late" ? "bad" : b.rent === "agreed" ? "info" : b.rent === "ok" ? "good" : "neutral";
    case "repairs": return b.jobsUrgent ? "bad" : b.jobsOpen ? "warn" : "good";
    case "compliance": return b.cert === "expired" ? "bad" : b.cert === "due_soon" ? "warn" : b.cert === "ok" ? "good" : "neutral";
    case "empty": return b.let === 0 ? "warn" : b.let < b.total ? "info" : "neutral";
  }
}

/** The pins floating over a roof in a given view. */
export function pins(b: Building, mode: CityMode): Tone[] {
  const out: Tone[] = [];
  const rent = b.rent === "late";
  const job = b.jobsUrgent > 0;
  const cert = b.cert === "expired";
  if ((mode === "live" || mode === "rent") && rent) out.push("bad");
  // In their own view these match the wall colour (red); in Live each issue keeps its own.
  if (mode === "live" && job) out.push("warn");
  if (mode === "repairs" && job) out.push("bad");
  if (mode === "live" && cert) out.push("plum");
  if (mode === "compliance" && cert) out.push("bad");
  if (mode === "empty" && b.let < b.total) out.push("warn");
  return out;
}

/** Whether a building is worth a label without hovering, in this view. */
export function notable(b: Building, mode: CityMode): boolean {
  return pins(b, mode).length > 0 || (mode === "live" && b.let < b.total) || (mode === "repairs" && b.jobsOpen > 0) || (mode === "compliance" && b.cert === "due_soon");
}

const pounds = (n: number) => `£${Math.round(n).toLocaleString("en-GB")}`;

/** The one-line status under a building's name. */
export function caption(b: Building, mode: CityMode): { tone: Tone; text: string } {
  switch (mode) {
    case "rent":
      if (b.rent === "late") return { tone: "bad", text: b.arrears ? `${pounds(b.arrears)} owed` : "Rent missed" };
      if (b.rent === "agreed") return { tone: "info", text: "Pays late (agreed)" };
      if (b.rent === "none") return { tone: "neutral", text: "No rent due" };
      return { tone: "good", text: "Paid up" };
    case "repairs":
      if (!b.jobsOpen) return { tone: "good", text: "No open jobs" };
      return { tone: b.jobsUrgent ? "bad" : "warn", text: `${b.jobsOpen} open${b.jobsUrgent ? `, ${b.jobsUrgent} urgent` : ""}` };
    case "compliance":
      return {
        expired: { tone: "bad" as Tone, text: "Certificate expired" },
        due_soon: { tone: "warn" as Tone, text: "Renewal due soon" },
        ok: { tone: "good" as Tone, text: "All in date" },
        missing: { tone: "neutral" as Tone, text: "No dates recorded" },
      }[b.cert];
    case "empty": {
      const empty = b.total - b.let;
      if (!empty) return { tone: "neutral", text: "Fully let" };
      return { tone: b.let ? "info" : "warn", text: b.total === 1 ? "Empty" : `${empty} of ${b.total} empty` };
    }
    default: {
      const tone: Tone = b.rent === "late" || b.cert === "expired" ? "bad" : b.jobsUrgent || b.let < b.total ? "warn" : "good";
      return { tone, text: b.eviction ? "Eviction in process" : `${b.let} of ${b.total} let` };
    }
  }
}

/** Legend rows for each view. */
export const LEGEND: Record<CityMode, { tone: Tone | "lit" | "dark"; label: string }[]> = {
  live: [
    { tone: "lit", label: "Let" },
    { tone: "dark", label: "Empty" },
    { tone: "bad", label: "Rent missed" },
    { tone: "warn", label: "Urgent repair" },
    { tone: "plum", label: "Certificate expired" },
  ],
  rent: [
    { tone: "good", label: "Paid up" },
    { tone: "info", label: "Pays late (agreed)" },
    { tone: "bad", label: "Rent missed" },
    { tone: "neutral", label: "No rent due" },
  ],
  repairs: [
    { tone: "good", label: "No open jobs" },
    { tone: "warn", label: "Open jobs" },
    { tone: "bad", label: "Urgent job" },
  ],
  compliance: [
    { tone: "good", label: "In date" },
    { tone: "warn", label: "Due in 60 days" },
    { tone: "bad", label: "Expired" },
    { tone: "neutral", label: "No dates" },
  ],
  empty: [
    { tone: "warn", label: "Fully empty" },
    { tone: "info", label: "Part empty" },
    { tone: "neutral", label: "Fully let" },
  ],
};
