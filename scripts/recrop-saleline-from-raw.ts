/**
 * Re-clean SaleLine.cropTag from SaleLine.cropRaw using the CURRENT rules in lib/crop-clean.ts.
 *
 *   npx tsx scripts/recrop-saleline-from-raw.ts            # dry run — prints what would change
 *   npx tsx scripts/recrop-saleline-from-raw.ts --apply    # writes
 *
 * Why this exists rather than scripts/backfill-saleline-crop.ts: that one re-derives the tag from the
 * master workbook's AE column, needs sheet1.xml/ss.xml extracted into a scratchpad, and only fills
 * rows where cropTag IS NULL. So it cannot RE-classify a line whose tag is already set, and it cannot
 * run at all once the extract is gone. `cropRaw` is the store's own UsedInCrop text, kept on the row
 * precisely for re-cleaning, so this reads from the database and nothing else.
 *
 * Run this after changing CROP_CLEAN_RULES, then `npx tsx scripts/retag-farmer-crops.ts` to push the
 * new tags up into Farmer.salesCropTags / Farmer.cropTags — this script only touches SaleLine.
 *
 * Idempotent: cropRaw is never modified, so a second run is a no-op and the operation is repeatable.
 */
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { cleanCrop } from "../lib/crop-clean";

const prisma = new PrismaClient();
const APPLY = process.argv.includes("--apply");

async function main() {
  const total = await prisma.saleLine.count();
  const withRaw = await prisma.saleLine.count({ where: { cropRaw: { not: null } } });
  console.log(`SaleLine: ${total.toLocaleString()} rows, ${withRaw.toLocaleString()} with cropRaw\n`);

  // One row per distinct (raw text, stored tag). Re-clean the raw text and keep only the disagreements.
  const pairs = await prisma.$queryRawUnsafe<{ raw: string; tag: string | null; n: bigint }[]>(
    `SELECT "cropRaw" raw, "cropTag" tag, COUNT(*) n FROM "SaleLine" WHERE "cropRaw" IS NOT NULL GROUP BY 1,2`,
  );

  const plan = new Map<string, { to: string | null; raws: string[]; lines: number }>();
  let unchanged = 0;
  for (const p of pairs) {
    const now = cleanCrop(p.raw);
    if (now === p.tag) { unchanged += Number(p.n); continue; }
    const key = `${p.tag ?? "(null)"} -> ${now ?? "(null)"}`;
    const e = plan.get(key) ?? { to: now, raws: [], lines: 0 };
    e.lines += Number(p.n);
    e.raws.push(p.raw);
    plan.set(key, e);
  }

  console.log(`${pairs.length.toLocaleString()} distinct (cropRaw, cropTag) pairs · ${unchanged.toLocaleString()} lines already correct`);
  if (plan.size === 0) { console.log("\nNothing to do — every stored tag matches the current rules."); return; }

  console.log(`\n${APPLY ? "APPLYING" : "WOULD CHANGE"}:`);
  for (const [label, e] of [...plan.entries()].sort((a, b) => b[1].lines - a[1].lines)) {
    console.log(`  ${label.padEnd(30)} ${String(e.lines).padStart(7)} lines   from ${e.raws.length} raw spelling(s): ${e.raws.slice(0, 5).map((r) => JSON.stringify(r)).join(", ")}${e.raws.length > 5 ? ", …" : ""}`);
  }

  if (!APPLY) { console.log("\nDry run — nothing written. Re-run with --apply to commit."); return; }

  // Write per (new tag, exact raw spellings) so the UPDATE is driven by cropRaw, never by a guess.
  let written = 0;
  for (const [, e] of plan) {
    const n = await prisma.saleLine.updateMany({
      where: { cropRaw: { in: e.raws } },
      data: { cropTag: e.to },
    });
    written += n.count;
  }
  console.log(`\n${written.toLocaleString()} SaleLine row(s) retagged.`);

  const dist = await prisma.$queryRawUnsafe<{ crop: string; lines: bigint }[]>(
    `SELECT "cropTag" crop, COUNT(*) lines FROM "SaleLine" WHERE "cropTag" IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 12`,
  );
  console.log("\nTop SaleLine.cropTag after the rewrite:");
  for (const d of dist) console.log(`  ${(d.crop ?? "").padEnd(14)} ${Number(d.lines).toLocaleString()}`);
  console.log("\nNext: npx tsx scripts/retag-farmer-crops.ts");
}

main()
  .catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); });
