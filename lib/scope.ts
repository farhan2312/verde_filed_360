/**
 * Data-access scope for the current user. Central/Sysadmin see everything and may
 * create/extend projects & campaigns. Officers are scoped to their store; Regional
 * Managers to their zone (region). Used by the campaign server actions.
 */
import { cache } from "react";
import type { Prisma } from "@prisma/client";
import { getSession } from "./auth";
import { getRole } from "./session";
import { prisma } from "./prisma";
import type { RoleKey } from "./roles";

export interface Scope {
  role: RoleKey;
  userId: number | null;
  storeId: number | null; // officer's store
  zone: string | null; // regional manager's own User.zone label (display only — NOT the scope axis)
  managedStoreIds: number[] | null; // RM's assigned stores (Store.rmUserIds); null for non-RM
  /**
   * Every zone the RM actually covers, derived from the zones of `managedStoreIds`. An RM is not
   * confined to one region: Verde's RMs span up to nine, and `User.zone` is a single nullable string
   * that cannot say so (it is empty for 7 of 8 of them). Derived rather than stored so it can never
   * drift from the store assignment that defines it. Null for non-RMs.
   */
  managedZones: string[] | null;
}

/**
 * The stores a Regional Manager actually manages. A store can have SEVERAL managers (its BDM plus the
 * ASM above them), and a manager can hold many stores, so the authoritative link is `Store.rmUserIds`
 * — not `User.zone`, and not the district (an RM's stores can span districts, and a district contains
 * stores managed by other RMs).
 *
 * The `regionalManager` name is still matched as a fallback so a store imported with a manager name
 * but not yet linked to an account keeps working.
 */
export async function managedStoreIdsFor(userId: number, name: string): Promise<number[]> {
  const n = name.trim();
  const rows = await prisma.store.findMany({
    where: {
      OR: [
        { rmUserIds: { has: userId } },
        ...(n ? [{ regionalManager: { equals: n, mode: "insensitive" as const } }] : []),
      ],
    },
    select: { id: true },
  });
  return rows.map((s) => s.id);
}

/**
 * Memoised per request: the layout, the page and every server action in a render all need the scope,
 * and each call otherwise costs a User lookup plus (for an RM) a Store scan. One request, one lookup.
 */
export const getScope = cache(async (): Promise<Scope> => {
  const [role, session] = await Promise.all([getRole(), getSession()]);
  if (!session) return { role, userId: null, storeId: null, zone: null, managedStoreIds: null, managedZones: null };
  const u = await prisma.user.findUnique({ where: { id: session.userId }, select: { name: true, storeId: true, zone: true } });
  const managedStoreIds = role === "regional" ? await managedStoreIdsFor(session.userId, u?.name ?? "") : null;
  // The zones those stores sit in. One extra indexed lookup, and it keeps every zone-shaped question
  // answerable for an RM whose User.zone is blank or who covers more than one region.
  const managedZones = managedStoreIds?.length
    ? [...new Set((await prisma.store.findMany({ where: { id: { in: managedStoreIds } }, select: { zone: true } }))
        .map((x) => x.zone).filter((z): z is string => !!z))].sort()
    : managedStoreIds
      ? []
      : null;
  return { role, userId: session.userId, storeId: u?.storeId ?? null, zone: u?.zone ?? null, managedStoreIds, managedZones };
});

/** Central team + Sysadmin may create / extend / delete projects & campaigns. */
export function canManage(role: RoleKey): boolean {
  return role === "central" || role === "sysadmin";
}

/**
 * May the current user act on (complete an action / sign off a visit) a record made by someone?
 * The maker themselves (by employee code, any role), the RM who manages that store, and any
 * central/sysadmin qualify. Officers may only act on their OWN records. Campaigners: never.
 */
export function canSignOff(
  scope: Scope,
  actorCode: string | null,
  target: { storeId: number | null; byCode: string | null | undefined },
): boolean {
  if (scope.role === "central" || scope.role === "sysadmin") return true;
  const isMaker = !!actorCode && !!target.byCode && target.byCode === actorCode;
  if (scope.role === "regional")
    return isMaker || (target.storeId != null && (scope.managedStoreIds ?? []).includes(target.storeId));
  if (scope.role === "officer") return isMaker;
  return false; // campaigner
}

/**
 * May the current user REVIEW / sign off a visit? Unlike action-completion, visit sign-off is
 * strictly a supervisory task: the managing RM and any central/sysadmin — NEVER the recording
 * officer on their own visit. An RM may sign off their own visits too (maker, or in-their-stores).
 */
export function canReviewVisit(
  scope: Scope,
  actorCode: string | null,
  target: { storeId: number | null; byCode: string | null | undefined },
): boolean {
  if (scope.role === "central" || scope.role === "sysadmin") return true;
  if (scope.role === "regional") {
    const isMaker = !!actorCode && !!target.byCode && target.byCode === actorCode;
    return isMaker || (target.storeId != null && (scope.managedStoreIds ?? []).includes(target.storeId));
  }
  return false; // officer / campaigner — sign-off is not theirs to give
}

/**
 * Row-level scope fragments. `null` = unrestricted (central/sysadmin); `"none"` = show
 * nothing (a scoped user with no store assigned — fail CLOSED, never open).
 *
 * Everyone is scoped by the STORE, never `Farmer.zone` (unreliable — ~19% null, some disagree). An
 * Agri Officer → their one store; a Regional Manager → the SET of stores they manage
 * (`scope.managedStoreIds`, from `Store.regionalManager`), which can span districts. Callers must AND
 * these on LAST, after any user-supplied filters, so a crafted query string can never widen them.
 */
export type Scoped<W> = W | "none" | null;

/** The RM's managed-store id list, or "none" when they manage no stores (fail closed). */
function rmStoreIds(scope: Scope): number[] | "none" {
  return scope.managedStoreIds && scope.managedStoreIds.length ? scope.managedStoreIds : "none";
}

export function farmerScopeWhere(scope: Scope): Scoped<Prisma.FarmerWhereInput> {
  if (scope.role === "campaigner") return "none"; // call team has no farmer-directory access — fail closed
  if (scope.role === "officer") return scope.storeId != null ? { storeId: scope.storeId } : "none";
  if (scope.role === "regional") { const ids = rmStoreIds(scope); return ids === "none" ? "none" : { storeId: { in: ids } }; }
  return null;
}

export function storeScopeWhere(scope: Scope): Scoped<Prisma.StoreWhereInput> {
  if (scope.role === "campaigner") return "none";
  if (scope.role === "officer") return scope.storeId != null ? { id: scope.storeId } : "none";
  if (scope.role === "regional") { const ids = rmStoreIds(scope); return ids === "none" ? "none" : { id: { in: ids } }; }
  return null;
}

/**
 * Visits use their own `storeId` when set, else fall back to the farmer's store —
 * visits recorded through the wizard currently persist a null storeId, and those
 * still belong to the farmer's store for access purposes.
 */
export function visitScopeWhere(scope: Scope): Scoped<Prisma.VisitWhereInput> {
  if (scope.role === "campaigner") return "none";
  if (scope.role === "officer") {
    if (scope.storeId == null) return "none";
    return { OR: [{ storeId: scope.storeId }, { storeId: null, farmer: { storeId: scope.storeId } }] };
  }
  if (scope.role === "regional") {
    const ids = rmStoreIds(scope);
    if (ids === "none") return "none";
    return { OR: [{ storeId: { in: ids } }, { storeId: null, farmer: { storeId: { in: ids } } }] };
  }
  return null;
}

/**
 * Ghoshti (farmer meetup) row-level scope. Ghoshtis carry a snapshot `storeId` (no relation), so scoping
 * keys off that. Officer → own store; RM → their managed stores; central/sysadmin → all.
 */
export function ghoshtiScopeWhere(scope: Scope): Scoped<Prisma.GhoshtiWhereInput> {
  if (scope.role === "campaigner") return "none";
  if (scope.role === "officer") return scope.storeId != null ? { storeId: scope.storeId } : "none";
  if (scope.role === "regional") { const ids = rmStoreIds(scope); return ids === "none" ? "none" : { storeId: { in: ids } }; }
  return null;
}

/**
 * Whether `scope` may approve/reject a Ghoshti created under `createdByRole` at `storeId`.
 * Officer-created → the RM who MANAGES that store, or any central/sysadmin. RM-created →
 * central/sysadmin only. Nobody may approve their own creation implicitly here — callers still
 * block self-approval by userId.
 *
 * Keyed on the managed store, not on zone. `Scope.zone` is `User.zone`, documented above as display
 * only and null for most Verde RMs, while an RM's stores can span several zones (one spans nine).
 * Matching on it meant an RM saw a pending Ghoshti at their own store — visibility already goes
 * through `rmStoreIds` — and was then refused by this check. It also let an RM whose zone happened
 * to match approve at a store they do not manage. The store is the scope axis everywhere else.
 */
export function canApproveGhoshti(
  scope: Scope,
  createdByRole: string | null | undefined,
  storeId: number | null | undefined,
): boolean {
  if (scope.role === "central" || scope.role === "sysadmin") return true;
  if (createdByRole === "officer" && scope.role === "regional") {
    const ids = rmStoreIds(scope);
    return ids !== "none" && storeId != null && ids.includes(storeId);
  }
  return false;
}

export interface Actor {
  name: string;
  code: string | null; // User.employeeCode, e.g. "VERDE123"
  userId: number | null;
}

/**
 * Audit identity: the ACTUAL logged-in user (never the impersonated persona) —
 * recorded on visit forms and campaign-outreach marks alongside the timestamp.
 */
/** Memoised per request — audit writes call this from many places in one action. */
export const getActor = cache(async (): Promise<Actor> => {
  const session = await getSession();
  if (!session) return { name: "Unknown", code: null, userId: null };
  const u = await prisma.user.findUnique({ where: { id: session.userId }, select: { name: true, employeeCode: true } });
  return { name: u?.name ?? "Unknown", code: u?.employeeCode ?? null, userId: session.userId };
});
