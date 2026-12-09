// Node entry point, for hosts such as Render that run a plain Node process.
//
// It serves the same Hono app as the Cloudflare Worker, with the database in a
// SQLite file (node:sqlite, built into Node 22+) and the built React app served
// from dist/. Set DATABASE_PATH to a persistent disk, e.g. /var/data/portfolio.db.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import schema from "./schema.sql?raw";
import app from "./index";
import { setAdapter } from "./db";
import { runSync, syncEnabled } from "./sync";
import { setMailProvider } from "./mail";
import { createImapProvider } from "./imap";
import { createSmtpMailer } from "./smtp";
import { setLeadMailer } from "./lead-email";
import { generateRentInvoices } from "./rent-invoices";
import { dailyMoneyOnce, scanEmailOnce } from "./jarvis";
import { syncBank } from "./bank";
import { applyCertificateDates, readMissingCertificateDates, setDocumentStore } from "./documents";
import { recordVoids } from "./extras";
import { fillContactsOnce } from "./contacts";
import { rentLateAlertsOnce, rentOutRemindersOnce, rentPaidAsksOnce } from "./rent-checklist";

// Inbox: the company mailboxes, read over IMAP (see src/server/imap.ts).
setMailProvider(createImapProvider(process.env));
// Sending to leads: the same mailbox logins, over SMTP (see src/server/smtp.ts).
setLeadMailer(createSmtpMailer(process.env));
{
  // Names only, never values: helps spot a mistyped or unsaved setting.
  const mailKeys = Object.keys(process.env).filter((k) => /mail/i.test(k)).sort();
  const boxes = createImapProvider(process.env).accounts();
  console.log(`Inbox: ${boxes.length} mailbox(es) connected${boxes.length ? `: ${boxes.join(", ")}` : ""}. Mail settings present: ${mailKeys.join(", ") || "none"}`);
  for (const k of mailKeys) {
    const v = process.env[k] ?? "";
    if (v !== v.trim()) console.log(`Inbox: ${k} has spaces at the start or end.`);
    if (!v) console.log(`Inbox: ${k} is empty.`);
  }
}

// Names and on/off only, never values.
console.log(`Assistant: ${process.env.ANTHROPIC_API_KEY?.trim() ? `on (model ${process.env.ASSISTANT_MODEL || "default"})` : "off: ANTHROPIC_API_KEY not set"}. Invoice email: ${process.env.RESEND_API_KEY?.trim() ? "on" : "off: RESEND_API_KEY not set"}.`);
if (process.env.ANTHROPIC_API_KEY && process.env.ANTHROPIC_API_KEY !== process.env.ANTHROPIC_API_KEY.trim()) console.log("Assistant: ANTHROPIC_API_KEY has spaces at the start or end.");

const PORT = Number(process.env.PORT || 8787);
const DB_PATH = resolve(process.env.DATABASE_PATH || "./data/portfolio.db");
const DIST = resolve(process.env.STATIC_DIR || "./dist");

// ── Database ───────────────────────────────────────────────────────

mkdirSync(dirname(DB_PATH), { recursive: true });
const sqlite = new DatabaseSync(DB_PATH);
sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
sqlite.exec(schema);
// Columns added after a database was first created: add them if missing.
for (const ddl of [
  "ALTER TABLE bank_connections ADD COLUMN access_token TEXT",
  "ALTER TABLE bank_connections ADD COLUMN refresh_token TEXT",
  "ALTER TABLE bank_connections ADD COLUMN token_expires_at INTEGER",
  "ALTER TABLE properties ADD COLUMN section TEXT NOT NULL DEFAULT 'owned'",
  "ALTER TABLE properties ADD COLUMN tenure TEXT",
  "ALTER TABLE invoices ADD COLUMN sent_from TEXT",
  "ALTER TABLE properties ADD COLUMN ground_rent_paid REAL NOT NULL DEFAULT 0",
  "ALTER TABLE properties ADD COLUMN service_charge_paid REAL NOT NULL DEFAULT 0",
  "ALTER TABLE properties ADD COLUMN ground_rent_received REAL NOT NULL DEFAULT 0",
  "ALTER TABLE properties ADD COLUMN service_charge_received REAL NOT NULL DEFAULT 0",
  "ALTER TABLE properties ADD COLUMN tenant_email TEXT",
  "ALTER TABLE rooms ADD COLUMN tenant_email TEXT",
  "ALTER TABLE properties ADD COLUMN energy TEXT",
  "ALTER TABLE compliance_documents ADD COLUMN label TEXT",
  "ALTER TABLE compliance_documents ADD COLUMN taken_on TEXT",
  "ALTER TABLE compliance_documents ADD COLUMN work_order_id INTEGER",
  "ALTER TABLE properties ADD COLUMN report_token TEXT",
  "ALTER TABLE properties ADD COLUMN origin TEXT",
  "ALTER TABLE sales_leads ADD COLUMN origin TEXT",
  "ALTER TABLE tenants ADD COLUMN tenant_type TEXT NOT NULL DEFAULT 'person'",
  "ALTER TABLE tenants ADD COLUMN company_name TEXT",
  "ALTER TABLE tenants ADD COLUMN company_number TEXT",
  "ALTER TABLE tenants ADD COLUMN purpose TEXT",
  "ALTER TABLE properties ADD COLUMN tenant_id INTEGER",
  "ALTER TABLE sales_leads ADD COLUMN sheet_key TEXT",
  "ALTER TABLE work_orders ADD COLUMN reported_by TEXT",
  "ALTER TABLE work_orders ADD COLUMN reporter_contact TEXT",
  "ALTER TABLE work_orders ADD COLUMN source TEXT",
  "ALTER TABLE properties ADD COLUMN ownership_share REAL",
  "ALTER TABLE properties ADD COLUMN market_value REAL",
  "ALTER TABLE properties ADD COLUMN mortgage_balance REAL",
  "ALTER TABLE properties ADD COLUMN lender TEXT",
  "ALTER TABLE properties ADD COLUMN lease_end TEXT",
  "ALTER TABLE properties ADD COLUMN lease_years REAL",
  "ALTER TABLE properties ADD COLUMN fixed_rate_end TEXT",
  "ALTER TABLE properties ADD COLUMN epc_rating TEXT",
  "ALTER TABLE compliance_documents ADD COLUMN lease_id INTEGER",
  "ALTER TABLE compliance_documents ADD COLUMN letter_id INTEGER",
  "ALTER TABLE compliance_documents ADD COLUMN mortgage_id INTEGER",
  "ALTER TABLE lettings_leads ADD COLUMN do_not_email INTEGER NOT NULL DEFAULT 0",
]) {
  try { sqlite.exec(ddl); } catch { /* already there */ }
}

// Compliance documents: files next to the database, on the same disk.
const DOCS_DIR = resolve(process.env.DOCUMENTS_DIR || join(dirname(DB_PATH), "documents"));
mkdirSync(DOCS_DIR, { recursive: true });
const docPath = (name: string) => {
  if (!/^[a-f0-9]{32}\.[a-z0-9]{2,5}$/.test(name)) throw new Error("Bad document name");
  return join(DOCS_DIR, name);
};
setDocumentStore({
  put: (name, bytes) => writeFile(docPath(name), bytes, { flag: "wx" }),
  get: async (name) => {
    try { return new Uint8Array(await readFile(docPath(name))); } catch { return null; }
  },
  remove: (name) => rm(docPath(name), { force: true }),
});

type SqlValue = null | number | bigint | string | Uint8Array;
const bindable = (params: unknown[]): SqlValue[] =>
  params.map((p) => (p === undefined ? null : typeof p === "boolean" ? (p ? 1 : 0) : (p as SqlValue)));

setAdapter({
  async all<T>(sql: string, params: unknown[]) {
    return sqlite.prepare(sql).all(...bindable(params)) as T[];
  },
  async run(sql: string, params: unknown[]) {
    const r = sqlite.prepare(sql).run(...bindable(params));
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  },
});

// ── Static files (stands in for Cloudflare's ASSETS binding) ───────

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};

function fileResponse(path: string): Response | null {
  try {
    if (!statSync(path).isFile()) return null;
  } catch {
    return null;
  }
  const body = readFileSync(path);
  const type = TYPES[extname(path)] ?? "application/octet-stream";
  const cache = path.includes(`${join(DIST, "assets")}`) ? "public, max-age=31536000, immutable" : "no-cache";
  return new Response(body, { headers: { "Content-Type": type, "Cache-Control": cache } });
}

const ASSETS = {
  async fetch(input: Request | string): Promise<Response> {
    const url = new URL(typeof input === "string" ? input : input.url);
    const safe = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
    const target = join(DIST, safe);
    if (target.startsWith(DIST)) {
      const hit = fileResponse(target);
      if (hit) return hit;
    }
    // Client-side routes fall back to the app shell.
    return fileResponse(join(DIST, "index.html")) ?? new Response("Not found", { status: 404 });
  },
};

// Every environment setting reaches the app, so a new one can't be
// silently dropped here (as ALLOW_SETUP_LOGIN once was).
const env = {
  ...(process.env as Record<string, string | undefined>),
  ASSETS: ASSETS as unknown as Fetcher,
  APP_PASSWORD: process.env.APP_PASSWORD,
  APP_USERNAME: process.env.APP_USERNAME,
  ALLOW_NO_AUTH: process.env.ALLOW_NO_AUTH,
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  INVOICE_FROM_EMAIL: process.env.INVOICE_FROM_EMAIL,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  ASSISTANT_MODEL: process.env.ASSISTANT_MODEL,
  SHEET_SCRIPT_URL: process.env.SHEET_SCRIPT_URL,
  SHEET_SCRIPT_KEY: process.env.SHEET_SCRIPT_KEY,
  SHEET_PUB_URL: process.env.SHEET_PUB_URL,
  SHEET_PROPERTIES_GID: process.env.SHEET_PROPERTIES_GID,
  SHEET_RENT_TO_RENT_GID: process.env.SHEET_RENT_TO_RENT_GID,
  SHEET_TENANTS_GID: process.env.SHEET_TENANTS_GID,
  SHEET_COMPLIANCE_GID: process.env.SHEET_COMPLIANCE_GID,
  SHEET_SALES_GID: process.env.SHEET_SALES_GID,
};

// ── HTTP bridge ────────────────────────────────────────────────────

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const host = req.headers.host ?? `localhost:${PORT}`;
  const url = `http://${host}${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
    else if (v !== undefined) headers.set(k, v);
  }
  const body = await readBody(req);
  const request = new Request(url, { method: req.method, headers, body: body && body.length ? body : undefined });
  const response = await app.fetch(request, env);
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  res.end(Buffer.from(await response.arrayBuffer()));
}

// ── Seed on start ──────────────────────────────────────────────────
// On hosts without a persistent disk (Render's free plan) the database file is
// lost whenever the instance restarts or sleeps. If SEED_FILE points at an
// import payload (e.g. a Render secret file) and the database is empty, load
// it on boot so the portfolio is always there. Edits made in the app since the
// last restart are still lost on such hosts — use a disk to keep them.

async function seedIfEmpty() {
  const file = process.env.SEED_FILE;
  if (!file) return;
  let payload: string;
  try {
    payload = readFileSync(file, "utf8");
  } catch {
    console.log(`No seed file at ${file}; starting with the existing database.`);
    return;
  }
  const row = sqlite.prepare("SELECT COUNT(*) AS n FROM properties").get() as { n: number };
  if (Number(row.n) > 0) return;
  const res = await app.fetch(
    new Request("http://localhost/api/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    }),
    { ...env, ALLOW_NO_AUTH: "true" },
  );
  console.log(`Seeded database from ${file}: ${res.status} ${await res.text()}`);
}

function listen() {
  createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      res.statusCode = 500;
      res.end("Internal error");
    });
  }).listen(PORT, () => {
    console.log(`Portfolio app listening on :${PORT} (database: ${DB_PATH})`);
  });
}

// With a Google Sheet linked, read it on start and then every SYNC_MINUTES.
const SYNC_MINUTES = Math.max(1, Number(process.env.SYNC_MINUTES || 5));

async function syncOnce(when: string) {
  try {
    const s = await Promise.race([
      runSync(env),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("took over 2 minutes, skipped")), 120_000).unref()),
    ]);
    console.log(`Sheet sync (${when}): ${s.properties} properties, ${s.rooms} rooms, ${s.leads} leads, ${s.lettings} lettings leads`);
    await recordVoids().catch((err) => console.error(`Empty periods: ${(err as Error).message}`));
    // Certificates on file with a later expiry than the sheet: keep the newer date.
    const moved = await applyCertificateDates().catch(() => 0);
    if (moved) console.log(`Certificates: ${moved} home date(s) updated from uploaded certificates`);
  } catch (err) {
    console.error(`Sheet sync (${when}) failed: ${(err as Error).message}`);
  }
}

// Rent invoices: drafted ahead of each due date (never sent automatically).
async function rentInvoicesOnce() {
  try {
    await generateRentInvoices();
  } catch (err) {
    console.error(`Rent invoices: ${(err as Error).message}`);
  }
}

// Jarvis: new maintenance emails become approvals (only with JARVIS_EMAIL_SCAN=on).
const SCAN_MINUTES = Math.max(2, Number(process.env.JARVIS_SCAN_MINUTES || 10));
async function scanOnce() {
  await scanEmailOnce(env).catch((err) => console.error(`Jarvis email scan: ${(err as Error).message}`));
}

async function start() {
  // Open the door first: a slow Google Sheet or mail server must never keep the app offline.
  listen();
  if (syncEnabled(env)) {
    await syncOnce("start");
    setInterval(() => syncOnce("scheduled"), SYNC_MINUTES * 60_000).unref();
  } else {
    await seedIfEmpty().catch((err) => console.error("Seeding failed", err));
    await applyCertificateDates().catch(() => 0);
  }
  await rentInvoicesOnce();
  setInterval(rentInvoicesOnce, 60 * 60_000).unref();
  // Bank: new transactions every 6 hours (TrueLayer allows 4 unattended calls a day).
  const bankSync = () => syncBank(app, env).then((s) => { if ("connections" in s && s.connections) console.log(`Bank sync: ${JSON.stringify(s)}`); }).catch((err) => console.error(`Bank sync: ${(err as Error).message}`));
  setTimeout(bankSync, 120_000).unref();
  setInterval(bankSync, 6 * 3600_000).unref();
  // Certificates uploaded without a date: Jarvis reads them (once after start, then daily).
  const readCerts = () => readMissingCertificateDates(env).then((r) => { if (r.checked) console.log(`Certificates read: ${r.found} of ${r.checked} dated`); }).catch((err) => console.error(`Certificates read: ${(err as Error).message}`));
  setTimeout(readCerts, 90_000).unref();
  // Tenant phone numbers and emails from the inbox: once, a few minutes after this deploy starts.
  setTimeout(() => void fillContactsOnce(env), 150_000).unref();
  setInterval(readCerts, 24 * 3600_000).unref();
  // Jarvis: the morning "rent due and mortgages today" notification.
  setTimeout(() => dailyMoneyOnce(app, env), 60_000).unref();
  setInterval(() => dailyMoneyOnce(app, env), 10 * 60_000).unref();
  // Rent not ticked off a few days after it was due: one notification each.
  const rentAlerts = () => rentLateAlertsOnce(env).catch((err) => console.error(`Rent alerts: ${(err as Error).message}`));
  setTimeout(rentAlerts, 5 * 60_000).unref();
  setInterval(rentAlerts, 60 * 60_000).unref();
  // Rent due today: "Has it come in?" with Yes / Not yet buttons, from late afternoon.
  const rentAsks = () => rentPaidAsksOnce(env).catch((err) => console.error(`Rent asks: ${(err as Error).message}`));
  setTimeout(rentAsks, 6 * 60_000).unref();
  setInterval(rentAsks, 15 * 60_000).unref();
  // Rent we pay (to landlords, ground rent): the day before, on the day, and if still unticked.
  const rentOut = () => rentOutRemindersOnce(env).catch((err) => console.error(`Rent to pay: ${(err as Error).message}`));
  setTimeout(rentOut, 7 * 60_000).unref();
  setInterval(rentOut, 15 * 60_000).unref();
  if (process.env.JARVIS_EMAIL_SCAN?.trim().toLowerCase() === "on") {
    console.log(`Jarvis email scan: on, every ${SCAN_MINUTES} minutes.`);
    setTimeout(scanOnce, 30_000).unref();
    setInterval(scanOnce, SCAN_MINUTES * 60_000).unref();
  }
}

start();
