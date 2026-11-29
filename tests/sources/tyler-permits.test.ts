import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { permitCoverage } from "../../src/sources/permit-coverage.ts";
import {
  crawlOrder,
  loadTylerPermits,
  parseTylerContractor,
  tylerDir,
  tylerPermitRow,
  tylerSourceSystem,
  type TylerParcelRecord,
} from "../../src/sources/tyler-permits.ts";
import { openWorkDb } from "../../src/work-db.ts";

const reroof = {
  CaseId: "BD146AF5-386A-4705-BF7C-97311810CD54",
  CaseNumber: "RO22-01491",
  CaseType: "Residential Re-Roofing",
  CaseWorkclass: "RESIDENTIAL RE-ROOF",
  CaseStatus: "Complete",
  ApplyDate: "2022-04-21T19:18:21",
  IssueDate: "2022-05-25T04:00:00Z",
  FinalDate: "2022-08-22T00:00:00",
  AddressDisplay: "11218 NW 16 CT PEMBROKE PINES FL 33026",
  Description: "",
  MainParcel: "514012071090",
};
const detail = {
  improvement_status: "Complete",
  permit_issue_date: "2022-05-25",
  application_received_date: "2022-04-21",
  permit_close_date: "2022-08-22",
  description: "RE-ROOF FLAT",
  estimated_job_value: 13100,
  sourceUrl: "https://pembrokepinesfl-energovweb.tylerhost.net/apps/selfservice#/permit/bd146af5",
  contractors: [{ businessName: "(CCC1325485) CHERRY ROOFING ENTERPRISES, INC", licenseNumber: null }],
};

test("the contractor's license is read from the portal's business name", () => {
  expect(parseTylerContractor({ businessName: "(CCC1325485) CHERRY ROOFING ENTERPRISES, INC" })).toEqual({
    name: "CHERRY ROOFING ENTERPRISES, INC",
    license: "CCC1325485",
  });
  expect(parseTylerContractor({ businessName: "ACME ROOFING", licenseNumber: "CCC1 " })).toEqual({
    name: "ACME ROOFING",
    license: "CCC1",
  });
  expect(parseTylerContractor(undefined)).toEqual({ name: null, license: null });
});

test("a Tyler permit maps onto stg_permits with the kit's source system", () => {
  const r = tylerPermitRow("pembroke-pines", "514012071090", reroof, detail, "2026-11-29T00:00:00Z");
  expect(r).toMatchObject({
    permit_key: "broward_pembroke_pines_tyler_permits:RO22-01491",
    source_key: "tyler-pembroke-pines",
    source_system: "broward_pembroke_pines_tyler_permits",
    parcel_id: "514012071090",
    status: "completed",
    is_roofing: true,
    roof_work_class: "primary_roof_replacement",
    issue_date: "2022-05-25",
    final_date: "2022-08-22",
    est_value: 13100,
    contractor_name: "CHERRY ROOFING ENTERPRISES, INC",
    contractor_license: "CCC1325485",
  });
  expect(tylerSourceSystem("hallandale-beach")).toBe("broward_hallandale_beach_tyler_permits");
});

test("without a detail (contact lookup refused) the search record still gives status and dates", () => {
  const open = { ...reroof, CaseStatus: "Issued", FinalDate: null };
  const r = tylerPermitRow("sunrise", "514012071090", open, undefined, "2026-11-29T00:00:00Z");
  expect(r).toMatchObject({
    status: "open",
    issue_date: "2022-05-25",
    contractor_name: null,
    est_value: null,
  });
});

test("staging keeps the latest answer per parcel and counts refused parcels as not searched", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "tyler-"));
  const dir = tylerDir("pembroke-pines", root);
  await mkdir(dir, { recursive: true });
  const rec = (parcel: string, over: Partial<TylerParcelRecord> = {}): TylerParcelRecord => ({
    parcel,
    searchedAt: "2026-11-29T01:00:00Z",
    ms: 3000,
    permits: [],
    details: {},
    errors: [],
    ...over,
  });
  const lines = [
    rec("514012071090"),
    rec("514012071090", {
      searchedAt: "2026-11-29T02:00:00Z",
      permits: [reroof],
      details: { [reroof.CaseId]: detail },
    }),
    rec("514012071091"),
    rec("514012071092", { errors: [{ stage: "search", code: "source_result_cap", message: "52 pages" }] }),
  ];
  await writeFile(
    path.join(dir, "parcels.ndjson"),
    `${lines.map((l) => JSON.stringify(l)).join("\n")}\n{"cut`,
  );
  await writeFile(path.join(dir, "crawl.json"), JSON.stringify({ candidates: 10 }));

  const db = await openWorkDb(":memory:");
  try {
    const res = await loadTylerPermits(db, { rawDir: root, retrievedAt: "2026-11-29T03:00:00Z" });
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ key: "tyler-pembroke-pines", status: "partial", records: 1 });
    expect(res[0]!.limitation).toContain("3 of 10 aged-roof parcels searched");
    const searched = await db.all<{ parcel_id: string }>(
      "select parcel_id from stg_permit_searched order by 1",
    );
    expect(searched.map((s) => s.parcel_id)).toEqual(["514012071090", "514012071091"]);

    // Coverage: the city is partial, with its searched parcels.
    await db.run("create table stg_parcels (parcel_id VARCHAR, situs_city VARCHAR)");
    await db.run(
      "insert into stg_parcels select 'p' || i, 'PEMBROKE PINES' from range(10) t(i) union all select 'x', 'WESTON'",
    );
    const pc = await permitCoverage(db, {});
    expect(pc.find((j) => j.jurisdiction === "pembroke-pines")).toMatchObject({
      status: "partial",
      parcels: 10,
      searchedParcels: 2,
      permits: 1,
      roofingPermits: 1,
    });
    expect(pc.find((j) => j.jurisdiction === "miramar")?.status).toBe("skipped");
  } finally {
    await db.close();
  }
});

test("the crawl order is fixed, excludes young roofs and land, and does not depend on input order", async () => {
  const db = await openWorkDb(":memory:");
  try {
    await db.run("create table stg_parcels (parcel_id VARCHAR, situs_city VARCHAR, land_use_code VARCHAR)");
    await db.run("create table drv_roof_age (parcel_id VARCHAR, roof_age_years INTEGER)");
    await db.run(`insert into stg_parcels values ('A1','MIRAMAR','01'),('B2','MIRAMAR','01'),('C3','MIRAMAR','00'),
      ('D4','MIRAMAR','04'),('E5','SUNRISE','01'),('F6','MIRAMAR','01')`);
    await db.run(
      `insert into drv_roof_age values ('A1',40),('B2',20),('C3',60),('D4',15),('E5',30),('F6',9)`,
    );
    const order = await crawlOrder(db, "MIRAMAR");
    expect([...order].sort()).toEqual(["A1", "B2", "D4"]);
    expect(await crawlOrder(db, "MIRAMAR")).toEqual(order);
  } finally {
    await db.close();
  }
});
