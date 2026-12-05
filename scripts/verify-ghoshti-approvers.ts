/**
 * Assert every PENDING officer-created Ghoshti has an approver who is NOT a sysadmin.
 *
 *   npx tsx scripts/verify-ghoshti-approvers.ts
 *
 * canApproveGhoshti used to match User.zone against Ghoshti.zone. Most Verde RMs have a null zone
 * and an RM's stores can span several, so an RM saw a pending Ghoshti at their own store and was
 * then refused — every approval fell to a sysadmin. This replays the real rule (store-keyed, plus
 * the self-approval block) over live data and fails if any pending meetup is admin-only again.
 */
import "dotenv/config";
import { PrismaClient, Role } from "@prisma/client";
import { allRmStores } from "../lib/rm-stores";

// lib/scope.ts reaches next/headers and React's `cache` through lib/auth, neither of which exists
// outside a request. Stub `cache` as identity and load scope lazily, so this asserts against the
// REAL canApproveGhoshti rather than a copy of it that could drift from the app.
const React = require("react");
if (typeof React.cache !== "function") React.cache = (f: unknown) => f;

const prisma = new PrismaClient();

async function main() {
  const { canApproveGhoshti } = await import("../lib/scope");
  const [gs, users, rms] = await Promise.all([
    prisma.ghoshti.findMany({ orderBy: { id: "asc" } }),
    prisma.user.findMany({ where: { role: Role.REGIONAL }, select: { id: true, name: true, zone: true } }),
    allRmStores(),
  ]);
  const managed = new Map(rms.map((r) => [r.userId, r.storeIds]));

  const fails: string[] = [];
  for (const g of gs) {
    const approvers = users.filter((u) => {
      const scope = { role: "regional" as const, userId: u.id, storeId: null, zone: u.zone, managedStoreIds: managed.get(u.id) ?? null, managedZones: null };
      // The rule, then the self-approval guard approveGhoshti() applies on top of it.
      return canApproveGhoshti(scope, g.createdByRole, g.storeId) && u.id !== g.createdById;
    });
    const tag = `#${g.id} ${g.status.padEnd(8)} ${String(g.storeName).padEnd(10)} zone=${String(g.zone).padEnd(12)} by=${g.createdByName}`;
    console.log(`  ${tag}\n      RM approvers: ${approvers.length ? approvers.map((a) => a.name).join(", ") : "NONE (admins only)"}`);
    if (g.status === "PENDING" && g.createdByRole === "officer" && approvers.length === 0) {
      fails.push(`#${g.id} at ${g.storeName} has no RM approver`);
    }
  }
  console.log(fails.length ? `\nFAILED:\n  ${fails.join("\n  ")}` : "\nEvery pending officer-created Ghoshti has at least one RM approver.");
  if (fails.length) process.exitCode = 1;
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); });
