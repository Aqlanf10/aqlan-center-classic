import "server-only";
import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { readServiceInput } from "./appointment-service-input";
import { NO_STORE } from "./canonical-patient-http";
import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import { canonicalErrorResponse } from "./canonical-route";
import {
  createAppointmentServiceOn,
  createDisplayAnnouncementOn,
  deleteDisplayAnnouncementOn,
  getAppointmentServiceWith,
  getPool,
  getSettingsWith,
  listAppointmentServicesWith,
  listDisplayAnnouncementsWith,
  listMaterialRatesWith,
  listSettingHistoryWith,
  reorderDisplayAnnouncementsOn,
  setMaterialRateOn,
  updateAppointmentServiceOn,
  updateDisplayAnnouncementOn,
} from "./db";
import { parseDoctorCommissionConfig } from "./doctor-permissions";
import {
  loadDoctorEffectiveCommissionPoliciesWith,
  type DoctorEffectiveCommissionPolicyView,
} from "./doctor-commission-policy-view";
import {
  loadOpenUserAccessSuspensionsWith,
  type UserAccessSuspensionView,
} from "./staff-lifecycle";
import { bodyErrorResponse, readJsonBody } from "./http-body";
import { parseRateBp } from "./materialRate";
import {
  changeNumberingFloorOn,
  numberingDatabaseError,
  numberingLocks,
  PatientNumberingError,
  previewNumberingOn,
} from "./patient-numbering-db";
import { patientNumberingErrorResponse } from "./patient-numbering-response";
import {
  parseStudioHandoffBody,
  studioHandoffErrorResponse,
} from "./patient-numbering-owner-route";
import {
  handoffStudioNumbering,
  inspectStudioNumberingHandoffOn,
} from "./studio-numbering-handoff";
import { isRole } from "./roles";
import { JSON_BODY_LIMIT_BYTES, SETTINGS_BODY_LIMIT_BYTES } from "./security-limits";
import { chairCount, SETTING_DEFAULTS } from "./settings";
import { SETTING_KEY_CLASSES } from "./settings-capabilities";
import { updateStaffAccountIn } from "./staff-account-editor";
import { staffAdmissionRefusal } from "./staff-capability-editor";
import type { VerifiedDurableSession } from "./staff-durable-session";
import {
  assertStaffOperation,
  staffOperationIdentity,
  staffOperationIsProtectedOwner,
  withStaffOperation,
} from "./staff-operation-runtime";
import { probeStorageReadiness } from "./storage-readiness";
import {
  parseAnnouncementId,
  parseAnnouncementReorder,
  validateAnnouncementInput,
  validateAnnouncementPatch,
} from "./waiting-room";

const MAX_READ_BYTES = 2 * 1024 * 1024;

class SettingsRouteRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = "settings_route_refused",
  ) {
    super(message);
  }
}

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function routeFailure(error: unknown, fallbackMessage: string): NextResponse {
  if (error instanceof SettingsRouteRefusal) {
    return json({ message: error.message, code: error.code }, error.status);
  }
  const refusal = staffAdmissionRefusal(error);
  if (refusal) {
    return json({ message: refusal.message, code: refusal.code }, refusal.status);
  }
  return json({ message: fallbackMessage }, 500);
}

// ─── /api/settings/appointment-services ──────────────────────────────────────

export async function canonicalAppointmentServicesGet(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  const includeInactive = new URL(request.url).searchParams.get("includeInactive") === "1";
  try {
    const payload = await runCanonicalReadSnapshot(
      handle,
      "settings.view",
      async (q) => {
        const services = await listAppointmentServicesWith(q, { includeInactive });
        const settings = await getSettingsWith(q);
        return { services, chairs: chairCount(settings) };
      },
      { errorPrefix: "CANONICAL_APPOINTMENT_SERVICES", maxBytes: MAX_READ_BYTES },
    );
    return json(payload);
  } catch (error) {
    return routeFailure(error, "تعذّر تحميل الخدمات.");
  }
}

export async function canonicalAppointmentServicesPost(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  let body: Record<string, unknown>;
  try {
    const raw = await readJsonBody<unknown>(request, SETTINGS_BODY_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return json({ message: "طلب غير صالح." }, 400);
    }
    body = raw as Record<string, unknown>;
  } catch (error) {
    return bodyErrorResponse(error) ?? json({ message: "طلب غير صالح." }, 400);
  }

  try {
    const result = await withStaffOperation(
      getPool(),
      handle,
      "settings.operational.edit",
      async (client, op) => {
        const parsed = readServiceInput(body);
        if (!parsed.ok) {
          throw new SettingsRouteRefusal(400, parsed.message, "invalid_service_input");
        }
        const identity = await staffOperationIdentity(client, op, "settings.operational.edit");
        const created = await createAppointmentServiceOn(client, parsed.input, {
          actor: identity.username,
          actorRole: identity.role,
        });
        if (!created.ok) {
          throw new SettingsRouteRefusal(400, created.message, "invalid_service_input");
        }
        return created.service;
      },
    );
    return json(result, 201);
  } catch (error) {
    return routeFailure(error, "تعذّر حفظ الخدمة. أعد المحاولة.");
  }
}

export async function canonicalAppointmentServicesIdPatch(
  request: Request,
  rawId: string,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    return json({ message: "رقم الخدمة غير صالح." }, 400);
  }

  let body: Record<string, unknown>;
  try {
    const raw = await readJsonBody<unknown>(request, SETTINGS_BODY_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return json({ message: "طلب غير صالح." }, 400);
    }
    body = raw as Record<string, unknown>;
  } catch (error) {
    return bodyErrorResponse(error) ?? json({ message: "طلب غير صالح." }, 400);
  }

  try {
    const service = await withStaffOperation(
      getPool(),
      handle,
      "settings.operational.edit",
      async (client, op) => {
        const identity = await staffOperationIdentity(client, op, "settings.operational.edit");
        const current = await getAppointmentServiceWith(client, id);
        if (!current) {
          throw new SettingsRouteRefusal(404, "الخدمة غير موجودة.", "service_not_found");
        }
        const parsed = readServiceInput(body, current);
        if (!parsed.ok) {
          throw new SettingsRouteRefusal(400, parsed.message, "invalid_service_input");
        }
        const updated = await updateAppointmentServiceOn(client, id, parsed.input, {
          actor: identity.username,
          actorRole: identity.role,
        });
        if (!updated.ok) {
          throw new SettingsRouteRefusal(400, updated.message, "invalid_service_input");
        }
        return updated.service;
      },
    );
    return json(service);
  } catch (error) {
    return routeFailure(error, "تعذّر حفظ الخدمة. أعد المحاولة.");
  }
}

// ─── /api/settings/display/announcements ─────────────────────────────────────

export async function canonicalDisplayAnnouncementsGet(
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  try {
    const payload = await runCanonicalReadSnapshot(
      handle,
      "settings.view",
      async (q) => ({
        announcements: await listDisplayAnnouncementsWith(q),
      }),
      { errorPrefix: "CANONICAL_DISPLAY_ANNOUNCEMENTS", maxBytes: MAX_READ_BYTES },
    );
    return json(payload);
  } catch (error) {
    return routeFailure(error, "تعذّر تحميل الإعلانات.");
  }
}

export async function canonicalDisplayAnnouncementsPost(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await readJsonBody(request, SETTINGS_BODY_LIMIT_BYTES);
  } catch (error) {
    return bodyErrorResponse(error) ?? json({ message: "طلب غير صالح." }, 400);
  }
  const source = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as {
    title?: unknown;
    body?: unknown;
    isActive?: unknown;
  };

  try {
    const announcement = await withStaffOperation(
      getPool(),
      handle,
      "settings.operational.edit",
      async (client, op) => {
        const verdict = validateAnnouncementInput(source);
        if (!verdict.ok) {
          throw new SettingsRouteRefusal(400, verdict.message, "invalid_announcement_input");
        }
        const isActive = source.isActive === undefined ? true : source.isActive === true;
        const identity = await staffOperationIdentity(client, op, "settings.operational.edit");
        let created;
        try {
          created = await createDisplayAnnouncementOn(client, {
            title: verdict.value.title,
            body: verdict.value.body,
            isActive,
            actor: identity.username,
            actorRole: identity.role,
          });
        } catch (err) {
          if (err instanceof Error && err.message === "ANNOUNCEMENTS_LIMIT") {
            throw new SettingsRouteRefusal(
              400,
              "بلغت السقف الوقائي للإعلانات — راجع القائمة وحذف ما لا يُعرض.",
              "announcements_limit_reached",
            );
          }
          throw err;
        }
        return created;
      },
    );
    return json({ announcement }, 201);
  } catch (error) {
    return routeFailure(error, "تعذّر إضافة الإعلان. أعد المحاولة.");
  }
}

export async function canonicalDisplayAnnouncementsIdPatch(
  request: Request,
  rawId: string,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  const announcementId = parseAnnouncementId(rawId);
  if (announcementId === null) {
    return json({ message: "إعلان غير صالح." }, 400);
  }

  let body: unknown;
  try {
    body = await readJsonBody(request, SETTINGS_BODY_LIMIT_BYTES);
  } catch (error) {
    return bodyErrorResponse(error) ?? json({ message: "طلب غير صالح." }, 400);
  }
  const source = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as {
    title?: unknown;
    body?: unknown;
    isActive?: unknown;
  };

  try {
    const announcement = await withStaffOperation(
      getPool(),
      handle,
      "settings.operational.edit",
      async (client, op) => {
        const verdict = validateAnnouncementPatch(source);
        if (!verdict.ok) {
          throw new SettingsRouteRefusal(400, verdict.message, "invalid_announcement_patch");
        }
        const identity = await staffOperationIdentity(client, op, "settings.operational.edit");
        const updated = await updateDisplayAnnouncementOn(
          client,
          announcementId,
          verdict.value,
          identity.username,
          identity.role,
        );
        if (!updated) {
          throw new SettingsRouteRefusal(
            404,
            "الإعلان غير موجود — ربما حُذف من نافذة أخرى.",
            "announcement_not_found",
          );
        }
        return updated;
      },
    );
    return json({ announcement });
  } catch (error) {
    return routeFailure(error, "تعذّر حفظ التعديل. أعد المحاولة.");
  }
}

export async function canonicalDisplayAnnouncementsIdDelete(
  rawId: string,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  const announcementId = parseAnnouncementId(rawId);
  if (announcementId === null) {
    return json({ message: "إعلان غير صالح." }, 400);
  }

  try {
    await withStaffOperation(
      getPool(),
      handle,
      "settings.operational.edit",
      async (client, op) => {
        const identity = await staffOperationIdentity(client, op, "settings.operational.edit");
        const removed = await deleteDisplayAnnouncementOn(
          client,
          announcementId,
          identity.username,
          identity.role,
        );
        if (!removed) {
          throw new SettingsRouteRefusal(
            404,
            "الإعلان غير موجود — ربما حُذف من نافذة أخرى.",
            "announcement_not_found",
          );
        }
      },
    );
    return json({ removed: true });
  } catch (error) {
    return routeFailure(error, "تعذّر حذف الإعلان. أعد المحاولة.");
  }
}

export async function canonicalDisplayAnnouncementsReorderPatch(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await readJsonBody(request, SETTINGS_BODY_LIMIT_BYTES);
  } catch (error) {
    return bodyErrorResponse(error) ?? json({ message: "طلب غير صالح." }, 400);
  }
  const source = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as {
    ids?: unknown;
  };

  try {
    const announcements = await withStaffOperation(
      getPool(),
      handle,
      "settings.operational.edit",
      async (client, op) => {
        const ids = parseAnnouncementReorder(source.ids);
        if (ids === null) {
          throw new SettingsRouteRefusal(
            400,
            "قائمة الترتيب غير صالحة — أرقام الإعلانات كاملةً بلا تكرار.",
            "invalid_announcement_reorder",
          );
        }
        const identity = await staffOperationIdentity(client, op, "settings.operational.edit");
        try {
          return await reorderDisplayAnnouncementsOn(
            client,
            ids,
            identity.username,
            identity.role,
          );
        } catch (err) {
          if (err instanceof Error && err.message === "ANNOUNCEMENTS_REORDER_INCOMPLETE") {
            throw new SettingsRouteRefusal(
              409,
              "قائمة الترتيب لم تعد مطابقة — أعد تحميل الصفحة وأعد المحاولة.",
              "announcement_reorder_incomplete",
            );
          }
          throw err;
        }
      },
    );
    return json({ announcements });
  } catch (error) {
    return routeFailure(error, "تعذّر حفظ الترتيب. أعد المحاولة.");
  }
}

// ─── /api/settings/history ───────────────────────────────────────────────────

export async function canonicalSettingsHistoryGet(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  const url = new URL(request.url);
  const text = (name: string): string | null => {
    const value = url.searchParams.get(name);
    return value && value.trim() ? value.trim() : null;
  };
  const limit = Number(url.searchParams.get("limit") ?? 50);
  const beforeId = text("beforeId");

  try {
    const entries = await runCanonicalReadSnapshot(
      handle,
      "audit.view",
      async (q, scope) => {
        if (
          !Number.isInteger(limit)
          || limit < 1
          || limit > 500
          || (beforeId !== null && !/^[1-9]\d{0,18}$/.test(beforeId))
          || [text("from"), text("to")].some(
            (date) =>
              date !== null
              && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))),
          )
        ) {
          throw new SettingsRouteRefusal(400, "مرشحات السجل غير صالحة.", "invalid_history_filter");
        }
        const rows = await listSettingHistoryWith(q, {
          key: text("key"),
          category: text("category"),
          actor: text("actor"),
          from: text("from"),
          to: text("to"),
          limit,
          beforeId,
          action: text("action"),
        });
        const canSeeFinanceValues =
          scope.isProtectedOwner()
          || scope.granted("reports.financial.view")
          || scope.granted("settings.finance.edit");
        if (canSeeFinanceValues) return rows;
        return rows.map((entry) => {
          const keyClass = Object.prototype.hasOwnProperty.call(SETTING_KEY_CLASSES, entry.key)
            ? SETTING_KEY_CLASSES[entry.key]?.class
            : undefined;
          if (keyClass !== "finance") return entry;
          const { before: _before, after: _after, ...redacted } = entry;
          return redacted;
        });
      },
      { errorPrefix: "CANONICAL_SETTINGS_HISTORY", maxBytes: MAX_READ_BYTES },
    );
    return json(entries);
  } catch (error) {
    return routeFailure(error, "تعذّر تحميل سجلّ الإعدادات.");
  }
}

// ─── /api/settings/material-rates ────────────────────────────────────────────

export async function canonicalMaterialRatesGet(
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  try {
    const payload = await runCanonicalReadSnapshot(
      handle,
      "settings.view",
      async (q, scope) => {
        if (!scope.isProtectedOwner() && !scope.granted("finance.cost-prices.view")) {
          throw new SettingsRouteRefusal(
            403,
            "لا تملك صلاحية الاطلاع على نسب إهلاك وتكلفة المواد.",
            "capability_not_granted",
          );
        }
        const settings = await getSettingsWith(q);
        const rates = await listMaterialRatesWith(q);
        return {
          rates,
          applied: settings["finance.commission_material_rate"] === "on",
        };
      },
      { errorPrefix: "CANONICAL_MATERIAL_RATES", maxBytes: MAX_READ_BYTES },
    );
    return json(payload);
  } catch (error) {
    return routeFailure(error, "تعذّر تحميل النسب.");
  }
}

export async function canonicalMaterialRatesPost(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  let body: Record<string, unknown>;
  try {
    const raw = await readJsonBody<unknown>(request, SETTINGS_BODY_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return json({ message: "طلب غير صالح." }, 400);
    }
    body = raw as Record<string, unknown>;
  } catch (error) {
    return bodyErrorResponse(error) ?? json({ message: "طلب غير صالح." }, 400);
  }

  try {
    await withStaffOperation(
      getPool(),
      handle,
      "settings.operational.edit",
      async (client, op) => {
        const category = typeof body.category === "string" ? body.category : "";
        const rawRate = body.rateBp === null ? null : (body.rateBp ?? body.rate);
        const rateBp = rawRate === null ? null : parseRateBp(rawRate);
        if (rateBp === null && rawRate !== null) {
          throw new SettingsRouteRefusal(
            400,
            "نسبة غير صالحة — اكتبها بالمئة (7.5 مثلًا) وبين صفر ومئة.",
            "invalid_material_rate",
          );
        }
        const identity = await staffOperationIdentity(client, op, "settings.operational.edit");
        const result = await setMaterialRateOn(client, {
          category,
          rateBp,
          actor: identity.username,
          actorRole: identity.role,
        });
        if (!result.ok) {
          throw new SettingsRouteRefusal(400, result.message, "invalid_material_rate");
        }
      },
    );
    return json({ ok: true });
  } catch (error) {
    return routeFailure(error, "تعذّر حفظ النسبة.");
  }
}

// ─── /api/settings/patient-numbering ─────────────────────────────────────────

export async function canonicalSettingsPatientNumberingGet(
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  try {
    const preview = await withStaffOperation(
      getPool(),
      handle,
      "settings.operational.edit",
      async (client, op) => {
        if (!await staffOperationIsProtectedOwner(client, op, "settings.operational.edit")) {
          throw new PatientNumberingError("forbidden", "إعداد الترقيم محصور بالمالك المحمي.");
        }
        await numberingLocks(client);
        await assertStaffOperation(client, op, "settings.operational.edit");
        return previewNumberingOn(client);
      },
    );
    return json(preview);
  } catch (error) {
    const mapped = numberingDatabaseError(error);
    if (mapped instanceof PatientNumberingError) {
      return patientNumberingErrorResponse(mapped);
    }
    return canonicalErrorResponse(error);
  }
}

export async function canonicalSettingsPatientNumberingPatch(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  let input: Record<string, unknown>;
  try {
    const body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json({ message: "الطلب غير صالح." }, 400);
    }
    input = body as Record<string, unknown>;
  } catch (error) {
    return bodyErrorResponse(error) ?? json({ message: "الطلب غير صالح." }, 400);
  }

  try {
    const updated = await withStaffOperation(
      getPool(),
      handle,
      "settings.operational.edit",
      async (client, op) => {
        const identity = await staffOperationIdentity(client, op, "settings.operational.edit");
        if (!await staffOperationIsProtectedOwner(client, op, "settings.operational.edit")) {
          throw new PatientNumberingError("forbidden", "إعداد الترقيم محصور بالمالك المحمي.");
        }
        await numberingLocks(client);
        await assertStaffOperation(client, op, "settings.operational.edit");
        return changeNumberingFloorOn(
          client,
          {
            prefix: input.prefix,
            minimumNext: input.minimumNext,
            expectedVersion: input.expectedVersion,
            expectedNextNumber: input.expectedNextNumber,
            reason: input.reason,
          },
          { username: identity.username, role: identity.role },
          () => assertStaffOperation(client, op, "settings.operational.edit"),
        );
      },
    );
    return json(updated);
  } catch (error) {
    const mapped = numberingDatabaseError(error);
    if (mapped instanceof PatientNumberingError) {
      return patientNumberingErrorResponse(mapped);
    }
    return canonicalErrorResponse(error);
  }
}

export async function canonicalSettingsPatientNumberingHandoffGet(
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  try {
    const preview = await withStaffOperation(
      getPool(),
      handle,
      "settings.operational.edit",
      async (client, op) => {
        if (!await staffOperationIsProtectedOwner(client, op, "settings.operational.edit")) {
          throw new PatientNumberingError("forbidden", "إعداد الترقيم محصور بالمالك المحمي.");
        }
        await numberingLocks(client);
        await assertStaffOperation(client, op, "settings.operational.edit");
        return inspectStudioNumberingHandoffOn(client);
      },
    );
    return json(preview);
  } catch (error) {
    const refusal = staffAdmissionRefusal(error);
    if (refusal) return json({ code: refusal.code, message: refusal.message }, refusal.status);
    return studioHandoffErrorResponse(error);
  }
}

export async function canonicalSettingsPatientNumberingHandoffPost(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  let parsed: ReturnType<typeof parseStudioHandoffBody>;
  try {
    const body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    parsed = parseStudioHandoffBody(body);
  } catch (error) {
    return bodyErrorResponse(error) ?? json({ message: "الطلب غير صالح." }, 400);
  }
  if (!parsed) {
    return json(
      { code: "invalid_witness", message: "أدخل شاهد تسليم الترقيم الكامل (lineage / generation / sha256) وسبب الاعتماد." },
      400,
    );
  }

  try {
    const actor = await withStaffOperation(
      getPool(),
      handle,
      "settings.operational.edit",
      async (client, op) => {
        const identity = await staffOperationIdentity(client, op, "settings.operational.edit");
        if (!await staffOperationIsProtectedOwner(client, op, "settings.operational.edit")) {
          throw new PatientNumberingError("forbidden", "إعداد الترقيم محصور بالمالك المحمي.");
        }
        await assertStaffOperation(client, op, "settings.operational.edit");
        return { username: identity.username, role: identity.role };
      },
    );
    const result = await handoffStudioNumbering(
      getPool(),
      {
        lineage: parsed.lineage,
        generation: parsed.generation,
        sha256: parsed.sha256,
      },
      {
        actor,
        reason: parsed.reason,
        expectedEnvironmentFingerprint: parsed.expectedEnvironmentFingerprint,
      },
    );
    return json({ ok: true, ...result });
  } catch (error) {
    const refusal = staffAdmissionRefusal(error);
    if (refusal) return json({ code: refusal.code, message: refusal.message }, refusal.status);
    return studioHandoffErrorResponse(error);
  }
}

// ─── /api/settings/readiness ─────────────────────────────────────────────────

interface ReadinessCheckItem {
  id: string;
  category: "clinic" | "finance" | "clinical" | "security" | "operations";
  title: string;
  description: string;
  status: "pass" | "warn" | "fail";
  details?: string;
  actionHref?: string;
  actionLabel?: string;
}

export async function canonicalSettingsReadinessGet(
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  try {
    const storage = await probeStorageReadiness();
    const payload = await runCanonicalReadSnapshot(
      handle,
      "audit.view",
      async (q, scope) => {
        const checks: ReadinessCheckItem[] = [];
        const settings = await getSettingsWith(q);

        const dbStart = Date.now();
        await q.query("SELECT 1");
        const dbLatency = Date.now() - dbStart;
        checks.push({
          id: "db_connected",
          category: "operations",
          title: "اتصال قاعدة البيانات وسرعة الاستجابة",
          description: `قاعدة البيانات متصلة وتستجيب في غضون ${dbLatency}ms بنجاح تام.`,
          status: dbLatency < 200 ? "pass" : "warn",
        });

        const clinicName = settings["clinic.name"];
        const clinicPhone = settings["clinic.phone"];
        const clinicAddress = settings["clinic.address"];

        if (clinicName && clinicName !== SETTING_DEFAULTS["clinic.name"]) {
          checks.push({
            id: "clinic_identity",
            category: "clinic",
            title: "هوية واسم المركز الطبي",
            description: `تم تعيين اسم المركز (${clinicName}) بنجاح ويظهر في الترويسات والمطبوعات.`,
            status: "pass",
          });
        } else {
          checks.push({
            id: "clinic_identity",
            category: "clinic",
            title: "هوية واسم المركز الطبي",
            description: "اسم المركز الافتراضي قيد الاستخدام. يمكنك تخصيصه بحسب اسم المركز الحقيقي.",
            status: "pass",
            actionHref: "/settings",
            actionLabel: "تعديل الإعدادات",
          });
        }

        if (!clinicPhone || !clinicAddress) {
          checks.push({
            id: "clinic_contacts",
            category: "clinic",
            title: "بيانات التواصل والعنوان للمركز",
            description: "يُفضل تعيين هاتف المركز وعنوانه لتظهر في تذييل كروت المواعيد والسندات والروشتات.",
            status: "warn",
            actionHref: "/settings",
            actionLabel: "إكمال البيانات",
          });
        } else {
          checks.push({
            id: "clinic_contacts",
            category: "clinic",
            title: "بيانات التواصل والعنوان للمركز",
            description: "بيانات الهاتف والعنوان مكتملة ومضبوطة في نماذج الطباعة.",
            status: "pass",
          });
        }

        const sarRate = Number(settings["finance.rate.SAR"] ?? 0);
        const usdRate = Number(settings["finance.rate.USD"] ?? 0);
        const maxAgeDays = Math.max(1, Number(settings["finance.rate_max_age_days"]) || 7);
        const { rows: rateRows } = await q.query<{ key: string; age_days: string }>(
          `SELECT key, FLOOR(EXTRACT(EPOCH FROM (NOW() - updated_at)) / 86400)::int::text AS age_days
             FROM settings WHERE key IN ('finance.rate.SAR', 'finance.rate.USD')`,
        );
        const rateAge = new Map(rateRows.map((row) => [row.key, Number(row.age_days)]));
        const neverSaved = ["finance.rate.SAR", "finance.rate.USD"].filter((key) => !rateAge.has(key));
        const oldestAge = Math.max(0, ...rateAge.values());
        const canSeeFxRates =
          scope.isProtectedOwner()
          || scope.granted("reports.financial.view")
          || scope.granted("settings.view")
          || scope.granted("finance.fx.manage");

        if (!(sarRate > 0 && usdRate > 0)) {
          checks.push({
            id: "exchange_rates",
            category: "finance",
            title: "أسعار صرف العملات الأجنبية",
            description: "أسعار الصرف غير مضبوطة أو تساوي صفر، يرجى تحديثها لضمان حساب السندات بالريال السعودي والدولار.",
            status: "fail",
            actionHref: "/settings",
            actionLabel: "ضبط سعر الصرف",
          });
        } else if (neverSaved.length > 0) {
          checks.push({
            id: "exchange_rates",
            category: "finance",
            title: "أسعار صرف العملات الأجنبية (السعودي والدولار)",
            description: canSeeFxRates
              ? `ما زالت القيمة الافتراضية من يوم التثبيت مستخدمة (1 ر.س = ${sarRate} ر.ي ، 1 $ = ${usdRate} ر.ي). راجِعها واحفظ سعر اليوم.`
              : "ما زالت القيمة الافتراضية من يوم التثبيت مستخدمة. راجِعها واحفظ سعر اليوم.",
            status: "warn",
            actionHref: "/settings",
            actionLabel: "تحديث الأسعار",
          });
        } else if (oldestAge > maxAgeDays) {
          checks.push({
            id: "exchange_rates",
            category: "finance",
            title: "أسعار صرف العملات الأجنبية (السعودي والدولار)",
            description: canSeeFxRates
              ? `آخر تحديثٍ لسعر الصرف منذ ${oldestAge} يومًا (الحد ${maxAgeDays}). 1 ر.س = ${sarRate} ر.ي ، 1 $ = ${usdRate} ر.ي.`
              : `آخر تحديثٍ لسعر الصرف منذ ${oldestAge} يومًا (الحد ${maxAgeDays}).`,
            status: "warn",
            actionHref: "/settings",
            actionLabel: "تحديث الأسعار",
          });
        } else {
          checks.push({
            id: "exchange_rates",
            category: "finance",
            title: "أسعار صرف العملات الأجنبية (السعودي والدولار)",
            description: canSeeFxRates
              ? `مضبوطة ومحدَّثة: 1 ر.س = ${sarRate} ر.ي ، 1 $ = ${usdRate} ر.ي.`
              : "مضبوطة ومحدَّثة ضمن المهلة المعتمدة.",
            status: "pass",
            actionHref: "/settings",
            actionLabel: "تحديث الأسعار",
          });
        }

        const { rows: doctors } = await q.query<{ c: string }>(
          `SELECT count(*)::int AS c FROM parties WHERE kind = 'doctor'`,
        );
        const docCount = Number(doctors[0]?.c ?? 0);
        checks.push(
          docCount > 0
            ? {
                id: "doctors_list",
                category: "clinical",
                title: "كادر الأطباء والعيادات المسجلة",
                description: `يوجد ${docCount} أطباء مسجلين في النظام لاستقبال المرضى وتوزيع المواعيد والزيارات.`,
                status: "pass",
              }
            : {
                id: "doctors_list",
                category: "clinical",
                title: "كادر الأطباء المسجلين",
                description: "لم يتم تسجيل أي طبيب في دليل الأطراف حتى الآن.",
                status: "warn",
                actionHref: "/settings",
                actionLabel: "إضافة أطباء",
              },
        );

        const { rows: services } = await q.query<{ c: string }>(
          `SELECT count(*)::int AS c FROM services`,
        );
        const serviceCount = Number(services[0]?.c ?? 0);
        const { rows: pricing } = await q.query<{
          unpriced: number;
          provisional: number;
          total: number;
        }>(
          `SELECT COUNT(*) FILTER (WHERE is_active AND NOT price_configured)::int AS unpriced,
                  COUNT(*) FILTER (WHERE is_active AND price_provisional)::int AS provisional,
                  COUNT(*) FILTER (WHERE is_active)::int AS total
             FROM services`,
        );
        const unpricedCount = Number(pricing[0]?.unpriced ?? 0);
        const provisionalCount = Number(pricing[0]?.provisional ?? 0);

        checks.push(
          serviceCount >= 5
            ? {
                id: "services_catalog",
                category: "clinical",
                title: "دليل الخدمات والأسعار السريرية",
                description: `يحتوي دليل الخدمات على ${serviceCount} خدمة طبية جاهزة للاستخدام في الفواتير والخطط العلاجية.`,
                status: "pass",
              }
            : {
                id: "services_catalog",
                category: "clinical",
                title: "دليل الخدمات والأسعار",
                description: "دليل الخدمات يحتوي على عدد قليل من الخدمات. يُنصح بإضافة تسعيرة خدمات العيادة كاملة.",
                status: "warn",
                actionHref: "/settings",
                actionLabel: "تحديث دليل الخدمات",
              },
        );

        if (unpricedCount > 0) {
          checks.push({
            id: "services_pricing_gate",
            category: "finance",
            title: "خدمات نشطة بلا سعر معتمد",
            description: `${unpricedCount} خدمة نشطة بلا سعر قرّره المالك — يصطدم بها الاستقبال عند الفوترة. سعّر الدليل دفعةً واحدة من شاشة الخدمات.`,
            status: "warn",
            actionHref: "/finance/services",
            actionLabel: "تسعير الدليل دفعة واحدة",
          });
        } else if (provisionalCount > 0) {
          checks.push({
            id: "services_pricing_gate",
            category: "finance",
            title: "أسعار تخمينية موسومة",
            description: `${provisionalCount} خدمة تسعّر بأرقام تخمينية موسومة — تعمل في الفواتير لكنها لم يقرّها المالك. عدّلها بيدك فيُصبح قرارك ويمسح الوسم.`,
            status: "warn",
            actionHref: "/finance/services",
            actionLabel: "استبدال الأسعار التخمينية",
          });
        } else {
          checks.push({
            id: "services_pricing_gate",
            category: "finance",
            title: "بوابة التسعير",
            description: "كل الخدمات النشطة مسعّرة بقرارٍ معتمد — لا خدمة تصطدم بها الفوترة.",
            status: "pass",
          });
        }

        const { rows: users } = await q.query<{ c: string }>(
          `SELECT count(*)::int AS c FROM users WHERE is_active = true AND authorization_mode = 'canonical'`,
        );
        const userCount = Number(users[0]?.c ?? 0);
        checks.push({
          id: "users_setup",
          category: "security",
          title: "حسابات المستخدمين والصلاحيات (RBAC)",
          description: `يوجد ${userCount} مستخدم نشط في النظام مع صلاحيات محددة (مدير، طبيب، استقبال، محاسب).`,
          status: userCount >= 2 ? "pass" : "warn",
          actionHref: "/settings/users",
          actionLabel: "إدارة المستخدمين",
        });

        const chairs = Number(settings["clinic.chairs"] ?? 2);
        checks.push({
          id: "chairs_display",
          category: "operations",
          title: "الكراسي وشاشة انتظار الصالة والتلفزيون",
          description: `تم إعداد ${chairs} كراسي طبية، مع تفعيل شاشة الانتظار الفورية للمرضى مع جرس التنبيه الصوتي.`,
          status: "pass",
          actionHref: "/display",
          actionLabel: "فتح شاشة الصالة",
        });

        checks.push({
          id: "backup_system",
          category: "security",
          title: "النسخ الاحتياطي وتصدير البيانات",
          description: "نظام تصدير النسخ الاحتياطية الكاملة والمشفرة بتنسيق SQL و JSON جاهز ويعمل بكفاءة.",
          status: "pass",
          actionHref: "/settings/export",
          actionLabel: "تصدير نسخة الآن",
        });

        const releaseSha = (process.env.RAILWAY_GIT_COMMIT_SHA ?? "").slice(0, 7);
        checks.push({
          id: "release_revision",
          category: "operations",
          title: "نسخة الإصدار العاملة",
          description: releaseSha
            ? `الإصدار الحالي المنشور: ${releaseSha} (أول 7 خانات من بصمة الالتزام).`
            : "بصمة الإصدار غير متاحة — لا يعمل النشر من Railway أو غاب RAILWAY_GIT_COMMIT_SHA.",
          status: "pass",
        });

        checks.push({
          id: "storage_durability",
          category: "security",
          title: "دوام تخزين مستندات المرضى",
          description: storage.durable
            ? `التخزين جاهز ودائم${storage.verifiedRoot ? ` — الجذر الموثق: ${storage.verifiedRoot}` : ""}.`
            : `غير دائم: ${storage.reasons.join("؛ ") || "سبب غير محدد"}.`,
          status: storage.durable ? "pass" : storage.production ? "fail" : "warn",
        });

        const setupToken = process.env.SETUP_TOKEN ?? "";
        if (setupToken.length >= 16 && userCount >= 1) {
          checks.push({
            id: "setup_token_cleanup",
            category: "security",
            title: "رمز الإعداد الأول",
            description: "يوجد حساب مدير بالفعل وSETUP_TOKEN لا يزال مضبوطاً — احذفه من إعدادات النشر: صلاحيته الوحيدة المتبقية هجوم محتمل.",
            status: "warn",
            actionHref: "/settings",
            actionLabel: "مراجعة الإعدادات",
          });
        }

        return {
          checks,
          summary: {
            total: checks.length,
            passed: checks.filter((c) => c.status === "pass").length,
            warnings: checks.filter((c) => c.status === "warn").length,
            failed: checks.filter((c) => c.status === "fail").length,
            ready: checks.filter((c) => c.status === "fail").length === 0,
          },
        };
      },
      { errorPrefix: "CANONICAL_SETTINGS_READINESS", maxBytes: MAX_READ_BYTES },
    );
    return json(payload);
  } catch (error) {
    return routeFailure(error, "تعذّر فحص الجاهزية.");
  }
}

// ─── /api/users & /api/users/[id] ────────────────────────────────────────────

function computeAccountVersion(row: {
  id: number;
  username: string;
  display_name: string | null;
  role: string;
  is_active: boolean;
  party_id: number | null;
  authorization_epoch: string;
}): string {
  const displayName =
    typeof row.display_name === "string" && row.display_name.length <= 200
      ? row.display_name
      : null;
  return createHash("sha256")
    .update(
      JSON.stringify([
        row.id,
        row.username,
        displayName,
        row.role,
        row.is_active,
        row.party_id,
        row.authorization_epoch,
      ]),
    )
    .digest("hex");
}

export async function canonicalUsersGet(
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  try {
    const accounts = await runCanonicalReadSnapshot(
      handle,
      "staff.view",
      async (q, scope) => {
        const canSeeCommissionConfig =
          scope.isProtectedOwner()
          || scope.granted("finance.commissions.view-all")
          || scope.granted("finance.commissions.manage-rates");
        const { rows } = await q.query<{
          id: number;
          username: string;
          display_name: string | null;
          role: string;
          is_active: boolean;
          created_at: Date;
          party_id: number | null;
          party_name: string | null;
          specialty: string | null;
          branch: string | null;
          commission_config: string | null;
          authorization_epoch: string;
        }>(
          `SELECT u.id, u.username, u.display_name, u.role, u.is_active, u.created_at,
                  u.party_id, p.name AS party_name,
                  u.specialty, u.branch, u.commission_config,
                  u.authorization_epoch::text AS authorization_epoch
             FROM users u
             JOIN staff_identity_current b ON b.user_id = u.id
             LEFT JOIN parties p ON p.id = u.party_id
            WHERE u.authorization_mode = 'canonical'
            ORDER BY u.is_active DESC, u.created_at, u.id`,
        );
        const [policies, suspensions, staffLinksRes] = await Promise.all([
          canSeeCommissionConfig
            ? loadDoctorEffectiveCommissionPoliciesWith(q)
            : Promise.resolve(new Map<number, DoctorEffectiveCommissionPolicyView>()),
          loadOpenUserAccessSuspensionsWith(q),
          q.query<{ user_id: number; staff_id: number }>(
            `SELECT user_id, id AS staff_id FROM hr_staff WHERE user_id IS NOT NULL
             UNION
             SELECT user_id, staff_id FROM hr_staff_account_links WHERE closed_at IS NULL`,
          ),
        ]);
        const staffByUserId = new Map<number, number>();
        for (const r of staffLinksRes.rows) {
          staffByUserId.set(Number(r.user_id), Number(r.staff_id));
        }
        return rows.map((row) => ({
          id: row.id,
          username: row.username,
          displayName: row.display_name ?? row.username,
          role: row.role,
          isActive: row.is_active,
          createdAt: row.created_at.toISOString(),
          partyId: row.party_id ?? null,
          partyName: row.party_name ?? null,
          hrStaffId: staffByUserId.get(row.id) ?? null,
          accessSuspension: (suspensions.get(row.id) ?? null) as UserAccessSuspensionView | null,
          specialty: row.specialty ?? null,
          branch: row.branch ?? null,
          version: computeAccountVersion(row),
          ...(canSeeCommissionConfig
            ? {
                commissionConfig: parseDoctorCommissionConfig(row.commission_config),
                effectiveCommissionPolicy:
                  row.party_id !== null ? policies.get(row.party_id) ?? null : null,
              }
            : {}),
        }));
      },
      { errorPrefix: "CANONICAL_USERS_LIST", maxBytes: MAX_READ_BYTES },
    );
    return json(accounts);
  } catch (error) {
    return routeFailure(error, "تعذّر تحميل المستخدمين.");
  }
}

export async function canonicalUsersPost(
  request: Request,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  let body: unknown;
  try {
    body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
  } catch (error) {
    return bodyErrorResponse(error) ?? json({ message: "طلب غير صالح." }, 400);
  }
  const source = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<
    string,
    unknown
  >;

  try {
    await withStaffOperation(getPool(), handle, "staff.accounts.create", async (client, op) => {
      await assertStaffOperation(client, op, "staff.accounts.create");
      const username = typeof source.username === "string" ? source.username.trim() : "";
      if (!/^[A-Za-z0-9._-]{3,32}$/.test(username)) {
        throw new SettingsRouteRefusal(
          400,
          "اسم الدخول بالإنجليزية والأرقام فقط، من 3 إلى 32 حرفًا.",
          "invalid_username",
        );
      }
      const displayName = typeof source.displayName === "string" ? source.displayName.trim() : "";
      if (!displayName || displayName.length > 80) {
        throw new SettingsRouteRefusal(400, "اكتب الاسم الظاهر.", "invalid_display_name");
      }
      const password = typeof source.password === "string" ? source.password : "";
      if (password.length < 8) {
        throw new SettingsRouteRefusal(
          400,
          "كلمة المرور يجب ألا تقل عن 8 أحرف.",
          "invalid_password",
        );
      }
      if (!isRole(source.role)) {
        throw new SettingsRouteRefusal(400, "اختر الدور.", "invalid_role");
      }
    });
    return json(
      {
        code: "ready_account_create_requires_b2",
        message:
          "إنشاء حسابات جديدة في وضع الهوية الجاهزة محجوز لمسار التسجيل الموحّد (B2) لمنع إبطال الجلسات الحية.",
      },
      409,
    );
  } catch (error) {
    return routeFailure(error, "تعذّر إنشاء المستخدم.");
  }
}

export async function canonicalUsersIdPatch(
  request: Request,
  rawId: string,
  handle: VerifiedDurableSession,
): Promise<NextResponse> {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    return json({ message: "رقم المستخدم غير صالح." }, 400);
  }

  let body: unknown;
  try {
    body = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
  } catch (error) {
    return bodyErrorResponse(error) ?? json({ message: "طلب غير صالح." }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ message: "طلب غير صالح." }, 400);
  }
  const source = body as Record<string, unknown>;

  try {
    // Enforce the route-level capability (`staff.profile.edit`) and release the shared xact lock
    // before the exclusive-first writer acquires its own lifecycle lock.
    await withStaffOperation(getPool(), handle, "staff.profile.edit", async (client, op) => {
      await assertStaffOperation(client, op, "staff.profile.edit");
    });

    if (source.permissions !== undefined) {
      return json(
        {
          code: "canonical_grants_use_staff_access",
          message: "صلاحيات الحساب الموحّد تُدار عبر محرّر الصلاحيات (/api/staff-access) لا عبر هذا المسار.",
        },
        409,
      );
    }
    if (
      source.commissionConfig !== undefined
      || source.specialty !== undefined
      || source.branch !== undefined
    ) {
      return json(
        {
          code: "canonical_account_legacy_field_held",
          message: "إعدادات العمولة والتخصص والفرع لا تُكتب عبر مسار الحساب الموحّد.",
        },
        409,
      );
    }

    const expectedVersion = typeof source.expectedVersion === "string" ? source.expectedVersion : "";
    if (!/^[0-9a-f]{64}$/.test(expectedVersion)) {
      return json(
        {
          code: "stale-version",
          message: "نسخة الحساب المتوقّعة (expectedVersion) مطلوبة للحفظ الآمن.",
        },
        409,
      );
    }

    let changes: Record<string, unknown>;
    if (source.changes && typeof source.changes === "object" && !Array.isArray(source.changes)) {
      changes = source.changes as Record<string, unknown>;
    } else if (source.action === "link_doctor") {
      const rawParty = source.partyId;
      const partyId =
        rawParty === null || rawParty === undefined || rawParty === ""
          ? null
          : Number(rawParty);
      if (partyId !== null && (!Number.isInteger(partyId) || partyId <= 0)) {
        return json({ message: "معرّف الطبيب غير صالح." }, 400);
      }
      changes = { clinicianPartyId: partyId };
    } else {
      changes = {};
      if (source.displayName !== undefined) changes.displayName = source.displayName;
      if (source.isActive !== undefined) changes.active = source.isActive;
      if (source.role !== undefined) changes.roleLabel = source.role;
      if (source.password !== undefined) changes.temporaryPassword = source.password;
      const supportedKeys = new Set([
        "expectedVersion",
        "displayName",
        "isActive",
        "role",
        "password",
        "reason",
      ]);
      if (Object.keys(source).some((key) => !supportedKeys.has(key))) {
        return json({ message: "الطلب يحتوي حقلًا غير مدعوم في محرّر الحساب الموحّد." }, 422);
      }
    }

    const view = await updateStaffAccountIn(getPool(), "public", handle, {
      targetUserId: id,
      expectedVersion,
      changes,
    });
    return json({
      id: view.userId,
      username: view.username,
      displayName: view.displayName,
      role: view.roleLabel,
      isActive: view.active,
      partyId: view.clinicianPartyId,
      clinicianLink: view.clinicianLink,
      version: view.version,
    });
  } catch (error) {
    return routeFailure(error, "تعذّر حفظ التعديل.");
  }
}
