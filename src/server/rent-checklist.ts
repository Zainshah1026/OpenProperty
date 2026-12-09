// Rent tick-off list: every rent the portfolio expects each month (whole
// homes, or room by room in shared houses), ticked off by hand when it
// arrives. Rent still not ticked a few days after it was due sends one
// notification (JARVIS_RENT_GRACE_DAYS, default 3; off with
// JARVIS_RENT_ALERTS=off).
//
// Rent we pay (rent to landlords on rent-to-rent homes, and ground rent) has
// its own list, ticked off the same way: a reminder the day before, a "Rent to
// pay today" on the day, and a nudge if it's still unticked two days later
// (JARVIS_RENT_OUT=off turns these off; JARVIS_RENT_OUT_DAYS_BEFORE, default 1).
//
// A notification only counts as sent once a phone has accepted it, so if no
// device is subscribed (or every push fails) it is tried again on the next run.

import type { Hono } from "hono";
import { get, query, run } from "./db";
import { getUser } from "./auth";
import { pushToAll } from "./jarvis";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyApp = Hono<any>;
type Env = Record<string, unknown>;

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const gbp = (n: number) => `£${Math.round(n).toLocaleString("en-GB")}`;

export interface RentItem {
  key: string;            // 'home:<id>' / 'room:<id>:<room>' for rent in, 'out:<id>' for rent we pay
  property_id: number;
  ref: string | null;
  home: string;
  who: string;            // room and tenant, or the tenant/agent label
  amount: number;
  due_date: string | null;
  paid: boolean;
  paid_amount: number | null;
  paid_on: string | null;
  ticked_by: string | null;
}

function londonToday() {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", hourCycle: "h23" })
      .formatToParts(new Date()).map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, month: `${p.year}-${p.month}`, hour: Number(p.hour) };
}

const roomKey = (pid: number, room: string | null, i: number) => `room:${pid}:${(room || `#${i + 1}`).trim().toLowerCase()}`;

export async function rentChecklist(month: string): Promise<RentItem[]> {
  const [y, m] = month.split("-").map(Number);
  const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const due = (d: number | null) => (d ? `${month}-${String(Math.min(d, dim)).padStart(2, "0")}` : null);
  type P = { id: number; ref: string | null; name: string; occupancy: string; rent_in: number; rent_in_day: number | null; tenant_label: string | null };
  type R = { property_id: number; room: string | null; tenant_name: string | null; rent: number; pay_day: number | null; rent_status: string | null };
  const props = await query<P>("SELECT id, ref, name, occupancy, rent_in, rent_in_day, tenant_label FROM properties");
  const rooms = await query<R>("SELECT property_id, room, tenant_name, rent, pay_day, rent_status FROM rooms ORDER BY sort, id");
  const ticks = await query<{ key: string; amount: number | null; paid_on: string | null; ticked_by: string | null }>("SELECT key, amount, paid_on, ticked_by FROM rent_ticks WHERE month = ?", [month]);
  const tick = new Map(ticks.map((t) => [t.key, t]));
  const out: RentItem[] = [];
  const add = (it: Omit<RentItem, "paid" | "paid_amount" | "paid_on" | "ticked_by">) => {
    const t = tick.get(it.key);
    out.push({ ...it, paid: !!t, paid_amount: t?.amount ?? null, paid_on: t?.paid_on ?? null, ticked_by: t?.ticked_by ?? null });
  };
  for (const p of props) {
    const paying = rooms.filter((r) => r.property_id === p.id).map((r, i) => ({ r, i })).filter(({ r }) => r.rent > 0 && r.rent_status !== "empty");
    if (paying.length) {
      for (const { r, i } of paying) {
        add({ key: roomKey(p.id, r.room, i), property_id: p.id, ref: p.ref, home: p.name, who: [r.room, r.tenant_name].filter(Boolean).join(" · ") || "Room", amount: r.rent, due_date: due(r.pay_day ?? p.rent_in_day) });
      }
    } else if (p.rent_in > 0 && p.occupancy !== "vacant") {
      add({ key: `home:${p.id}`, property_id: p.id, ref: p.ref, home: p.name, who: p.tenant_label || "Rent", amount: p.rent_in, due_date: due(p.rent_in_day) });
    }
  }
  return out.sort((a, b) => (a.due_date ?? "9999").localeCompare(b.due_date ?? "9999") || a.home.localeCompare(b.home));
}

const OUT_LABEL: Record<string, string> = { rent_to_rent: "Rent to landlord", ground_rent: "Ground rent" };

/** Rent we pay out each month: rent to landlords (rent-to-rent homes) and ground rent. */
export async function rentToPay(month: string): Promise<RentItem[]> {
  const [y, m] = month.split("-").map(Number);
  const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
  type P = { id: number; ref: string | null; name: string; deal_type: string; rent_out: number; payment_out_day: number | null; owner: string | null };
  const props = await query<P>(
    "SELECT id, ref, name, deal_type, rent_out, payment_out_day, owner FROM properties WHERE deal_type IN ('rent_to_rent', 'ground_rent') AND rent_out > 0",
  );
  const ticks = await query<{ key: string; amount: number | null; paid_on: string | null; ticked_by: string | null }>("SELECT key, amount, paid_on, ticked_by FROM rent_ticks WHERE month = ? AND key LIKE 'out:%'", [month]);
  const tick = new Map(ticks.map((t) => [t.key, t]));
  return props
    .map((p) => {
      const key = `out:${p.id}`;
      const t = tick.get(key);
      const label = OUT_LABEL[p.deal_type] ?? "Rent";
      return {
        key, property_id: p.id, ref: p.ref, home: p.name,
        who: p.owner?.trim() ? `${label} · ${p.owner.trim()}` : label,
        amount: p.rent_out,
        due_date: p.payment_out_day ? `${month}-${String(Math.min(p.payment_out_day, dim)).padStart(2, "0")}` : null,
        paid: !!t, paid_amount: t?.amount ?? null, paid_on: t?.paid_on ?? null, ticked_by: t?.ticked_by ?? null,
      };
    })
    .sort((a, b) => (a.due_date ?? "9999").localeCompare(b.due_date ?? "9999") || a.home.localeCompare(b.home));
}

const isOutKey = (key: string) => key.startsWith("out:");
const listFor = (month: string, key: string) => (isOutKey(key) ? rentToPay(month) : rentChecklist(month));

/** Push once per setting key, remembered only if at least one phone took it (so it's retried otherwise). */
async function pushOnce(env: Env, settingKey: string, today: string, msg: Parameters<typeof pushToAll>[1], what: string) {
  if (await get("SELECT 1 FROM settings WHERE key = ?", [settingKey])) return false;
  const sent = await pushToAll(env, msg).catch((err) => { console.error(`${what}: ${(err as Error).message}`); return 0; });
  if (!sent) {
    console.error(`${what}: no phone took "${msg.title}" (no devices subscribed, or every push failed). Will try again.`);
    return false;
  }
  await run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING", [settingKey, today]);
  return true;
}


/** Tick a rent off as received (or untick it). */
async function setRentTick(month: string, key: string, paid: boolean, by: string | null, amount?: number | null, paidOn?: string | null) {
  if (!paid) {
    await run("DELETE FROM rent_ticks WHERE month = ? AND key = ?", [month, key]);
    return;
  }
  const on = paidOn && /^\d{4}-\d{2}-\d{2}$/.test(paidOn) ? paidOn : londonToday().date;
  const amt = typeof amount === "number" && amount >= 0 ? amount : null;
  await run(
    `INSERT INTO rent_ticks (month, key, amount, paid_on, ticked_by) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(month, key) DO UPDATE SET amount = excluded.amount, paid_on = excluded.paid_on, ticked_by = excluded.ticked_by, ticked_at = datetime('now')`,
    [month, key, amt, on, by],
  );
}

async function ticksSince(today: string) {
  let since = (await get<{ value: string }>("SELECT value FROM settings WHERE key = 'rent_ticks_since'"))?.value;
  if (!since) {
    since = today;
    await run("INSERT INTO settings (key, value) VALUES ('rent_ticks_since', ?) ON CONFLICT(key) DO NOTHING", [since]);
  }
  return since;
}

const itemLabel = (it: RentItem) => `${it.ref ? `Ref ${it.ref} · ` : ""}${it.home}${it.who && it.who !== "Rent" ? ` (${it.who})` : ""}`;
const askUrl = (month: string, key: string) => `/rent/ask?month=${encodeURIComponent(month)}&key=${encodeURIComponent(key)}`;

/**
 * On the day a rent is due (from JARVIS_RENT_ASK_HOUR, default 17, London
 * time), one notification per rent asks whether it has come in, with
 * "Yes, paid" and "Not yet" buttons. Yes ticks it off without opening the
 * app; where a phone shows no buttons (iPhone), tapping opens a one-tap page.
 * Off with JARVIS_RENT_ASK=off. Rent left unticked still gets the late alert.
 */
export async function rentPaidAsksOnce(env: Env) {
  if (str(env.JARVIS_RENT_ASK).toLowerCase() === "off") return;
  const now = londonToday();
  const hour = Number(str(env.JARVIS_RENT_ASK_HOUR) || "17");
  if (now.hour < (Number.isFinite(hour) ? hour : 17) || now.hour >= 21) return;
  const since = await ticksSince(now.date);
  const due = (await rentChecklist(now.month)).filter((it) => !it.paid && it.due_date === now.date && it.due_date >= since);
  for (const it of due.slice(0, 20)) {
    await pushOnce(env, `rent_ask:${it.key}@${it.due_date}`, now.date, {
      title: "Has this rent come in?",
      body: `${itemLabel(it)}: ${gbp(it.amount)} due today`,
      url: askUrl(now.month, it.key),
      tag: `rent-ask-${it.key}-${it.due_date}`,
      rentMonth: now.month,
      rentKey: it.key,
    }, "Rent ask");
  }
}

const esc = (v: string) => v.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

function askPage(title: string, inner: string) {
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>${esc(title)}</title><link rel="icon" href="/brand/favicon.svg"><meta name="theme-color" content="#1a1a1a">
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;600;800&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}body{margin:0;font:16px/1.5 "Plus Jakarta Sans",system-ui,sans-serif;background:#fff8f5;color:#1a1a1a;min-height:100vh;display:grid;place-items:center;padding:20px}
.card{width:100%;max-width:420px;background:#fff;border-radius:20px;padding:24px;box-shadow:0 0 0 1px #f0dfd9,0 16px 40px -20px rgba(120,40,60,.35)}
.head{display:flex;align-items:center;gap:10px;font-weight:800;margin-bottom:18px}.head img{width:32px;height:32px;border-radius:9px}
h1{font-size:24px;line-height:1.2;margin:0 0 6px;font-weight:800;letter-spacing:-.01em}p{margin:0 0 6px;color:#5e5960}.amt{font-size:32px;font-weight:800;color:#1a1a1a;margin:12px 0 4px}
form{display:grid;gap:10px;margin-top:20px}button,a.btn{display:block;width:100%;min-height:56px;border:0;border-radius:14px;font:inherit;font-size:18px;font-weight:800;cursor:pointer;text-align:center;text-decoration:none;line-height:56px}
.row{border-top:1px solid #f0dfd9;padding:16px 0}.row:first-of-type{border-top:0}.row h2{font-size:17px;margin:0 0 2px}.row form{grid-template-columns:1fr 1fr;margin-top:12px}.row .amt{font-size:22px;margin:4px 0}.tick{color:#1f8a4c;font-weight:800}.sec{font-size:13px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;color:#8a7f86;margin:22px 0 4px}
.yes{background:#c8226f;color:#fff}.no{background:#fbede8;color:#1a1a1a}a.btn{background:#1a1a1a;color:#fff;margin-top:20px}.done{font-size:44px;line-height:1}
@media (prefers-color-scheme:dark){body{background:#141214;color:#f3ecee}.card{background:#1c191c;box-shadow:0 0 0 1px #352d33}p{color:#b3a9ae}.amt{color:#f3ecee}.no{background:#252025;color:#f3ecee}a.btn{background:#f3ecee;color:#1a1a1a}}
</style></head><body><main class="card"><div class="head"><img src="/brand/favicon.svg" alt="">Jarvis</div>${inner}</main></body></html>`;
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 86_400_000);
const prevMonth = (month: string) => { const [y, m] = month.split("-").map(Number); const d = new Date(Date.UTC(y, m - 2, 1)); return d.toISOString().slice(0, 7); };

/** One notification for rent that's a few days late and not ticked off. Runs hourly; acts from 9am London. */
export async function rentLateAlertsOnce(env: Env) {
  if (str(env.JARVIS_RENT_ALERTS).toLowerCase() === "off") return;
  const now = londonToday();
  if (now.hour < 9 || now.hour >= 21) return;
  const grace = Math.max(0, Number(str(env.JARVIS_RENT_GRACE_DAYS) || "3"));
  // Only alert on rent due from the day this feature went live, so old months don't flood in.
  const since = await ticksSince(now.date);
  const items = [...(await rentChecklist(prevMonth(now.month))), ...(await rentChecklist(now.month))];
  const late: RentItem[] = [];
  for (const it of items) {
    if (it.paid || !it.due_date || it.due_date < since) continue;
    const gap = daysBetween(now.date, it.due_date);
    if (gap < grace || gap > 31) continue;
    if (await get("SELECT 1 FROM settings WHERE key = ?", [`rent_late:${it.key}@${it.due_date}`])) continue;
    late.push(it);
  }
  await sendGrouped(env, late, now.date, "rent_late", {
    title: (n) => `Jarvis: rent not ticked off (${n})`, url: "/rent/today", tag: `rent-late-${now.date}`, urgent: true, what: "Rent alert",
  });
}

const lineFor = (e: RentItem) => `${e.ref ? `Ref ${e.ref}` : e.home} ${e.who !== "Rent" ? `(${e.who}) ` : ""}${gbp(e.amount)}, due ${e.due_date!.slice(8)}/${e.due_date!.slice(5, 7)}`;

/** One notification listing several rents; each is marked as told only once a phone took it. */
async function sendGrouped(env: Env, items: RentItem[], today: string, prefix: string, o: { title: (n: number) => string; url: string; tag: string; urgent?: boolean; what: string }) {
  if (!items.length) return;
  const body = items.slice(0, 5).map(lineFor).join("; ") + (items.length > 5 ? ` +${items.length - 5} more` : "");
  const sent = await pushToAll(env, { title: o.title(items.length), body, url: o.url, tag: o.tag, urgent: o.urgent }).catch((err) => { console.error(`${o.what}: ${(err as Error).message}`); return 0; });
  if (!sent) {
    console.error(`${o.what}: no phone took the notification (no devices subscribed, or every push failed). Will try again.`);
    return;
  }
  for (const it of items) await run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING", [`${prefix}:${it.key}@${it.due_date}`, today]);
}

const nextMonth = (month: string) => { const [y, m] = month.split("-").map(Number); return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7); };

/**
 * Rent we pay. From 9am London: before it's due, a reminder; on the day,
 * "Rent to pay today" with Yes, paid / Not yet; two days after, a nudge if
 * it still isn't ticked off. Runs every 15 minutes.
 */
export async function rentOutRemindersOnce(env: Env) {
  if (str(env.JARVIS_RENT_OUT).toLowerCase() === "off") return;
  const now = londonToday();
  if (now.hour < 9 || now.hour >= 21) return;
  // Only nudge about payments due from the day this went live, so last month's (never ticked) don't flood in.
  let since = (await get<{ value: string }>("SELECT value FROM settings WHERE key = 'rent_out_since'"))?.value;
  if (!since) {
    since = now.date;
    await run("INSERT INTO settings (key, value) VALUES ('rent_out_since', ?) ON CONFLICT(key) DO NOTHING", [since]);
  }
  const before = Math.max(0, Math.min(14, Number(str(env.JARVIS_RENT_OUT_DAYS_BEFORE) || "1") || 0));
  const items = [...(await rentToPay(prevMonth(now.month))), ...(await rentToPay(now.month)), ...(await rentToPay(nextMonth(now.month)))]
    .filter((it) => !it.paid && it.due_date);

  // Coming up: one notification for everything due in the next few days.
  if (before) {
    const soon: RentItem[] = [];
    for (const it of items) {
      const gap = daysBetween(it.due_date!, now.date);
      if (gap < 1 || gap > before) continue;
      if (await get("SELECT 1 FROM settings WHERE key = ?", [`rent_out_soon:${it.key}@${it.due_date}`])) continue;
      soon.push(it);
    }
    await sendGrouped(env, soon, now.date, "rent_out_soon", {
      title: (n) => `Rent to pay ${before === 1 ? "tomorrow" : "soon"}${n > 1 ? ` (${n})` : ""}`, url: "/rent#to-pay", tag: `rent-out-soon-${now.date}`, what: "Rent to pay reminder",
    });
  }

  // Due today: one notification each, with Yes, paid / Not yet.
  for (const it of items.filter((x) => x.due_date === now.date).slice(0, 20)) {
    await pushOnce(env, `rent_out_ask:${it.key}@${it.due_date}`, now.date, {
      title: "Rent to pay today",
      body: `${itemLabel(it)}: ${gbp(it.amount)}. Has it been paid?`,
      url: askUrl(now.month, it.key),
      tag: `rent-out-ask-${it.key}-${it.due_date}`,
      rentMonth: now.month,
      rentKey: it.key,
    }, "Rent to pay ask");
  }

  // Still not ticked two days later (only for payments due since this went live).
  const late: RentItem[] = [];
  for (const it of items) {
    if (it.due_date! < since) continue;
    const gap = daysBetween(now.date, it.due_date!);
    if (gap < 2 || gap > 31) continue;
    if (await get("SELECT 1 FROM settings WHERE key = ?", [`rent_out_late:${it.key}@${it.due_date}`])) continue;
    late.push(it);
  }
  await sendGrouped(env, late, now.date, "rent_out_late", {
    title: (n) => `Jarvis: rent to pay not ticked off (${n})`, url: "/rent#to-pay", tag: `rent-out-late-${now.date}`, urgent: true, what: "Rent to pay alert",
  });
}

export function registerRentChecklistRoutes(app: AnyApp) {

  // The page a rent notification opens: one tap to tick it off.
  const findItem = async (month: string, key: string) =>
    /^\d{4}-\d{2}$/.test(month) && /^(home|room|out):/.test(key) ? (await listFor(month, key)).find((i) => i.key === key) ?? null : null;

  app.get("/rent/ask", async (c) => {
    const month = c.req.query("month") ?? "";
    const key = c.req.query("key") ?? "";
    const it = await findItem(month, key);
    if (!it) return c.html(askPage("Rent", `<h1>Couldn't find that rent</h1><p>It may have been changed in the sheet.</p><a class="btn" href="/rent">Open the rent list</a>`), 404);
    const q = isOutKey(key) ? "Has this rent been paid?" : "Has this rent come in?";
    if (it.paid) return c.html(askPage("Rent", `<div class="done">✓</div><h1>Already ticked off</h1><p>${esc(itemLabel(it))}</p><p>${gbp(it.paid_amount ?? it.amount)} on ${esc(it.paid_on ?? "")}${it.ticked_by ? ` by ${esc(it.ticked_by)}` : ""}.</p><a class="btn" href="/rent">Open the rent list</a>`));
    return c.html(askPage(q, `<h1>${q}</h1><p>${esc(itemLabel(it))}</p><div class="amt">${gbp(it.amount)}</div><p>Due ${esc(it.due_date ?? "")}</p>
<form method="post" action="/rent/ask"><input type="hidden" name="month" value="${esc(month)}"><input type="hidden" name="key" value="${esc(key)}">
<button class="yes" name="answer" value="paid">✓ Yes, paid</button><button class="no" name="answer" value="not-yet">Not yet</button></form>`));
  });

  // Every rent due today, and any still not in, each with Yes / Not yet.
  // Rent notifications open this page.
  app.get("/rent/today", async (c) => {
    const now = londonToday();
    const since = await ticksSince(now.date);
    const all = [...(await rentChecklist(prevMonth(now.month))), ...(await rentChecklist(now.month))].filter((it) => it.due_date);
    const today = all.filter((it) => it.due_date === now.date);
    const late = all.filter((it) => !it.paid && it.due_date! < now.date && it.due_date! >= since && daysBetween(now.date, it.due_date!) <= 31);
    const row = (it: RentItem) => {
      const month = it.due_date!.slice(0, 7);
      const head = `<h2>${esc(itemLabel(it))}</h2><div class="amt">${gbp(it.amount)}</div><p>Due ${esc(it.due_date!.slice(8))}/${esc(it.due_date!.slice(5, 7))}</p>`;
      if (it.paid) return `<div class="row">${head}<p class="tick">✓ Paid${it.paid_on ? ` ${esc(it.paid_on.slice(8))}/${esc(it.paid_on.slice(5, 7))}` : ""}${it.ticked_by ? ` · ${esc(it.ticked_by)}` : ""}</p></div>`;
      return `<div class="row">${head}<form method="post" action="/rent/ask"><input type="hidden" name="month" value="${esc(month)}"><input type="hidden" name="key" value="${esc(it.key)}"><input type="hidden" name="back" value="today">
<button class="yes" name="answer" value="paid">✓ Yes</button><button class="no" name="answer" value="not-yet">Not yet</button></form></div>`;
    };
    const parts = [`<h1>Has the rent come in?</h1>`];
    parts.push(`<div class="sec">Due today</div>`, today.length ? today.map(row).join("") : `<p>No rent is due today.</p>`);
    if (late.length) parts.push(`<div class="sec">Still not in</div>`, late.map(row).join(""));
    parts.push(`<a class="btn" href="/rent">Open the rent list</a>`);
    return c.html(askPage("Has the rent come in?", parts.join("")));
  });

  app.post("/rent/ask", async (c) => {
    const form = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
    const month = String(form.month ?? "");
    const key = String(form.key ?? "");
    const it = await findItem(month, key);
    if (!it) return c.html(askPage("Rent", `<h1>Couldn't find that rent</h1><a class="btn" href="/rent">Open the rent list</a>`), 404);
    if (form.back === "today") {
      if (form.answer === "paid") await setRentTick(month, key, true, getUser(c)?.name ?? null);
      return c.redirect("/rent/today", 303);
    }
    if (form.answer === "paid") {
      await setRentTick(month, key, true, getUser(c)?.name ?? null);
      return c.html(askPage("Ticked off", `<div class="done">✓</div><h1>Ticked off</h1><p>${esc(itemLabel(it))}: ${gbp(it.amount)} ${isOutKey(key) ? "paid" : "received"} today.</p><a class="btn" href="/rent">Open the rent list</a>`));
    }
    return c.html(askPage("Not yet", `<h1>Okay, left unticked</h1><p>${esc(itemLabel(it))}. If it still isn't ticked off in a few days, Jarvis will remind you.</p><a class="btn" href="/rent">Open the rent list</a>`));
  });

  app.get("/api/rent-checklist", async (c) => {
    const month = c.req.query("month") ?? londonToday().month;
    if (!/^\d{4}-\d{2}$/.test(month)) return c.json({ error: "month must be YYYY-MM" }, 400);
    const items = c.req.query("kind") === "out" ? await rentToPay(month) : await rentChecklist(month);
    return c.json({ month, today: londonToday().date, items });
  });

  app.put("/api/rent-checklist", async (c) => {
    const b = await c.req.json<{ month?: string; key?: string; paid?: boolean; amount?: number | null; paid_on?: string | null }>().catch(() => ({} as Record<string, never>));
    const { month, key } = b;
    if (!month || !/^\d{4}-\d{2}$/.test(month) || !key || !/^(home|room|out):/.test(key)) return c.json({ error: "month and key are needed" }, 400);
    await setRentTick(month, key, b.paid !== false, getUser(c)?.name ?? null, b.amount, b.paid_on);
    const item = (await listFor(month, key)).find((i) => i.key === key) ?? null;
    return c.json({ item });
  });
}
