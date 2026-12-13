import "server-only";
import { NextResponse } from "next/server";
import { NO_STORE } from "./canonical-patient-http";
import { runCanonicalReadSnapshot } from "./canonical-read-snapshot";
import {
  broadcastMessagesWith,
  deleteStaffMessageOn,
  directMessagesWith,
  doctorOwnsPatient,
  editStaffMessageOn,
  getPatientWith,
  getPool,
  insertAuditRow,
  insertMessageOn,
  isVerifiedInboundReplyWith,
  listMessageDeliveriesWith,
  markConversationReadOn,
  messagingChannelWithSecretWith,
  patientIdsForOutboundRecipientWith,
  patientInDoctorScopeWith,
  patientMessagingConsentWith,
  patientThreadMessagesWith,
  recordMessageDeliveryOn,
  staffConversationListWith,
  unreadMessageCountWith,
  urgentUnreadMessageCountWith,
} from "./db";
import { bodyErrorResponse, readJsonBody } from "./http-body";
import {
  parseMessageId,
  parseMessageTarget,
  validateMessageEdit,
  validateOutgoingMessage,
} from "./messages";
import { isChannel } from "./messaging-channels";
import { sendOutbound } from "./messaging-send";
import { JSON_BODY_LIMIT_BYTES, MESSAGES_BODY_LIMIT_BYTES } from "./security-limits";
import { staffAdmissionRefusal } from "./staff-capability-editor";
import {
  staffOperationIdentity,
  staffOperationPatientScope,
  withStaffOperation,
} from "./staff-operation-runtime";
import { selectRequestStaffEnvelope } from "./staff-session-admission";
import { withTransaction } from "./transactions";

const MAX_BYTES = 8 * 1024 * 1024;
const SESSION_ENDED = "انتهت الجلسة. سجّل الدخول من جديد.";

class CanonicalMessageRefusal extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 401 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "CanonicalMessageRefusal";
  }
}

function messageFailure(error: unknown, fallback: string): NextResponse {
  if (error instanceof CanonicalMessageRefusal) {
    return NextResponse.json({ code: error.code, message: error.message }, { status: error.status, headers: NO_STORE });
  }
  if (error instanceof Error && error.message === "reply-out-of-thread") {
    return NextResponse.json(
      { code: "reply_out_of_thread", message: "لا يُردّ إلا على رسالة من المحادثة نفسها." },
      { status: 400, headers: NO_STORE },
    );
  }
  const refusal = staffAdmissionRefusal(error);
  if (refusal) {
    return NextResponse.json({ code: refusal.code, message: refusal.message }, { status: refusal.status, headers: NO_STORE });
  }
  return NextResponse.json({ message: fallback }, { status: 500, headers: NO_STORE });
}

/* ── 1) /api/messages (GET, POST, PATCH, DELETE) ─────────────────────────── */

export async function canonicalMessagesGet(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const url = new URL(request.url);
  try {
    if (url.searchParams.get("conversations") === "1") {
      const payload = await runCanonicalReadSnapshot(
        selected.handle,
        "messages.use",
        async (q, scope) => {
          const list = await staffConversationListWith(q, scope.userId, scope.patientScope);
          const unread = await unreadMessageCountWith(q, scope.userId, scope.patientScope);
          const urgent = await urgentUnreadMessageCountWith(q, scope.userId, scope.patientScope);
          return { ...list, unread, urgent, meUserId: scope.userId };
        },
        { errorPrefix: "CANONICAL_MESSAGES_CONVERSATIONS", maxBytes: MAX_BYTES },
      );
      return NextResponse.json(payload, { headers: NO_STORE });
    }

    if (url.searchParams.get("unread") === "1") {
      const payload = await runCanonicalReadSnapshot(
        selected.handle,
        "messages.use",
        async (q, scope) => {
          const unread = await unreadMessageCountWith(q, scope.userId, scope.patientScope);
          const urgent = await urgentUnreadMessageCountWith(q, scope.userId, scope.patientScope);
          return { unread, urgent };
        },
        { errorPrefix: "CANONICAL_MESSAGES_UNREAD", maxBytes: MAX_BYTES },
      );
      return NextResponse.json(payload, { headers: NO_STORE });
    }

    const withUser = Number(url.searchParams.get("withUser"));
    const withPatient = Number(url.searchParams.get("withPatient"));
    const isBroadcast = url.searchParams.get("broadcast") === "1";

    if (!isBroadcast && (!Number.isInteger(withUser) || withUser <= 0) && (!Number.isInteger(withPatient) || withPatient <= 0)) {
      return NextResponse.json({ message: "حدّد المحادثة المطلوبة." }, { status: 400, headers: NO_STORE });
    }

    // Opening a thread marks unread messages read in message_reads -> admitted write operation
    const payload = await withStaffOperation(getPool(), selected.handle, "messages.use", async (client, opHandle) => {
      const identity = await staffOperationIdentity(client, opHandle, "messages.use");
      if (isBroadcast) {
        const messages = await broadcastMessagesWith(client);
        await markConversationReadOn(client, identity.userId, { broadcast: true });
        return { messages };
      }
      if (Number.isInteger(withUser) && withUser > 0) {
        const messages = await directMessagesWith(client, identity.userId, withUser);
        await markConversationReadOn(client, identity.userId, { withUserId: withUser });
        return { messages };
      }
      const patientScope = await staffOperationPatientScope(client, opHandle, "messages.use");
      if (patientScope.kind === "none") {
        throw new CanonicalMessageRefusal("STAFF_OPERATION_RECORD_SCOPE_DENIED", 403, "غير مصرّح لك بالاطلاع على محادثات المرضى.");
      }
      const patient = await getPatientWith(client, withPatient);
      if (!patient) {
        throw new CanonicalMessageRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
      }
      if (patientScope.kind === "own") {
        const inside = await patientInDoctorScopeWith(client, patientScope.clinicianPartyId, withPatient);
        if (!inside) {
          throw new CanonicalMessageRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
        }
      }
      const messages = await patientThreadMessagesWith(client, withPatient);
      await markConversationReadOn(client, identity.userId, { withPatientId: withPatient });
      return { messages };
    });
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return messageFailure(error, "تعذّر تحميل المحادثة.");
  }
}

export async function canonicalMessagesPost(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let source: Record<string, unknown>;
  try {
    const raw = await readJsonBody(request, MESSAGES_BODY_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
    }
    source = raw as Record<string, unknown>;
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const target = parseMessageTarget(source.to);
  if (!target) {
    return NextResponse.json({ message: "جهة الرسالة غير صالحة." }, { status: 400, headers: NO_STORE });
  }
  if (target.type === "staff_all") {
    return NextResponse.json(
      { message: "المرسل من الطاقم يخاطب زميلًا أو مريضًا — صندوق المرضى للبوابة." },
      { status: 400, headers: NO_STORE },
    );
  }
  const verdict = validateOutgoingMessage(target, source);
  if (!verdict.ok) {
    return NextResponse.json({ message: verdict.message }, { status: 400, headers: NO_STORE });
  }
  const message = verdict.value;

  try {
    const created = await withStaffOperation(getPool(), selected.handle, "messages.use", async (client, opHandle) => {
      const identity = await staffOperationIdentity(client, opHandle, "messages.use");
      if (target.type === "user") {
        const { rows: [recipient] } = await client.query<{ is_active: boolean }>(
          `SELECT is_active FROM users WHERE id = $1 FOR SHARE`,
          [target.id!],
        );
        if (!recipient || !recipient.is_active) {
          throw new CanonicalMessageRefusal("recipient_not_found", 404, "الزميل غير موجود أو غير مفعّل.");
        }
      } else if (target.type === "patient") {
        const patientScope = await staffOperationPatientScope(client, opHandle, "messages.use");
        if (patientScope.kind === "none") {
          throw new CanonicalMessageRefusal("STAFF_OPERATION_RECORD_SCOPE_DENIED", 403, "غير مصرّح لك بمراسلة المرضى.");
        }
        const { rows: [patientRow] } = await client.query<{ id: number }>(
          `SELECT id FROM patients WHERE id = $1 FOR SHARE`,
          [target.id!],
        );
        if (!patientRow) {
          throw new CanonicalMessageRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
        }
        if (patientScope.kind === "own") {
          const inside = await doctorOwnsPatient(patientScope.clinicianPartyId, target.id!, client, "nowait");
          if (!inside) {
            throw new CanonicalMessageRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
          }
        }
      }

      return insertMessageOn(client, {
        senderType: "user",
        senderUserId: identity.userId,
        senderPatientId: null,
        recipientType: target.type === "staff_broadcast" ? "staff_all" : target.type,
        recipientUserId: target.type === "user" ? target.id! : null,
        recipientPatientId: target.type === "patient" ? target.id! : null,
        body: message.body,
        kind: message.kind,
        voiceMime: message.voiceMime,
        voiceData: message.voiceData,
        voiceMs: message.voiceMs,
        fileName: message.fileName,
        fileMime: message.fileMime,
        fileSize: message.fileSize,
        fileData: message.fileData,
        replyToId: message.replyToId,
      });
    });
    return NextResponse.json(created, { status: 201, headers: NO_STORE });
  } catch (error) {
    return messageFailure(error, "تعذّر إرسال الرسالة.");
  }
}

export async function canonicalMessagesPatch(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let body: Record<string, unknown>;
  try {
    const raw = await readJsonBody(request, MESSAGES_BODY_LIMIT_BYTES);
    body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  const verdict = validateMessageEdit(body);
  if (!verdict.ok) {
    return NextResponse.json({ message: verdict.message }, { status: 400, headers: NO_STORE });
  }

  try {
    const updated = await withStaffOperation(getPool(), selected.handle, "messages.use", async (client, opHandle) => {
      const identity = await staffOperationIdentity(client, opHandle, "messages.use");
      const { rows: [existing] } = await client.query<{ recipient_type: string; recipient_patient_id: number | null }>(
        `SELECT recipient_type, recipient_patient_id FROM messages WHERE id = $1 AND sender_type = 'user' AND sender_user_id = $2 FOR UPDATE`,
        [verdict.value.messageId, identity.userId],
      );
      if (!existing) {
        throw new CanonicalMessageRefusal("not_allowed", 403, "لا يمكن تعديل هذه الرسالة — النصية غير المحذوفة لك وحدك.");
      }
      if (existing.recipient_type === "patient" && existing.recipient_patient_id !== null) {
        const patientScope = await staffOperationPatientScope(client, opHandle, "messages.use");
        if (patientScope.kind === "none") {
          throw new CanonicalMessageRefusal("STAFF_OPERATION_RECORD_SCOPE_DENIED", 403, "غير مصرّح لك بتعديل رسائل هذا المريض.");
        }
        if (patientScope.kind === "own" && !(await doctorOwnsPatient(patientScope.clinicianPartyId, existing.recipient_patient_id, client, "nowait"))) {
          throw new CanonicalMessageRefusal("not_allowed", 403, "غير مصرّح لك بتعديل رسائل هذا المريض.");
        }
      }
      const res = await editStaffMessageOn(client, verdict.value.messageId, identity.userId, verdict.value.body);
      if (!res.ok) {
        throw new CanonicalMessageRefusal("not_allowed", 403, "لا يمكن تعديل هذه الرسالة — النصية غير المحذوفة لك وحدك.");
      }
      return res.message;
    });
    return NextResponse.json(updated, { headers: NO_STORE });
  } catch (error) {
    return messageFailure(error, "تعذّر تعديل الرسالة.");
  }
}

export async function canonicalMessagesDelete(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const url = new URL(request.url);
  const fromQuery = parseMessageId(url.searchParams.get("id"));
  let messageId = fromQuery;
  if (!messageId) {
    try {
      const body = (await readJsonBody(request, JSON_BODY_LIMIT_BYTES)) as Record<string, unknown>;
      messageId = parseMessageId(body?.messageId ?? body?.id);
    } catch (error) {
      const bounded = bodyErrorResponse(error);
      if (bounded) {
        bounded.headers.set("Cache-Control", "private, no-store");
        return bounded;
      }
    }
  }
  if (!messageId) {
    return NextResponse.json({ message: "حدّد الرسالة المطلوب حذفها." }, { status: 400, headers: NO_STORE });
  }
  const targetMessageId = messageId;

  try {
    const deleted = await withStaffOperation(getPool(), selected.handle, "messages.use", async (client, opHandle) => {
      const identity = await staffOperationIdentity(client, opHandle, "messages.use");
      const { rows: [existing] } = await client.query<{ recipient_type: string; recipient_patient_id: number | null }>(
        `SELECT recipient_type, recipient_patient_id FROM messages WHERE id = $1 AND sender_type = 'user' AND sender_user_id = $2 FOR UPDATE`,
        [targetMessageId, identity.userId],
      );
      if (!existing) {
        throw new CanonicalMessageRefusal("not_allowed", 403, "لا يمكن حذف هذه الرسالة — رسالتك غير المحذوفة وحدها.");
      }
      if (existing.recipient_type === "patient" && existing.recipient_patient_id !== null) {
        const patientScope = await staffOperationPatientScope(client, opHandle, "messages.use");
        if (patientScope.kind === "none") {
          throw new CanonicalMessageRefusal("STAFF_OPERATION_RECORD_SCOPE_DENIED", 403, "غير مصرّح لك بحذف رسائل هذا المريض.");
        }
        if (patientScope.kind === "own" && !(await doctorOwnsPatient(patientScope.clinicianPartyId, existing.recipient_patient_id, client, "nowait"))) {
          throw new CanonicalMessageRefusal("not_allowed", 403, "غير مصرّح لك بحذف رسائل هذا المريض.");
        }
      }
      const res = await deleteStaffMessageOn(client, targetMessageId, identity.userId);
      if (!res.ok) {
        throw new CanonicalMessageRefusal("not_allowed", 403, "لا يمكن حذف هذه الرسالة — رسالتك غير المحذوفة وحدها.");
      }
      return res.message;
    });
    return NextResponse.json(deleted, { headers: NO_STORE });
  } catch (error) {
    return messageFailure(error, "تعذّر حذف الرسالة.");
  }
}

/* ── 2) /api/messages/outbound (GET, POST) ───────────────────────────────── */

export async function canonicalOutboundMessagesGet(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  const params = new URL(request.url).searchParams;
  const rawPatientId = Number(params.get("patientId"));
  const patientId = Number.isInteger(rawPatientId) && rawPatientId > 0 ? rawPatientId : null;
  const channelParam = params.get("channel");
  const channel = isChannel(channelParam) ? channelParam : null;

  try {
    const payload = await runCanonicalReadSnapshot(
      selected.handle,
      "messages.use",
      async (q, scope) => {
        if (scope.patientScope.kind === "none") {
          throw new CanonicalMessageRefusal("STAFF_OPERATION_RECORD_SCOPE_DENIED", 403, "لا تملك نطاق الوصول لسجل رسائل المرضى.");
        }
        if (patientId !== null) {
          const patient = await getPatientWith(q, patientId);
          if (!patient) {
            throw new CanonicalMessageRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
          }
          if (scope.patientScope.kind === "own") {
            const inside = await patientInDoctorScopeWith(q, scope.patientScope.clinicianPartyId, patientId);
            if (!inside) {
              throw new CanonicalMessageRefusal("patient_not_found", 404, "ملف المريض غير موجود.");
            }
          }
        }
        const rows = await listMessageDeliveriesWith(
          q,
          { patientId, channel, limit: 200 },
          scope.patientScope.kind === "own" ? scope.patientScope.clinicianPartyId : null,
        );
        return { rows };
      },
      { errorPrefix: "CANONICAL_MESSAGES_OUTBOUND_LIST", maxBytes: MAX_BYTES },
    );
    return NextResponse.json(payload, { headers: NO_STORE });
  } catch (error) {
    return messageFailure(error, "تعذّر تحميل سجل الرسائل.");
  }
}

export async function canonicalOutboundMessagesPost(request: Request): Promise<NextResponse | null> {
  const selected = await selectRequestStaffEnvelope();
  if (selected.kind === "denied") {
    return NextResponse.json({ message: SESSION_ENDED }, { status: 401, headers: NO_STORE });
  }
  if (selected.kind !== "canonical") return null;

  let body: Record<string, unknown>;
  try {
    const raw = await readJsonBody(request, JSON_BODY_LIMIT_BYTES);
    body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  } catch (error) {
    const bounded = bodyErrorResponse(error);
    if (bounded) {
      bounded.headers.set("Cache-Control", "private, no-store");
      return bounded;
    }
    return NextResponse.json({ message: "طلب غير صالح." }, { status: 400, headers: NO_STORE });
  }

  if (!isChannel(body.channel)) {
    return NextResponse.json({ message: "اختر القناة: واتساب أو رسالة نصية أو بريد." }, { status: 400, headers: NO_STORE });
  }
  const channel = body.channel;
  const rawPatientId = Number(body.patientId);
  const requestedPatientId = Number.isInteger(rawPatientId) && rawPatientId > 0 ? rawPatientId : null;
  const typed = typeof body.to === "string" ? body.to.trim().slice(0, 200) : "";
  const replyToInboundId = typeof body.replyToInboundId === "number" ? body.replyToInboundId : null;
  const purpose = body.purpose === "reply" ? ("reply" as const) : ("manual" as const);
  const subject = typeof body.subject === "string" ? body.subject.slice(0, 200) : null;
  const textBody = typeof body.body === "string" ? body.body : "";

  try {
    // Phase 1: Admitted preflight transaction (never hold DB lease across external HTTP/SMTP!)
    const preflight = await withStaffOperation(getPool(), selected.handle, "messages.use", async (client, opHandle) => {
      const patientScope = await staffOperationPatientScope(client, opHandle, "messages.use");
      if (patientScope.kind === "none") {
        throw new CanonicalMessageRefusal("STAFF_OPERATION_RECORD_SCOPE_DENIED", 403, "لا تملك نطاق الوصول لمراسلة المرضى.");
      }

      let patient = requestedPatientId !== null ? await getPatientWith(client, requestedPatientId) : null;
      if (body.patientId !== undefined && body.patientId !== null && !patient) {
        throw new CanonicalMessageRefusal("patient_not_found", 404, "المريض غير موجود.");
      }
      if (patient && patientScope.kind === "own") {
        const inside = await patientInDoctorScopeWith(client, patientScope.clinicianPartyId, patient.id);
        if (!inside) {
          throw new CanonicalMessageRefusal("patient_not_found", 404, "المريض غير موجود.");
        }
      }

      const to = typed || (channel !== "email" ? patient?.phone ?? "" : patient?.email ?? "");
      if (!to) {
        throw new CanonicalMessageRefusal(
          "missing_recipient",
          400,
          channel === "email" ? "لا بريد لهذا المريض — أدخل بريد المستلم." : "لا رقم جوال لهذا المريض — أدخل الرقم.",
        );
      }

      const matchingPatients = await patientIdsForOutboundRecipientWith(client, channel, to);
      if (patient && matchingPatients.length > 0 && !matchingPatients.includes(patient.id)) {
        throw new CanonicalMessageRefusal("recipient_conflict", 409, "وسيلة التواصل تخص مريضًا آخر؛ اختر ملف المستلم الصحيح.");
      }
      if (!patient && matchingPatients.length > 1) {
        throw new CanonicalMessageRefusal("shared_recipient", 409, "وسيلة التواصل مشتركة بين مرضى؛ اختر ملف المريض قبل الإرسال.");
      }
      if (!patient && matchingPatients.length === 1) {
        const matched = await getPatientWith(client, matchingPatients[0]);
        if (matched && patientScope.kind === "own") {
          const inside = await patientInDoctorScopeWith(client, patientScope.clinicianPartyId, matched.id);
          if (!inside) {
            throw new CanonicalMessageRefusal("patient_not_found", 404, "المريض غير موجود.");
          }
        }
        patient = matched;
      }
      if (!patient && patientScope.kind === "own") {
        throw new CanonicalMessageRefusal(
          "own_scope_unlinked_recipient",
          403,
          "النطاق الشخصي يسمح بمراسلة مرضاك المسجلين فقط.",
        );
      }

      const identity = await staffOperationIdentity(client, opHandle, "messages.use");
      const channelSecret = await messagingChannelWithSecretWith(client, channel);
      const consent = patient ? await patientMessagingConsentWith(client, patient.id, channel) : null;
      const verifiedReply =
        replyToInboundId !== null
          ? await isVerifiedInboundReplyWith(client, {
              inboundId: replyToInboundId,
              channel,
              patientId: patient?.id ?? null,
              to,
            })
          : false;

      return {
        patient,
        to,
        identity,
        channelSecret,
        consent,
        verifiedReply,
      };
    });

    // Phase 2: External send + atomic delivery & audit recording
    let recordedDeliveryId: number | null = null;
    const result = await sendOutbound(
      {
        channel,
        to: preflight.to,
        subject,
        body: textBody,
        patientId: preflight.patient?.id ?? null,
        purpose,
        actor: preflight.identity.username,
        replyToInboundId,
      },
      {
        channel: async () => preflight.channelSecret,
        consent: async () => preflight.consent ?? { state: "unknown", mode: "opt_out" },
        verifyReply: async () => preflight.verifiedReply,
        record: async (deliveryInput) => {
          return withTransaction(getPool(), async (client) => {
            const id = await recordMessageDeliveryOn(client, deliveryInput);
            recordedDeliveryId = id;
            await insertAuditRow(client, {
              action: "messaging.send",
              entity: preflight.patient ? "patient" : "message_delivery",
              entityId: preflight.patient?.id ?? id,
              entityLabel: preflight.patient?.fullName ?? channel,
              details: { channel, ok: deliveryInput.status === "sent" },
              actor: preflight.identity.username,
              actorRole: preflight.identity.role,
            });
            return id;
          });
        },
      },
    );

    if (recordedDeliveryId === null) {
      await withTransaction(getPool(), async (client) => {
        await insertAuditRow(client, {
          action: "messaging.send",
          entity: preflight.patient ? "patient" : "message_delivery",
          entityId: preflight.patient?.id ?? result.deliveryId,
          entityLabel: preflight.patient?.fullName ?? channel,
          details: { channel, ok: result.ok },
          actor: preflight.identity.username,
          actorRole: preflight.identity.role,
        });
      });
    }

    return result.ok
      ? NextResponse.json(
          {
            ok: true,
            deliveryId: result.deliveryId,
            ...(result.logged ? {} : { message: "أُرسلت الرسالة، لكن تعذّر حفظها في السجل — لا تُعد إرسالها." }),
          },
          { status: 201, headers: NO_STORE },
        )
      : NextResponse.json(
          { ok: false, message: result.message, deliveryId: result.deliveryId },
          { status: result.status, headers: NO_STORE },
        );
  } catch (error) {
    return messageFailure(error, "تعذّر إرسال الرسالة.");
  }
}
