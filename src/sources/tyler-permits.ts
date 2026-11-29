/**
 * Municipal permits through the kit's certified Tyler EnerGov adapter (vendor submodule,
 * read-only): Pembroke Pines, Miramar, Sunrise, Hallandale Beach and Oakland Park.
 *
 * The portals only answer one parcel at a time, at the kit's pacing (≥1.5 s between requests).
 * A full crawl of every aged-roof parcel would take 30–100 h per city (timed trial, 25 parcels
 * per city), so the crawl is time-boxed and resumable: parcels are visited in a fixed
 * pseudo-random order (a hash of the parcel id), each answer is appended to
 * `cache/raw/tyler-permits/<city>/parcels.ndjson`, and the next run continues where the last
 * stopped. The searched parcels are an unbiased sample of the city's aged roofs, and coverage
 * reports exactly which parcels were searched.
 *
 * Boundaries: one browser session per city, the kit's own pacing, no login, no CAPTCHA. A
 * `blocked` answer stops that city; transient failures are retried twice with backoff.
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { browardPermitProfile } from "../../vendor/soofi-xyz-team-kit/skills/use-oracle/runtime/src/counties/broward/permit-profile.mjs";
import { createTylerCivicAccessAdapter } from "../../vendor/soofi-xyz-team-kit/skills/use-oracle/runtime/src/permits/adapters/tyler-civic-access.mjs";
import { isRoofPermit } from "../../vendor/soofi-xyz-team-kit/skills/use-oracle/runtime/src/permits/normalization.mjs";
import { propertyType } from "../classify/land-use.ts";
import { classifyRoofWork, normalizePermitStatus } from "../classify/permits.ts";
import { PATHS } from "../config.ts";
import type { SourceRunResult } from "../types.ts";
import type { WorkDb } from "../work-db.ts";
import { ensurePermitTable } from "./permits.ts";

/** Kit jurisdiction key → the roll's situs city. */
export const TYLER_CITIES: Record<string, string> = {
  "pembroke-pines": "PEMBROKE PINES",
  miramar: "MIRAMAR",
  sunrise: "SUNRISE",
  "hallandale-beach": "HALLANDALE BEACH",
  "oakland-park": "OAKLAND PARK",
};

export const tylerSourceKey = (city: string) => `tyler-${city}`;
const kitJurisdiction = (city: string): any =>
  (browardPermitProfile.jurisdictions as any[]).find((j) => j.key === city);
/** The kit's source system for the city (e.g. broward_sunrise_tyler_permits). */
export const tylerSourceSystem = (city: string): string =>
  kitJurisdiction(city)?.adapterConfig?.sourceSystem ?? `broward_${city.replace(/-/g, "_")}_tyler_permits`;
export const tylerDir = (city: string, root = PATHS.raw) => path.join(root, "tyler-permits", city);

/** One searched parcel, as appended to parcels.ndjson. */
export interface TylerParcelRecord {
  parcel: string;
  searchedAt: string;
  ms: number;
  /** Search results (every permit on the parcel), the portal's own payload. */
  permits: Record<string, unknown>[];
  /** Kit-normalized detail (contractors, value) of the parcel's roofing permits, by CaseId. */
  details: Record<string, Record<string, unknown>>;
  errors: {
    stage: "search" | "detail";
    caseId?: string;
    code?: string;
    classification?: string;
    message: string;
  }[];
}

const hashOrder = (pid: string) => createHash("sha256").update(pid).digest("hex");

/** Aged-roof, built parcels of a city (from the work store), in the crawl's fixed order. */
export async function crawlOrder(work: WorkDb, cityName: string, minRoofAge = 15): Promise<string[]> {
  const rows = await work.all<{ parcel_id: string; land_use_code: string | null }>(
    `select p.parcel_id, p.land_use_code from stg_parcels p join drv_roof_age r using (parcel_id)
     where p.situs_city = ? and r.roof_age_years >= ?`,
    [cityName, minRoofAge],
  );
  return rows
    .filter((r) => !["VacantLand", "LandParcel"].includes(propertyType(r.land_use_code)))
    .map((r) => r.parcel_id)
    .sort((a, b) => (hashOrder(a) < hashOrder(b) ? -1 : hashOrder(a) > hashOrder(b) ? 1 : 0));
}

export async function readTylerRecords(file: string): Promise<TylerParcelRecord[]> {
  if (!existsSync(file)) return [];
  const out: TylerParcelRecord[] = [];
  const rl = readline.createInterface({ input: createReadStream(file) });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as TylerParcelRecord);
    } catch {
      /* a line cut off by a stopped crawl: that parcel is searched again */
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errInfo = (e: any) => ({
  code: e?.code ?? undefined,
  classification: e?.classification ?? undefined,
  message: String(e?.message ?? e).slice(0, 300),
});
/**
 * Answers that end with this parcel (or permit) only: the kit flags its own result caps as
 * `blocked`, but a 52-page condominium building is not an access boundary.
 */
const PER_RECORD = new Set(["parcel_evidence_mismatch", "source_result_cap", "tyler_contact_result_cap"]);
const isBlocked = (e: any) => e?.classification === "blocked" && !PER_RECORD.has(e?.code);
const isTransient = (e: any) =>
  e?.classification === "transient" ||
  /failed to fetch|timeout|ECONNRESET|socket hang up|net::/i.test(String(e?.message));

/** Crawl one city until the deadline, the parcel list or a block. */
export async function crawlTylerCity(opts: {
  city: string;
  parcels: string[];
  deadline: number;
  chromiumExecutablePath?: string;
  root?: string;
  log?: (m: string) => void;
}): Promise<{ city: string; searched: number; added: number; stopped: string }> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const jurisdiction = (browardPermitProfile.jurisdictions as any[]).find((j) => j.key === opts.city);
  if (!jurisdiction || jurisdiction.adapterKey !== "tyler-civic-access")
    throw new Error(`${opts.city} is not a Tyler EnerGov jurisdiction in the kit's Broward profile`);
  const dir = tylerDir(opts.city, opts.root);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "parcels.ndjson");
  const done = new Set((await readTylerRecords(file)).map((r) => r.parcel));
  const todo = opts.parcels.filter((p) => !done.has(p));
  await writeFile(
    path.join(dir, "crawl.json"),
    `${JSON.stringify({ city: opts.city, jurisdiction: jurisdiction.name, adapter: "tyler-civic-access", sourceSystem: tylerSourceSystem(opts.city), order: "sha256(parcel_identifier)", candidates: opts.parcels.length, alreadySearched: done.size, startedAt: new Date().toISOString(), deadline: new Date(opts.deadline).toISOString() }, null, 2)}\n`,
  );
  const open = () =>
    createTylerCivicAccessAdapter(jurisdiction, { chromiumExecutablePath: opts.chromiumExecutablePath });
  let adapter = open();
  let added = 0;
  let consecutiveFailures = 0;
  let stopped = "parcel list done";
  const withRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await fn();
      } catch (e) {
        if (isBlocked(e) || !isTransient(e) || attempt >= 2) throw e;
        await sleep(attempt === 0 ? 15_000 : 60_000);
      }
    }
  };
  try {
    await adapter.probe();
    for (const pid of todo) {
      if (Date.now() >= opts.deadline) {
        stopped = "time budget reached";
        break;
      }
      const t0 = Date.now();
      const rec: TylerParcelRecord = {
        parcel: pid,
        searchedAt: new Date().toISOString(),
        ms: 0,
        permits: [],
        details: {},
        errors: [],
      };
      try {
        const refs: any[] = await withRetry(() => adapter.searchParcel(pid));
        rec.permits = refs.map((r) => r.sourcePayload);
        const propertyId = createHash("md5").update(`broward:${pid}`).digest("hex");
        for (const ref of refs) {
          const e = ref.sourcePayload ?? {};
          if (!isRoofPermit(e.CaseType, e.CaseWorkclass, e.Description)) continue;
          try {
            const d: any = await withRetry(() =>
              adapter.fetchPermitDetail(ref, {
                requestedParcelIdentifier: pid,
                requestedPropertyId: propertyId,
              }),
            );
            const { sourcePayload, ...normalized } = d;
            rec.details[ref.sourceRecordId] = { ...normalized, contacts: sourcePayload?.contacts ?? null };
          } catch (err) {
            if (isBlocked(err)) throw err;
            // The search record still stands (status, dates, type); only contractor/value are missing.
            rec.errors.push({ stage: "detail", caseId: ref.sourceRecordId, ...errInfo(err) });
          }
        }
        consecutiveFailures = 0;
      } catch (err) {
        if (isBlocked(err)) {
          stopped = `blocked: ${errInfo(err).message}`;
          rec.errors.push({ stage: "search", ...errInfo(err) });
          await appendFile(path.join(dir, "errors.ndjson"), `${JSON.stringify(rec)}\n`);
          break;
        }
        rec.errors.push({ stage: "search", ...errInfo(err) });
        if (!PER_RECORD.has(rec.errors[0]?.code ?? "")) consecutiveFailures++;
      }
      rec.ms = Date.now() - t0;
      // A parcel whose search failed is logged but not recorded as searched, so a later crawl retries it.
      if (rec.errors.some((e) => e.stage === "search") && !PER_RECORD.has(rec.errors[0]?.code ?? "")) {
        await appendFile(path.join(dir, "errors.ndjson"), `${JSON.stringify(rec)}\n`);
      } else {
        await appendFile(file, `${JSON.stringify(rec)}\n`);
        added++;
      }
      if (consecutiveFailures >= 10) {
        stopped = "10 consecutive failures";
        break;
      }
      if (consecutiveFailures >= 3) {
        log(`${opts.city}: ${consecutiveFailures} failures in a row, reopening the session in 2 min`);
        await adapter.close();
        await sleep(120_000);
        adapter = open();
        await adapter.probe();
      }
      if (added % 250 === 0 && added) log(`${opts.city}: ${done.size + added} searched`);
    }
  } catch (err) {
    stopped = `stopped: ${errInfo(err).message}`;
  } finally {
    await adapter.close();
  }
  log(
    `${opts.city}: +${added} parcels (${done.size + added} searched of ${opts.parcels.length}); ${stopped}`,
  );
  return { city: opts.city, searched: done.size + added, added, stopped };
}

const iso = (s: unknown) => (typeof s === "string" && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null);
const text = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v).replace(/\s+/g, " ").trim();
  return s || null;
};
/** "(CCC1325485) CHERRY ROOFING ENTERPRISES, INC" → license + name. */
export function parseTylerContractor(
  c: { businessName?: string | null; licenseNumber?: string | null } | undefined,
) {
  const raw = text(c?.businessName);
  const m = raw ? /^\(([A-Z]{2,4}\d{4,8})\)\s*(.+)$/i.exec(raw) : null;
  return {
    name: m ? m[2]!.trim() : raw,
    license: text(c?.licenseNumber) ?? (m ? m[1]!.toUpperCase() : null),
  };
}

/** Map one Tyler permit (search payload + optional kit detail) onto the `stg_permits` columns. */
export function tylerPermitRow(city: string, parcel: string, e: any, detail: any, retrievedAt: string) {
  const type = text(e.CaseType);
  const workClass = text(e.CaseWorkclass);
  const description = text(detail?.description) ?? text(e.Description);
  const rawStatus = text(detail?.improvement_status) ?? text(e.CaseStatus);
  const roof = classifyRoofWork({ type: [type, workClass].filter(Boolean).join(" "), description });
  const contractors: any[] = detail?.contractors ?? [];
  const pick =
    contractors.find((c) => /\(?[A-Z]{2,4}\d{4,8}\)/i.test(c?.businessName ?? "")) ?? contractors[0];
  const contractor = parseTylerContractor(pick);
  const sourceSystem = tylerSourceSystem(city);
  return {
    permit_key: `${sourceSystem}:${e.CaseNumber}`,
    source_key: tylerSourceKey(city),
    source_system: sourceSystem,
    jurisdiction: city,
    permit_number: text(e.CaseNumber),
    case_key: text(e.CaseId),
    parcel_id: parcel,
    address: text(e.AddressDisplay),
    permit_type: type,
    permit_subtype: workClass,
    raw_status: rawStatus,
    description,
    application_date: iso(detail?.application_received_date) ?? iso(e.ApplyDate),
    issue_date: iso(detail?.permit_issue_date) ?? iso(e.IssueDate),
    final_date: iso(detail?.permit_close_date) ?? iso(e.FinalDate) ?? iso(e.CompleteDate),
    close_date: null,
    last_update_date: null,
    est_value: typeof detail?.estimated_job_value === "number" ? detail.estimated_job_value : null,
    contractor_name: contractor.name,
    contractor_license: contractor.license,
    status: normalizePermitStatus(rawStatus),
    is_roofing: roof.isRoofing,
    roof_work_class: roof.roofWorkClass,
    // The Lexicon source request: the kit adapter's permit-detail call that returns this record.
    request_json: JSON.stringify({
      method: "POST",
      url: `${kitJurisdiction(city)?.adapterConfig?.apiBaseUrl ?? ""}/api/energov/permits/permitdetail`,
      // Lexicon: a POST with a json payload declares content-type application/json.
      headers: { "content-type": "application/json" },
      json: { EntityId: e.CaseId, ModuleId: 1 },
    }),
    retrieved_at: retrievedAt,
  };
}

/** Stage every crawled Tyler city into `stg_permits` and `stg_permit_searched` (parcels searched). */
export async function loadTylerPermits(
  db: WorkDb,
  opts: { rawDir?: string; retrievedAt: string; log?: (m: string) => void },
): Promise<SourceRunResult[]> {
  await ensurePermitTable(db);
  await db.run(
    `create table if not exists stg_permit_searched (parcel_id VARCHAR, source_key VARCHAR, searched_at VARCHAR)`,
  );
  const out: SourceRunResult[] = [];
  for (const city of Object.keys(TYLER_CITIES)) {
    const key = tylerSourceKey(city);
    const startedAt = new Date().toISOString();
    const file = path.join(tylerDir(city, opts.rawDir), "parcels.ndjson");
    const all = await readTylerRecords(file);
    // The latest answer per parcel (a later crawl may search a parcel again).
    const records = [...new Map(all.map((r) => [r.parcel, r])).values()];
    if (!records.length) continue;
    const rows: Record<string, unknown>[] = [];
    const searched: Record<string, unknown>[] = [];
    let detailErrors = 0;
    let withDetail = 0;
    for (const r of records) {
      // A parcel the adapter refused (another parcel's permits came back) is not covered.
      if (r.errors.some((x) => x.stage === "search")) continue;
      searched.push({ parcel_id: r.parcel, source_key: key, searched_at: r.searchedAt });
      for (const e of r.permits) {
        const detail = r.details[(e as any).CaseId];
        if (detail) withDetail++;
        rows.push(tylerPermitRow(city, r.parcel, e, detail, r.searchedAt));
      }
      detailErrors += r.errors.filter((x) => x.stage === "detail").length;
    }
    await db.run(`delete from stg_permits where source_key = ?`, [key]);
    await db.run(`delete from stg_permit_searched where source_key = ?`, [key]);
    await db.appendRows("stg_permits", rows);
    await db.appendRows("stg_permit_searched", searched);
    const raw = await readFile(file);
    const crawl = JSON.parse(
      await readFile(path.join(tylerDir(city, opts.rawDir), "crawl.json"), "utf8").catch(() => "{}"),
    );
    const roof = rows.filter((x) => x.is_roofing).length;
    opts.log?.(
      `${key}: ${records.length} parcels searched, ${rows.length} permits (${roof} roofing, ${withDetail} with detail)`,
    );
    out.push({
      key,
      // Time-boxed: the city's other parcels are not searched yet.
      status: "partial",
      records: rows.length,
      startedAt,
      finishedAt: new Date().toISOString(),
      window: {
        from: records
          .map((r) => r.searchedAt)
          .sort()[0]!
          .slice(0, 10),
        to: records
          .map((r) => r.searchedAt)
          .sort()
          .at(-1)!
          .slice(0, 10),
      },
      avgLatencyMs: Math.round(records.reduce((n, r) => n + r.ms, 0) / records.length),
      sha256: createHash("sha256").update(raw).digest("hex"),
      rawPath: file,
      limitation:
        `Kit Tyler EnerGov adapter, time-boxed: ${records.length} of ${crawl.candidates ?? "?"} aged-roof parcels searched ` +
        `(fixed pseudo-random order, so an unbiased sample); unsearched parcels have no permit data. ` +
        (detailErrors
          ? `${detailErrors} roofing permits kept without contractor/value (the portal refused the detail lookup).`
          : ""),
    });
  }
  return out;
}
