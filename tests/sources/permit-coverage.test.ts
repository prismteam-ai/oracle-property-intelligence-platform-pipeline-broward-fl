import { expect, test } from "vitest";
import { permitCoverage } from "../../src/sources/permit-coverage.ts";
import { ensurePermitTable, PERMIT_FEEDS } from "../../src/sources/permits.ts";
import { openWorkDb } from "../../src/work-db.ts";

test("the HCED layer follows the kit's field map and is right-of-way only", () => {
  const hced = PERMIT_FEEDS.find((f) => f.key === "hced-permits")!;
  expect(hced.fieldMap).toMatchObject({ permitNumber: "PERMITNUM", status: "FISTATUS", type: "PERMITTYPE" });
  expect(hced.rightOfWayOnly).toBe(true);
});

test("right-of-way permits never make unincorporated Broward 'covered' for roofing", async () => {
  const db = await openWorkDb(":memory:");
  try {
    await db.run("create table stg_parcels (parcel_id VARCHAR, situs_city VARCHAR)");
    await db.run("insert into stg_parcels values ('a', null), ('b', null), ('c', 'FORT LAUDERDALE')");
    await ensurePermitTable(db);
    await db.run(
      "insert into stg_permits (permit_key, source_key, is_roofing) values ('h1','hced-permits',false), ('f1','ftl-permits',true)",
    );
    const pc = await permitCoverage(db, {});
    const unincorporated = pc.find((j) => j.jurisdiction === "unincorporated-broward")!;
    expect(unincorporated).toMatchObject({ status: "skipped", permits: 1, roofingPermits: 0, parcels: 2 });
    expect(unincorporated.reason).toMatch(/right-of-way/);
    expect(pc.find((j) => j.jurisdiction === "fort-lauderdale")?.status).toBe("covered");
  } finally {
    await db.close();
  }
});
