import "server-only";
import { NextResponse } from "next/server";
import { NO_STORE } from "./canonical-patient-http";
import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import {
  CLINIC_TIME_ZONE,
  getPatientWith,
  getPool,
  inventoryAlertsWith,
  issuedCostForPatientWith,
  listInventoryItemsWith,
  patientInDoctorScopeWith,
} from "./db";
import { bodyErrorResponse, readJsonBody } from "./http-body";
import { inventoryMovementForRead } from "./inventory-domain/presentation";
import { createPatientConsumptionCostReader } from "./inventory-domain/patient-consumption-cost";
import { inventoryDetailWithLinksOn, readInventoryValuationWith } from "./inventory-domain/read";
import { inventoryIntegrationEnabled } from "./inventory-domain/rollout";
import { CLINIC_BASE_CURRENCY } from "./money";
import { clinicDateString } from "./schedule";
import { JSON_BODY_LIMIT_BYTES } from "./security-limits";
import { staffAdmissionRefusal } from "./staff-capability-editor";
import { withStaffOperation } from "./staff-operation-runtime";
import { selectRequestStaffEnvelope } from "./staff-session-admission";

const MAX_BYTES = 4 * 1024 * 1024;
const SESSION_ENDED = "انتهت الجلسة. سجّل الدخول من جديد.";

class CanonicalInventoryRouteRefusal extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 401 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "CanonicalInventoryRouteRefusal";
  }
}

function inventoryFailure(error: unknown, fallback: string): NextResponse {
  if (error instanceof CanonicalInventoryRouteRefusal) {
    return NextResponse.json({ code: error.code, message: error.message }, { status: error.status, headers: NO_STORE });
  }
  const refusal = staffAdmissionRefusal(error);
  if (refusal) {
    return NextResponse.json({ code: refusal.code, message: refusal.message }, { status: refusal.status, headers: NO_STORE });
  }
  return NextResponse.json({ message: fallback }, { status: 500, headers: NO_STORE });
}

/* ── 1) GET & POST /api/inventory ────────────────────────────────────────── */

export async function canonicalInventoryGet(): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "inventory.references.view",
      async (q) => {
        const items = await listInventoryItemsWith(q);
        const alerts = await inventoryAlertsWith(q, clinicDateString(new Date(), CLINIC_TIME_ZONE));
        return { items, alerts };
      },
      { errorPrefix: "CANONICAL_INVENTORY_LIST", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return inventoryFailure(error, "تعذّر تحميل المخزون.");
  }
}

export async function canonicalInventoryPost(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  try {
    const raw = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    await withStaffOperation(getPool(), selected.handle, "inventory.items.create", async () => {
      throw new CanonicalInventoryRouteRefusal(
        "inventory_reference_setup_required",
        409,
        "كاتب المخزون التأسيسي القديم موقوف للجلسات الموحّدة — أنشئ الأصناف عبر إعداد مراجع المشتريات الموحّد (/api/inventory/procurement).",
      );
    });
    return NextResponse.json({ message: "مرفوض." }, { status: 409, headers: NO_STORE });
  } catch (error) {
    return inventoryFailure(error, "تعذّر إنشاء البند.");
  }
}

/* ── 2) GET & PATCH /api/inventory/[id] ──────────────────────────────────── */

export async function canonicalInventoryItemGet(rawId: string): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ message: "رقم البند غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "inventory.references.view",
      async (q, scope) => {
        const detail = await inventoryDetailWithLinksOn(q, id);
        if (!detail) {
          throw new CanonicalInventoryRouteRefusal("item_not_found", 404, "البند غير موجود.");
        }
        const canSeeCosts = scope.granted("inventory.costs.view");
        const canSeeSuppliers = scope.granted("finance.suppliers.view");
        return {
          ...detail,
          movements: detail.movements.map((movement) => {
            const projected = inventoryMovementForRead(movement, canSeeCosts);
            if (canSeeCosts && !canSeeSuppliers) {
              const { partyId: _p, payableId: _pay, ...withoutSupplierLinks } = projected as Record<string, unknown>;
              void _p;
              void _pay;
              return withoutSupplierLinks;
            }
            return projected;
          }),
        };
      },
      { errorPrefix: "CANONICAL_INVENTORY_DETAIL", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return inventoryFailure(error, "تعذّر تحميل تفاصيل البند.");
  }
}

export async function canonicalInventoryItemPatch(request: Request, rawId: string): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ message: "رقم البند غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const raw = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    await withStaffOperation(getPool(), selected.handle, "inventory.items.create", async () => {
      throw new CanonicalInventoryRouteRefusal(
        "inventory_reference_setup_required",
        409,
        "تعديل الأصناف عبر المسار التأسيسي القديم موقوف للجلسات الموحّدة — استعمل أوامر المراجع الموحّدة (/api/inventory/procurement).",
      );
    });
    return NextResponse.json({ message: "مرفوض." }, { status: 409, headers: NO_STORE });
  } catch (error) {
    return inventoryFailure(error, "تعذّر تعديل البند.");
  }
}

/* ── 3) POST /api/inventory/[id]/movements ───────────────────────────────── */

export async function canonicalInventoryMovementsPost(request: Request, rawId: string): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ message: "رقم البند غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const raw = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    await withStaffOperation(getPool(), selected.handle, "inventory.reconcile", async () => {
      throw new CanonicalInventoryRouteRefusal(
        "inventory_procurement_command_required",
        409,
        "كاتب حركات المخزون القديم موقوف للجلسات الموحّدة — تُسجَّل التوريدات والعُهد والتسويات عبر أوامر المشتريات والعهدة الموحّدة (/api/inventory/procurement).",
      );
    });
    return NextResponse.json({ message: "مرفوض." }, { status: 409, headers: NO_STORE });
  } catch (error) {
    return inventoryFailure(error, "تعذّر تسجيل حركة المخزون.");
  }
}

/* ── 4) GET /api/inventory/patient-cost & GET /api/inventory/value ───────── */

export async function canonicalInventoryPatientCostGet(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const url = new URL(request.url);
  const patientId = Number(url.searchParams.get("patientId"));
  const mode = url.searchParams.get("mode");
  if (!Number.isInteger(patientId) || patientId <= 0) {
    return NextResponse.json({ message: "رقم الملف غير صالح." }, { status: 400, headers: NO_STORE });
  }

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "read:inventory.patient-cost",
      async (q, scope) => {
        const patient = await getPatientWith(q, patientId);
        if (!patient) {
          throw new CanonicalInventoryRouteRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
        }
        if (scope.patientScope.kind === "own") {
          const inside = await patientInDoctorScopeWith(q, scope.patientScope.clinicianPartyId, patientId);
          if (!inside) {
            throw new CanonicalInventoryRouteRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
          }
        }
        if (inventoryIntegrationEnabled()) {
          const { rows: [ready] } = await q.query<{ ready: boolean }>(
            "SELECT to_regclass('custody_usage_events') IS NOT NULL AND to_regclass('supplier_invoice_postings') IS NOT NULL AND to_regclass('inventory_effective_invoice_allocations') IS NOT NULL AS ready",
          );
          if (ready?.ready) {
            const reader = createPatientConsumptionCostReader({
              snapshotPreverified: true,
              resolvePrincipal: async () => ({
                realmId: scope.realmId,
                subjectId: scope.subjectId,
                actorUserId: scope.userId,
                username: scope.username,
              }),
              authorizeRead: async (_client, principal, _actor, pid) => ({
                patientId: pid,
                realmId: principal.realmId,
                subjectId: principal.subjectId,
              }),
            });
            const sourced = await reader(
              { query: q.query, release() {} },
              { userId: scope.userId, username: scope.username, role: scope.role },
              String(patientId),
            );
            if (mode === "sourced") return sourced;
            const legacy = await issuedCostForPatientWith(q, patientId);
            return { ...legacy, consumptionCost: sourced };
          }
        }
        if (mode === "sourced") {
          throw new CanonicalInventoryRouteRefusal(
            "schema_not_ready",
            409,
            "قارئ تكلفة استهلاك المريض الموحّد بانتظار تفعيل جداول العهدة وفواتير الموردين.",
          );
        }
        return issuedCostForPatientWith(q, patientId);
      },
      { errorPrefix: "CANONICAL_INVENTORY_PATIENT_COST", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return inventoryFailure(error, "تعذّر حساب تكلفة المواد.");
  }
}

export async function canonicalInventoryValueGet(): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "inventory.costs.view",
      async (q) => {
        const valuation = await readInventoryValuationWith(q);
        return { ...valuation, baseCurrency: CLINIC_BASE_CURRENCY };
      },
      { errorPrefix: "CANONICAL_INVENTORY_VALUE", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return inventoryFailure(error, "تعذّر حساب قيمة المخزون.");
  }
}
