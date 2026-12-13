import { assertCorrectDatabaseProject } from "./database-scope";
import { insertAuditRow, type DbClient, type DbPool } from "./db";
import { studioPrivacyReceipts } from "./experimental-migration-lineage";
import { resolveOwnerSetupEnvironment } from "./owner-setup";
import {
  inspectStudioNumberingAuthority,
  resolveClientLineage,
  sealStudioNumberingSource,
  type StudioAuthorityInspection,
  type StudioNumberingWitness,
} from "./patient-numbering-authority";

export interface StudioNumberingHandoffOptions {
  readonly actor?: {
    readonly username: string;
    readonly role: string | null;
  };
  readonly reason?: string | null;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly expectedEnvironmentFingerprint?: string | null;
}

export interface StudioNumberingHandoffResult {
  readonly alreadyCompleted: boolean;
  readonly writerId: string;
  readonly lineage: string;
  readonly activePrefix: string;
  readonly startNumbers: Record<string, string>;
  readonly reservedThrough: Record<string, string>;
  readonly environmentLabel: string;
}

export interface StudioNumberingHandoffPreview {
  readonly environmentLabel: string;
  readonly environmentFingerprint: string;
  readonly writer: {
    readonly instanceId: string;
    readonly state: "active" | "restored" | "transferred";
    readonly archiveWriterMatchesSelf: boolean;
    readonly hasSuccessor: boolean;
  };
  readonly holdClassification:
    | "active"
    | "studio_handoff_held"
    | "restore_target_held"
    | "transferred";
  readonly holdReasonAr: string;
  readonly lineage: string;
  readonly hasStudio0095Receipt: boolean;
  readonly hasMigration0104Receipt: boolean;
  readonly databaseObserved: {
    readonly noteAr: string;
    readonly sequenceLastValue: string;
    readonly sequenceIsCalled: boolean;
    readonly committedPatientCount: number;
    readonly committedMaxByPrefix: Record<string, string>;
    readonly retiredMaxByPrefix: Record<string, string>;
    readonly studioOwnerMirrorPolicy: { prefix: string; startNumber: string } | null;
    readonly currentPolicy: { prefix: string; minimumNext: string; version: string } | null;
    readonly customSeries: ReadonlyArray<{ prefix: string; startingNumber: string; lastIssued: string }>;
  };
  readonly externalStudioAuthority: StudioAuthorityInspection;
  readonly readyToHandoff: boolean;
  readonly blockerCode: string | null;
  readonly blockerMessageAr: string | null;
  readonly requiredEvidenceAr: string | null;
}

function normalizeReason(raw: string | null | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed.length >= 3 ? trimmed.slice(0, 300) : "اعتماد تسليم ترقيم Studio للقاعدة التجريبية";
}

export async function inspectStudioNumberingHandoffOn(
  client: Pick<DbClient, "query">,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<StudioNumberingHandoffPreview> {
  assertCorrectDatabaseProject(environment);
  const envInfo = await resolveOwnerSetupEnvironment(client, environment);
  const lineage = await resolveClientLineage(client);

  const { rows: [writerRow] } = await client.query<{
    instance_id: string;
    state: "active" | "restored" | "transferred";
    archive_writer: string | null;
    successor: string | null;
  }>(
    `SELECT instance_id::text AS instance_id,
            state,
            archive_writer::text AS archive_writer,
            successor::text AS successor
       FROM patient_number_writer
      WHERE singleton`,
  );
  if (!writerRow) {
    throw new Error("STUDIO_NUMBERING_WRITER_MISSING");
  }

  const { rows: [receiptRow] } = await client.query<{
    has_studio_0095: boolean;
    has_0104: boolean;
  }>(
    `SELECT EXISTS (
              SELECT 1 FROM schema_migrations
               WHERE version = '0095'
                 AND name = 'ortho_privacy_permissions'
                 AND NOT adopted
                 AND checksum = ANY($1::text[])
            ) AS has_studio_0095,
            EXISTS (
              SELECT 1 FROM schema_migrations
               WHERE version = '0104'
                 AND name = 'studio_numbering_handoff'
            ) AS has_0104`,
    [studioPrivacyReceipts],
  );

  const { rows: [seqRow] } = await client.query<{ last_value: string; is_called: boolean }>(
    "SELECT last_value::text AS last_value, is_called FROM patient_number_seq",
  );
  const { rows: [countRow] } = await client.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM patients",
  );
  const { rows: committedRows } = await client.query<{ prefix: string; max_suffix: string }>(
    `SELECT split_part(upper(trim(patient_number)), '-', 1) AS prefix,
            max(aqlan_series_suffix(patient_number, split_part(upper(trim(patient_number)), '-', 1)))::text AS max_suffix
       FROM patients
      WHERE upper(trim(patient_number)) ~ '^[A-Z]{1,8}-[0-9]+$'
      GROUP BY 1
      ORDER BY 1`,
  );
  const { rows: retiredRows } = await client.query<{ prefix: string; max_suffix: string }>(
    `SELECT split_part(upper(trim(patient_number)), '-', 1) AS prefix,
            max(aqlan_series_suffix(patient_number, split_part(upper(trim(patient_number)), '-', 1)))::text AS max_suffix
       FROM retired_patient_numbers
      WHERE upper(trim(patient_number)) ~ '^[A-Z]{1,8}-[0-9]+$'
      GROUP BY 1
      ORDER BY 1`,
  );
  const { rows: [mirrorRow] } = await client.query<{ value: string }>(
    "SELECT value FROM settings WHERE key = '__owner.patient_numbering'",
  );
  const { rows: [policyRow] } = await client.query<{ prefix: string; minimum_next: string; version: string }>(
    "SELECT prefix, minimum_next::text AS minimum_next, version::text AS version FROM patient_numbering_policy WHERE singleton",
  );
  const { rows: seriesRows } = await client.query<{ prefix: string; starting_number: string; last_issued: string }>(
    "SELECT prefix, starting_number::text AS starting_number, last_issued::text AS last_issued FROM patient_number_series ORDER BY prefix",
  );

  let studioOwnerMirrorPolicy: { prefix: string; startNumber: string } | null = null;
  if (mirrorRow?.value) {
    try {
      const parsed = JSON.parse(mirrorRow.value) as { prefix?: unknown; startNumber?: unknown };
      if (typeof parsed?.prefix === "string" && parsed.startNumber !== undefined) {
        studioOwnerMirrorPolicy = { prefix: parsed.prefix, startNumber: String(parsed.startNumber) };
      }
    } catch {
      studioOwnerMirrorPolicy = null;
    }
  }

  const archiveWriterMatchesSelf =
    writerRow.archive_writer !== null && writerRow.archive_writer === writerRow.instance_id;
  const hasSuccessor = writerRow.successor !== null;
  const hasStudio0095Receipt = Boolean(receiptRow?.has_studio_0095);
  const hasMigration0104Receipt = Boolean(receiptRow?.has_0104);

  let holdClassification: StudioNumberingHandoffPreview["holdClassification"];
  let holdReasonAr: string;
  if (writerRow.state === "active") {
    holdClassification = "active";
    holdReasonAr = "جهة إصدار أرقام ملفات المرضى مفعّلة حاليًا ولا يوجد وقف على الإصدار.";
  } else if (
    writerRow.state === "restored"
    && archiveWriterMatchesSelf
    && !hasSuccessor
    && hasStudio0095Receipt
  ) {
    holdClassification = "studio_handoff_held";
    holdReasonAr =
      "وقف تسليم ترقيم Studio (الهجرة 0104) على قاعدة المصدر التجريبية نفسها (archive_writer = instance_id ولا يوجد successor). أُوقف الإصدار لمنع تداخل الأرقام حتى التحقق من أعلى رقم حجزته نسخة Studio السابقة.";
  } else if (writerRow.state === "restored") {
    holdClassification = "restore_target_held";
    holdReasonAr =
      "هذه القاعدة في حالة نسخة مستعادة من كاتب آخر (archive_writer يختلف عن instance_id أو بلا إيصال Studio الأصلي)؛ لا يُرفع الوقف عبر تسليم Studio لكي تبقى حماية النسخ المستعادة قائمة.";
  } else {
    holdClassification = "transferred";
    holdReasonAr =
      "تم نقل صلاحية إصدار أرقام الملفات من هذه القاعدة إلى قاعدة لاحقة (successor)، لذا يبقى الإصدار هنا مقفلاً نهائيًا.";
  }

  const externalStudioAuthority = await inspectStudioNumberingAuthority(lineage, mirrorRow?.value ?? null);

  let readyToHandoff = false;
  let blockerCode: string | null = null;
  let blockerMessageAr: string | null = null;
  let requiredEvidenceAr: string | null = null;

  if (holdClassification === "studio_handoff_held") {
    if (externalStudioAuthority.status === "present" && externalStudioAuthority.mirrorMatches !== false) {
      readyToHandoff = true;
    } else if (
      externalStudioAuthority.status === "missing_file"
      || externalStudioAuthority.status === "missing_lineage"
    ) {
      blockerCode = "STUDIO_NUMBERING_SOURCE_MISSING";
      blockerMessageAr =
        "ملف سلطة الترقيم الخارجي لنسخة Studio (patient-numbering-state.json) غير متاح للسلسلة الحالية، لذا يتعذّر إثبات الأرقام التي حُجزت خارج جدول المرضى (مثل العمليات المتراجعة قبل الحفظ). بقيت حماية وقف الإصدار مفعّلة دون افتراض MAX(patients) أو 7000.";
      requiredEvidenceAr =
        `يلزم تزويد مسار PATIENT_NUMBERING_AUTHORITY_DIR بملف patient-numbering-state.json الأصلي من حاوية/قرص Studio المتوقف الذي يتضمن السجل الخاص بالسلسلة (${lineage}) وبصمته SHA-256 وحقله reservedThrough قبل رفع الوقف.`;
    } else if (externalStudioAuthority.mirrorMatches === false) {
      blockerCode = "STUDIO_NUMBERING_POLICY_MISMATCH";
      blockerMessageAr =
        "بيانات ملف سلطة الترقيم الخارجي لا تطابق سياسة __owner.patient_numbering المحفوظة في إعدادات القاعدة؛ بقيت الحماية مفعّلة لمنع اعتماد شاهد متعارض.";
      requiredEvidenceAr =
        "يلزم مطابقة ملف patient-numbering-state.json الأصلي لنفس قاعدة Studio وإعداداتها قبل اعتماد التسليم.";
    } else {
      blockerCode = "STUDIO_NUMBERING_SOURCE_INVALID";
      blockerMessageAr =
        "ملف سلطة الترقيم الخارجي تالف أو بصيغة غير صالحة؛ بقيت الحماية مفعّلة.";
      requiredEvidenceAr =
        `يلزم توفير نسخة سليمة من ملف patient-numbering-state.json الأصلي للسلسلة (${lineage}).`;
    }
  } else if (holdClassification === "restore_target_held") {
    blockerCode = "RESTORE_TARGET_PROTECTED";
    blockerMessageAr =
      "لا يُسمح برفع وقف قاعدة مستعادة عبر مسار تسليم Studio؛ حماية النسخ المستعادة باقية.";
    requiredEvidenceAr =
      "لا تستخدم نقل جهة الإصدار من قاعدة العيادة الإنتاجية؛ النسخ المستعادة تبقى مقفلة ما لم يُعتمد نقل رسمي بين قاعدتين تجريبيتين معزولتين.";
  } else if (holdClassification === "transferred") {
    blockerCode = "WRITER_ALREADY_TRANSFERRED";
    blockerMessageAr = "صلاحية الإصدار منقولة سلفًا من هذه القاعدة ولا يمكن إعادة فتحها.";
  }

  return {
    environmentLabel: envInfo.label,
    environmentFingerprint: envInfo.fingerprint,
    writer: {
      instanceId: writerRow.instance_id,
      state: writerRow.state,
      archiveWriterMatchesSelf,
      hasSuccessor,
    },
    holdClassification,
    holdReasonAr,
    lineage,
    hasStudio0095Receipt,
    hasMigration0104Receipt,
    databaseObserved: {
      noteAr:
        "الأرقام المرصودة داخل القاعدة تعكس السجلات المحفوظة والعداد فقط، ولا تثبت وحدها أرقام البادئات المخصصة التي حجزها Studio في ملفه الخارجي قبل التراجع عن معاملة غير مكتملة.",
      sequenceLastValue: seqRow?.last_value ?? "0",
      sequenceIsCalled: Boolean(seqRow?.is_called),
      committedPatientCount: countRow?.count ?? 0,
      committedMaxByPrefix: Object.fromEntries(committedRows.map((r) => [r.prefix, r.max_suffix])),
      retiredMaxByPrefix: Object.fromEntries(retiredRows.map((r) => [r.prefix, r.max_suffix])),
      studioOwnerMirrorPolicy,
      currentPolicy: policyRow
        ? { prefix: policyRow.prefix, minimumNext: policyRow.minimum_next, version: policyRow.version }
        : null,
      customSeries: seriesRows.map((r) => ({
        prefix: r.prefix,
        startingNumber: r.starting_number,
        lastIssued: r.last_issued,
      })),
    },
    externalStudioAuthority,
    readyToHandoff,
    blockerCode,
    blockerMessageAr,
    requiredEvidenceAr,
  };
}

export async function inspectStudioNumberingHandoff(
  pool: Pick<DbPool, "connect">,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<StudioNumberingHandoffPreview> {
  const client = await pool.connect();
  try {
    return await inspectStudioNumberingHandoffOn(client, environment);
  } finally {
    client.release();
  }
}

/** Maintenance operation against the original Studio database and its independent
 * external record. Archives cannot release their own number writer through this path. */
export async function handoffStudioNumbering(
  pool: Pick<DbPool, "connect">,
  expected: StudioNumberingWitness,
  options?: StudioNumberingHandoffOptions,
): Promise<StudioNumberingHandoffResult> {
  const environment = options?.environment ?? process.env;
  assertCorrectDatabaseProject(environment);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('patient_numbering'))");

    const envInfo = await resolveOwnerSetupEnvironment(client, environment);
    if (
      options?.expectedEnvironmentFingerprint
      && options.expectedEnvironmentFingerprint !== envInfo.fingerprint
    ) {
      throw new Error("STUDIO_NUMBERING_ENVIRONMENT_MISMATCH");
    }

    const { rows: [writer] } = await client.query<{
      id: string;
      state: "active" | "restored" | "transferred";
      archive_writer: string | null;
      successor: string | null;
      has_studio_0095: boolean;
    }>(
      `SELECT w.instance_id::text AS id,
              w.state,
              w.archive_writer::text AS archive_writer,
              w.successor::text AS successor,
              EXISTS (
                SELECT 1 FROM schema_migrations
                 WHERE version = '0095'
                   AND name = 'ortho_privacy_permissions'
                   AND NOT adopted
                   AND checksum = ANY($1::text[])
              ) AS has_studio_0095
         FROM patient_number_writer w
        WHERE singleton
        FOR UPDATE`,
      [studioPrivacyReceipts],
    );

    const actualLineage = await resolveClientLineage(client);
    if (!writer || !writer.has_studio_0095 || expected.lineage !== actualLineage) {
      throw new Error("STUDIO_NUMBERING_WRITER_MISMATCH");
    }

    const { rows: [policy] } = await client.query<{ value: string }>(
      "SELECT value FROM settings WHERE key='__owner.patient_numbering'",
    );
    const mirror = policy?.value ?? null;

    if (
      writer.state === "active"
      && writer.archive_writer === null
      && writer.successor === null
    ) {
      const priorInspection = await inspectStudioNumberingAuthority(expected.lineage, mirror);
      if (priorInspection.entryStatus !== "sealed" || priorInspection.transferredTo !== writer.id) {
        throw new Error("STUDIO_NUMBERING_WRITER_MISMATCH");
      }
      const verifiedRecord = await sealStudioNumberingSource(expected, writer.id, mirror);
      await client.query("COMMIT");
      return {
        alreadyCompleted: true,
        writerId: writer.id,
        lineage: verifiedRecord.lineage,
        activePrefix: verifiedRecord.activePrefix,
        startNumbers: { ...verifiedRecord.startNumbers },
        reservedThrough: { ...verifiedRecord.reservedThrough },
        environmentLabel: envInfo.label,
      };
    }

    if (
      writer.state !== "restored"
      || writer.archive_writer !== writer.id
      || writer.successor !== null
    ) {
      throw new Error("STUDIO_NUMBERING_WRITER_MISMATCH");
    }

    const source = await sealStudioNumberingSource(expected, writer.id, mirror);
    for (const [prefix, start] of Object.entries(source.startNumbers)) {
      const issued = source.reservedThrough[prefix] ?? "0";
      if (prefix === "P") {
        const floor = BigInt(start) - 1n > BigInt(issued) ? BigInt(start) - 1n : BigInt(issued);
        if (floor > 0n) {
          await client.query(
            `SELECT setval('patient_number_seq', greatest(last_value,$1::bigint),
               is_called OR last_value <= $1::bigint) FROM patient_number_seq`,
            [floor.toString()],
          );
        }
      } else {
        await client.query(
          `INSERT INTO patient_number_series(prefix,starting_number,last_issued) VALUES($1,$2,$3)
             ON CONFLICT(prefix) DO UPDATE SET
               starting_number=greatest(patient_number_series.starting_number,excluded.starting_number),
               last_issued=greatest(patient_number_series.last_issued,excluded.last_issued)`,
          [prefix, start, issued],
        );
      }
    }

    await client.query(
      `INSERT INTO patient_numbering_policy(singleton,minimum_next,version,prefix)
         VALUES(true,greatest(7000,$1::bigint),2,$2)
         ON CONFLICT(singleton) DO UPDATE SET
           minimum_next=greatest(patient_numbering_policy.minimum_next,excluded.minimum_next),
           version=patient_numbering_policy.version+1,
           prefix=excluded.prefix
         WHERE patient_numbering_policy.prefix<>excluded.prefix
            OR patient_numbering_policy.minimum_next<excluded.minimum_next`,
      [source.startNumbers.P ?? "7000", source.activePrefix],
    );

    await client.query(
      "UPDATE patient_number_writer SET state='active', archive_writer=NULL WHERE instance_id=$1",
      [writer.id],
    );

    await insertAuditRow(client, {
      action: "patient.numbering.studio_handoff",
      entity: "patient_numbering",
      entityId: writer.id,
      entityLabel: source.lineage,
      actor: options?.actor?.username ?? "operator:cli",
      actorRole: options?.actor?.role ?? "admin",
      details: {
        writerId: writer.id,
        lineage: source.lineage,
        generation: source.generation,
        witnessSha256: expected.sha256,
        activePrefix: source.activePrefix,
        startNumbers: source.startNumbers,
        reservedThrough: source.reservedThrough,
        environmentLabel: envInfo.label,
        reason: normalizeReason(options?.reason),
      },
    });

    await client.query("COMMIT");
    return {
      alreadyCompleted: false,
      writerId: writer.id,
      lineage: source.lineage,
      activePrefix: source.activePrefix,
      startNumbers: { ...source.startNumbers },
      reservedThrough: { ...source.reservedThrough },
      environmentLabel: envInfo.label,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
