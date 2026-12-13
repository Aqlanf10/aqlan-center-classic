import { readExplicitOwner } from "./verified-owner-binding";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { SessionPayload } from "./auth";
import {
  PATIENT_NUMBER_MAX,
  PATIENT_PREFIX_PATTERN,
  formatCanonicalPatientNumber,
  parseCanonicalPatientNumber,
  parseNumberingRequest,
  planPatientNumbering,
  type PrefixSnapshot,
} from "./patient-numbering-policy";
import {
  planRestoredNumberingFloor,
  type IndependentNumberingWatermark,
  type RestoreNumberingBinding,
} from "./restore/numbering-floor-policy";
import {
  reserveRestoredNumber,
  type IndependentReservationBackend,
  type IndependentReservationTransaction,
} from "./restore/numbering-reservation";

export interface MinimalDbClient {
  query<Row = Record<string, unknown>>(
    sql: string,
    values?: readonly unknown[],
  ): Promise<{ rows: Row[]; rowCount?: number | null }>;
}

const DEFAULT_PREFIX = "P";
const DEFAULT_START_NUMBER = 7000n;
const OWNER_SETTING_KEY = "__owner.patient_numbering";
const AUTHORITY_STATE_FILENAME = "patient-numbering-state.json";
const AUTHORITY_LOCK_DIRNAME = "patient-numbering-state.lock";
const PATIENT_ALLOCATOR_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtext('patient_numbering_allocator'))";

interface StoredLineageAuthority {
  lineage: string;
  generation: string;
  activePrefix: string;
  /** Minimum starting number configured per prefix (stringified bigint). */
  startNumbers: Record<string, string>;
  /** Monotonic high-water mark per prefix (stringified bigint) — NEVER decreases, even across DB restores! */
  reservedThrough: Record<string, string>;
  updatedAt: string;
  updatedBy: string | null;
}

interface StoredAuthorityDocument {
  version: 1;
  lineages: Record<string, StoredLineageAuthority>;
}

export interface PatientNumberingInspection {
  lineage: string;
  generation: string;
  activePrefix: string;
  configuredStart: string;
  allocatedThrough: string;
  historicalThrough: string;
  pendingNext: string;
  nextPreview: string;
  legacyPreservedCount: number;
  revision: string;
}

export class SovereignOwnerRequiredError extends Error {
  readonly code = "sovereign_owner_required";
  constructor(message = "ضبط ترقيم ملفات المرضى والأرشفة محصور بالمالك المستقل فقط.") {
    super(message);
    this.name = "SovereignOwnerRequiredError";
  }
}

function resolveAuthorityDir(): string {
  const custom = process.env.PATIENT_NUMBERING_AUTHORITY_DIR?.trim();
  if (custom) return path.resolve(custom);
  return path.resolve(process.cwd(), ".data", "numbering-authority");
}

function validIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(value);
}

function deriveLineageId(rawName: string): string {
  const explicit = process.env.PATIENT_NUMBERING_LINEAGE?.trim();
  if (explicit && validIdentifier(explicit)) return explicit;
  const digest = createHash("sha256").update(rawName || "default").digest("hex").slice(0, 24);
  return `lineage_${digest}`;
}

function freshGenerationId(): string {
  return `gen_${randomBytes(12).toString("hex")}`;
}

let inProcessQueue: Promise<unknown> = Promise.resolve();

async function withAuthorityLock<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    const dir = resolveAuthorityDir();
    await mkdir(dir, { recursive: true });
    const lockPath = path.join(dir, AUTHORITY_LOCK_DIRNAME);
    const deadline = Date.now() + 15_000;
    let acquired = false;
    while (!acquired) {
      try {
        await mkdir(lockPath);
        acquired = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") throw err;
        try {
          const info = await stat(lockPath);
          if (Date.now() - info.mtimeMs > 30_000) {
            await rm(lockPath, { recursive: true, force: true });
            continue;
          }
        } catch {
          // lock just released
        }
        if (Date.now() >= deadline) {
          throw new Error("Timed out waiting for external numbering authority lock");
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
    try {
      return await work(dir);
    } finally {
      await rm(lockPath, { recursive: true, force: true }).catch(() => {});
    }
  };
  const chained = inProcessQueue.then(run, run);
  inProcessQueue = chained.then(() => undefined, () => undefined);
  return chained;
}

async function readAuthorityDoc(dir: string): Promise<StoredAuthorityDocument> {
  const filePath = path.join(dir, AUTHORITY_STATE_FILENAME);
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as StoredAuthorityDocument;
    if (parsed && parsed.version === 1 && parsed.lineages && typeof parsed.lineages === "object") {
      return parsed;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
  return { version: 1, lineages: {} };
}

async function writeAuthorityDocDurable(dir: string, doc: StoredAuthorityDocument): Promise<void> {
  const targetPath = path.join(dir, AUTHORITY_STATE_FILENAME);
  const tempPath = path.join(dir, `${AUTHORITY_STATE_FILENAME}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const payload = `${JSON.stringify(doc, null, 2)}\n`;
  const handle = await open(tempPath, "w", 0o600);
  try {
    await handle.writeFile(payload, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tempPath, targetPath);
}

function parseNonNegativeBigInt(raw: string | undefined, fallback = 0n): bigint {
  if (!raw || !/^(0|[1-9][0-9]{0,17})$/.test(raw)) return fallback;
  const val = BigInt(raw);
  return val >= 0n && val <= PATIENT_NUMBER_MAX ? val : fallback;
}

function ensureLineageRecord(doc: StoredAuthorityDocument, lineage: string): StoredLineageAuthority {
  const existing = doc.lineages[lineage];
  if (existing) return existing;
  const created: StoredLineageAuthority = {
    lineage,
    generation: freshGenerationId(),
    activePrefix: DEFAULT_PREFIX,
    startNumbers: { [DEFAULT_PREFIX]: DEFAULT_START_NUMBER.toString() },
    reservedThrough: {},
    updatedAt: new Date().toISOString(),
    updatedBy: null,
  };
  doc.lineages[lineage] = created;
  return created;
}

export async function resolveClientLineage(client: MinimalDbClient): Promise<string> {
  const explicit = process.env.PATIENT_NUMBERING_LINEAGE?.trim();
  if (explicit && validIdentifier(explicit)) return explicit;
  const { rows } = await client.query<{ db: string }>("SELECT current_database()::text AS db");
  return deriveLineageId(rows[0]?.db ?? "local");
}

async function readDbPrefixHistory(
  client: MinimalDbClient,
  prefix: string,
): Promise<{
  historicalThrough: bigint;
  nonCanonicalMaxDigits: bigint;
  legacyPreservedCount: number;
  seqLastValue: bigint;
  seqIsCalled: boolean;
  storedOwnerPolicy: { prefix: string; startNumber: bigint } | null;
}> {
  const { rows: patientRows } = await client.query<{ patient_number: string }>(
    "SELECT patient_number FROM patients",
  );
  let historicalThrough = 0n;
  let nonCanonicalMaxDigits = 0n;
  let legacyPreservedCount = 0;

  for (const row of patientRows) {
    const canonical = parseCanonicalPatientNumber(row.patient_number);
    if (canonical) {
      if (canonical.prefix === prefix && canonical.number > historicalThrough) {
        historicalThrough = canonical.number;
      }
      if (canonical.prefix !== prefix || canonical.number < DEFAULT_START_NUMBER) {
        legacyPreservedCount += 1;
      }
    } else {
      legacyPreservedCount += 1;
      const digits = /^.*?([0-9]{1,18})$/.exec(row.patient_number);
      if (digits) {
        const val = BigInt(digits[1]);
        if (val <= PATIENT_NUMBER_MAX && val > nonCanonicalMaxDigits) {
          nonCanonicalMaxDigits = val;
        }
      }
    }
  }

  const { rows: seqRows } = await client.query<{ last_value: string; is_called: boolean }>(
    "SELECT last_value::text AS last_value, is_called FROM patient_number_seq",
  );
  const seqLastValue = parseNonNegativeBigInt(seqRows[0]?.last_value, DEFAULT_START_NUMBER);
  const seqIsCalled = Boolean(seqRows[0]?.is_called);

  let storedOwnerPolicy: { prefix: string; startNumber: bigint } | null = null;
  try {
    const { rows: settingRows } = await client.query<{ value: string }>(
      "SELECT value FROM settings WHERE key = $1",
      [OWNER_SETTING_KEY],
    );
    if (settingRows[0]?.value) {
      const parsed = JSON.parse(settingRows[0].value) as { prefix?: unknown; startNumber?: unknown };
      const req = parseNumberingRequest(parsed.prefix, parsed.startNumber);
      if (req) {
        storedOwnerPolicy = { prefix: req.prefix, startNumber: BigInt(req.next) };
      }
    }
  } catch {
    // settings table may not have row yet
  }

  return {
    historicalThrough,
    nonCanonicalMaxDigits,
    legacyPreservedCount,
    seqLastValue,
    seqIsCalled,
    storedOwnerPolicy,
  };
}

function computeRevision(input: {
  lineage: string;
  prefix: string;
  configuredStart: bigint;
  allocatedThrough: bigint;
  historicalThrough: bigint;
  pendingNext: bigint;
}): string {
  return createHash("sha256")
    .update(
      `${input.lineage}|${input.prefix}|${input.configuredStart}|${input.allocatedThrough}|${input.historicalThrough}|${input.pendingNext}`,
    )
    .digest("hex")
    .slice(0, 24);
}

/** Verify an active admin against independent identity evidence, never the historical inferred flag. */
export async function verifySovereignOwnerOnClient(
  client: MinimalDbClient,
  session: Pick<SessionPayload, "role" | "username" | "userId"> | null | undefined,
): Promise<boolean> {
  if (!session || session.role !== "admin") return false;
  if (!Number.isSafeInteger(session.userId) || Number(session.userId) <= 0) return false;
  const binding = await readExplicitOwner(client);
  if (!binding || binding.ownerUserId !== session.userId) return false;
  const { rows } = await client.query<{ id: number }>(
    `SELECT id FROM users WHERE id = $1 AND LOWER(username) = LOWER($2)
       AND role = 'admin' AND is_active = TRUE LIMIT 1`,
    [session.userId, session.username],
  );
  return rows[0]?.id === binding.ownerUserId;
}

/**
 * Creates an `IndependentReservationBackend` (PR #602 contract) backed by the
 * external durable authority file outside the database backup archive.
 */
export function createExternalFileNumberingReservationBackend(): IndependentReservationBackend {
  return {
    async transaction<T>(
      binding: RestoreNumberingBinding,
      work: (tx: IndependentReservationTransaction) => Promise<T>,
    ): Promise<T> {
      if (!validIdentifier(binding.lineage) || !validIdentifier(binding.generation)) {
        throw new Error("Invalid authority binding");
      }
      return withAuthorityLock(async (dir) => {
        const doc = await readAuthorityDoc(dir);
        const rec = doc.lineages[binding.lineage];
        if (!rec || rec.generation !== binding.generation) {
          throw new Error("Generation not admitted");
        }
        let currentRead: IndependentNumberingWatermark | null = null;
        let mutated = false;
        const out = await work({
          async readFresh(prefix: string) {
            if (!PATIENT_PREFIX_PATTERN.test(prefix)) throw new Error("Invalid prefix");
            const reserved = parseNonNegativeBigInt(rec.reservedThrough[prefix], 0n);
            currentRead = Object.freeze({
              lineage: rec.lineage,
              generation: rec.generation,
              prefix,
              reservedThrough: reserved,
            });
            return currentRead;
          },
          async advance(previous: IndependentNumberingWatermark, next: bigint) {
            if (
              !currentRead
              || previous !== currentRead
              || next <= currentRead.reservedThrough
              || next > PATIENT_NUMBER_MAX
            ) {
              return false;
            }
            rec.reservedThrough[currentRead.prefix] = next.toString();
            rec.updatedAt = new Date().toISOString();
            mutated = true;
            return true;
          },
        });
        if (mutated) {
          await writeAuthorityDocDurable(dir, doc);
        }
        return out;
      });
    },
  };
}

/**
 * Inspects current patient numbering state for a specific prefix (or active prefix)
 * without mutating any patient record or burning a number.
 */
export async function inspectPatientNumbering(
  client: MinimalDbClient,
  requestedPrefix?: string,
): Promise<PatientNumberingInspection> {
  const lineage = await resolveClientLineage(client);
  return withAuthorityLock(async (dir) => {
    const doc = await readAuthorityDoc(dir);
    const rec = ensureLineageRecord(doc, lineage);
    const bootstrapHistory = await readDbPrefixHistory(client, rec.activePrefix);
    // If external doc hasn't configured a custom prefix yet but DB settings has one, adopt forward-only.
    if (
      rec.activePrefix === DEFAULT_PREFIX
      && Object.keys(rec.reservedThrough).length === 0
      && bootstrapHistory.storedOwnerPolicy
    ) {
      rec.activePrefix = bootstrapHistory.storedOwnerPolicy.prefix;
      rec.startNumbers[bootstrapHistory.storedOwnerPolicy.prefix] =
        bootstrapHistory.storedOwnerPolicy.startNumber.toString();
    }

    const prefix = requestedPrefix && PATIENT_PREFIX_PATTERN.test(requestedPrefix.trim().toUpperCase())
      ? requestedPrefix.trim().toUpperCase()
      : rec.activePrefix;
    const history = prefix === rec.activePrefix
      ? bootstrapHistory
      : await readDbPrefixHistory(client, prefix);

    const configuredStart = parseNonNegativeBigInt(
      rec.startNumbers[prefix],
      prefix === DEFAULT_PREFIX ? DEFAULT_START_NUMBER : 1n,
    );
    const externalReserved = parseNonNegativeBigInt(rec.reservedThrough[prefix], 0n);
    const seqConsumed = prefix === DEFAULT_PREFIX
      ? (history.seqIsCalled ? history.seqLastValue : (history.seqLastValue > 1n ? history.seqLastValue - 1n : 0n))
      : 0n;
    const nonCanonicalFloor = prefix === DEFAULT_PREFIX ? history.nonCanonicalMaxDigits : 0n;

    let allocatedThrough = externalReserved;
    if (history.historicalThrough > allocatedThrough) allocatedThrough = history.historicalThrough;
    if (seqConsumed > allocatedThrough) allocatedThrough = seqConsumed;
    if (nonCanonicalFloor > allocatedThrough) allocatedThrough = nonCanonicalFloor;

    let pendingNext = allocatedThrough + 1n;
    if (configuredStart > pendingNext) pendingNext = configuredStart;
    if (prefix === DEFAULT_PREFIX && !history.seqIsCalled && history.seqLastValue > pendingNext) {
      pendingNext = history.seqLastValue;
    }

    const revision = computeRevision({
      lineage,
      prefix,
      configuredStart,
      allocatedThrough,
      historicalThrough: history.historicalThrough,
      pendingNext,
    });

    return {
      lineage,
      generation: rec.generation,
      activePrefix: rec.activePrefix,
      configuredStart: configuredStart.toString(),
      allocatedThrough: allocatedThrough.toString(),
      historicalThrough: history.historicalThrough.toString(),
      pendingNext: pendingNext.toString(),
      nextPreview: formatCanonicalPatientNumber(prefix, pendingNext.toString()),
      legacyPreservedCount: history.legacyPreservedCount,
      revision,
    };
  });
}

/**
 * Sovereign-Owner-only configuration of active patient file prefix & starting number.
 * Preserves all existing/legacy `patients.patient_number` rows untouched and enforces
 * monotonic non-reuse via `planPatientNumbering`.
 */
export async function configurePatientNumberingByOwner(
  client: MinimalDbClient,
  session: Pick<SessionPayload, "role" | "username" | "userId"> | null | undefined,
  input: {
    prefix: unknown;
    next: unknown;
    expectedRevision?: string;
    reason?: string | null;
  },
): Promise<
  | { ok: true; state: PatientNumberingInspection }
  | { ok: false; status: 400 | 403 | 409; code: string; message: string }
> {
  const isOwner = await verifySovereignOwnerOnClient(client, session);
  if (!isOwner) {
    return {
      ok: false,
      status: 403,
      code: "sovereign_owner_required",
      message: "ضبط ترقيم ملفات المرضى والأرشفة محصور بالمالك المستقل فقط ولا يُسمح للمدير بتعديله.",
    };
  }

  const parsed = parseNumberingRequest(input.prefix, input.next);
  if (!parsed) {
    return {
      ok: false,
      status: 400,
      code: "invalid-input",
      message: "أدخل بادئة لاتينية كبيرة (1–6 أحرف) ورقم بداية صحيح موجب لا يتجاوز الطول المسموح (20 حرفًا).",
    };
  }

  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason.length < 3) {
    return {
      ok: false,
      status: 400,
      code: "reason-required",
      message: "اذكر سبب ضبط الترقيم للتوثيق في سجل التدقيق.",
    };
  }

  await client.query(PATIENT_ALLOCATOR_LOCK_SQL);
  const lineage = await resolveClientLineage(client);

  const configured = await withAuthorityLock(async (dir) => {
    const doc = await readAuthorityDoc(dir);
    const rec = ensureLineageRecord(doc, lineage);
    const history = await readDbPrefixHistory(client, parsed.prefix);

    const externalReserved = parseNonNegativeBigInt(rec.reservedThrough[parsed.prefix], 0n);
    const seqConsumed = parsed.prefix === DEFAULT_PREFIX
      ? (history.seqIsCalled ? history.seqLastValue : 0n)
      : 0n;
    const nonCanonicalFloor = parsed.prefix === DEFAULT_PREFIX ? history.nonCanonicalMaxDigits : 0n;

    let allocatedThrough = externalReserved;
    if (history.historicalThrough > allocatedThrough) allocatedThrough = history.historicalThrough;
    if (seqConsumed > allocatedThrough) allocatedThrough = seqConsumed;
    if (nonCanonicalFloor > allocatedThrough) allocatedThrough = nonCanonicalFloor;

    const currentConfiguredStart = parseNonNegativeBigInt(
      rec.startNumbers[parsed.prefix],
      parsed.prefix === DEFAULT_PREFIX ? DEFAULT_START_NUMBER : 1n,
    );
    let currentPending: bigint | null = null;
    if (parsed.prefix === rec.activePrefix) {
      const candidate = allocatedThrough + 1n > currentConfiguredStart
        ? allocatedThrough + 1n
        : currentConfiguredStart;
      // Only enforce pendingNext > allocatedThrough if explicitly raised previously above allocatedThrough + 1
      if (currentConfiguredStart > allocatedThrough + 1n) {
        currentPending = candidate;
      }
    }

    const revision = computeRevision({
      lineage,
      prefix: parsed.prefix,
      configuredStart: currentConfiguredStart,
      allocatedThrough,
      historicalThrough: history.historicalThrough,
      pendingNext: allocatedThrough + 1n > currentConfiguredStart ? allocatedThrough + 1n : currentConfiguredStart,
    });

    const effectiveExpectedRevision = input.expectedRevision ?? revision;
    const snapshot: PrefixSnapshot = {
      prefix: parsed.prefix,
      allocatedThrough,
      pendingNext: currentPending,
      historicalThrough: history.historicalThrough,
      historyComplete: true,
      revision,
    };

    const plan = planPatientNumbering(parsed, snapshot, effectiveExpectedRevision);
    if (!plan.ok) {
      return plan;
    }

    const requestedNext = BigInt(plan.next);
    rec.activePrefix = plan.prefix;
    rec.startNumbers[plan.prefix] = requestedNext.toString();
    const targetFloorBeforeNext = requestedNext - 1n;
    if (targetFloorBeforeNext > externalReserved) {
      rec.reservedThrough[plan.prefix] = targetFloorBeforeNext.toString();
    } else if (allocatedThrough > externalReserved) {
      rec.reservedThrough[plan.prefix] = allocatedThrough.toString();
    }
    rec.generation = freshGenerationId();
    rec.updatedAt = new Date().toISOString();
    rec.updatedBy = session?.username ?? null;
    await writeAuthorityDocDurable(dir, doc);

    // Mirror active owner policy in settings for visibility & audit trail (never touches patients rows).
    await client.query(
      `INSERT INTO settings (key, value, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [OWNER_SETTING_KEY, JSON.stringify({ prefix: plan.prefix, startNumber: plan.next })],
    );

    if (plan.prefix === DEFAULT_PREFIX) {
      await client.query(
        `SELECT setval('patient_number_seq', GREATEST(
           CASE WHEN is_called THEN last_value + 1 ELSE last_value END,
           $1::bigint
         ), false) FROM patient_number_seq`,
        [requestedNext.toString()],
      );
    }

    await client.query(
      `INSERT INTO audit_log (action, entity, entity_id, summary, details, actor, actor_role)
       VALUES ('patient.numbering.configure', 'settings', NULL, $1, $2::jsonb, $3, $4)`,
      [
        `ضبط ترقيم ملفات المرضى إلى ${plan.preview}`,
        JSON.stringify({
          prefix: plan.prefix,
          startNumber: plan.next,
          preview: plan.preview,
          reason,
          legacyPreservedCount: history.legacyPreservedCount,
        }),
        session?.username ?? "owner",
        session?.role ?? "admin",
      ],
    );

    return plan;
  });

  if (!configured.ok) {
    const status = configured.reason === "invalid-input" ? 400 : 409;
    const messageByReason: Record<string, string> = {
      "invalid-input": "صيغة البادئة أو رقم البداية غير صالحة.",
      "stale-preview": "تغيّرت حالة الترقيم قبل الحفظ؛ أعد المعاينة ثم احفظ.",
      "would-reuse-or-rewind": "لا يجوز خفض العداد أو إعادة استخدام رقم ملف صُرف أو حُفظ سابقًا.",
    };
    return {
      ok: false,
      status,
      code: configured.reason,
      message: messageByReason[configured.reason] ?? "تعذّر اعتماد خطة الترقيم.",
    };
  }

  return {
    ok: true,
    state: await inspectPatientNumbering(client, configured.prefix),
  };
}

/**
 * Allocates the next canonical patient number across ALL runtime issuance paths
 * (`createPatient`, `createPatientWithDuplicateReview`, `ensureVisitPatient`,
 * `commitPatientImport`, `confirmBookingRequest`).
 *
 * Guarantees:
 * 1. Never modifies existing/legacy `patients.patient_number` rows.
 * 2. Serializes concurrent issuances cleanly without duplicate-key failures.
 * 3. Protects the highest issued number in the external durable authority store
 *    outside any restored database backup, so restoring an older DB snapshot
 *    never re-issues numbers allocated prior to the restore.
 */
export async function allocateNextPatientNumber(client: MinimalDbClient): Promise<string> {
  const lineage = await resolveClientLineage(client);

  return withAuthorityLock(async (dir) => {
    const doc = await readAuthorityDoc(dir);
    const rec = ensureLineageRecord(doc, lineage);
    const prefix = rec.activePrefix;
    const configuredStart = parseNonNegativeBigInt(
      rec.startNumbers[prefix],
      prefix === DEFAULT_PREFIX ? DEFAULT_START_NUMBER : 1n,
    );
    const externalReserved = parseNonNegativeBigInt(rec.reservedThrough[prefix], 0n);

    if (prefix === DEFAULT_PREFIX) {
      // Coordinate seamlessly with PostgreSQL `patient_number_seq` AND external restore floor.
      const { rows: seqStateRows } = await client.query<{ last_value: string; is_called: boolean }>(
        "SELECT last_value::text AS last_value, is_called FROM patient_number_seq",
      );
      const seqLast = parseNonNegativeBigInt(seqStateRows[0]?.last_value, DEFAULT_START_NUMBER);
      const seqCalled = Boolean(seqStateRows[0]?.is_called);
      const seqNextCandidate = seqCalled ? seqLast + 1n : seqLast;
      const requiredNextFloor = (externalReserved + 1n) > configuredStart
        ? (externalReserved + 1n)
        : configuredStart;

      if (seqNextCandidate < requiredNextFloor) {
        // Older backup restored or owner floor raised: lift `patient_number_seq` under allocator lock.
        await client.query(PATIENT_ALLOCATOR_LOCK_SQL);
        await client.query(
          `SELECT setval('patient_number_seq', GREATEST(
             CASE WHEN is_called THEN last_value + 1 ELSE last_value END,
             $1::bigint
           ), false) FROM patient_number_seq`,
          [requiredNextFloor.toString()],
        );
      }

      const { rows: nextRows } = await client.query<{ num: string }>(
        "SELECT nextval('patient_number_seq')::text AS num",
      );
      const allocated = BigInt(nextRows[0]!.num);
      if (allocated > externalReserved) {
        rec.reservedThrough[prefix] = allocated.toString();
        rec.updatedAt = new Date().toISOString();
        await writeAuthorityDocDurable(dir, doc);
      }
      return formatCanonicalPatientNumber(prefix, allocated.toString());
    }

    // Custom sovereign-Owner prefix (e.g. AQ-07000, BRW-07000):
    await client.query(PATIENT_ALLOCATOR_LOCK_SQL);
    const history = await readDbPrefixHistory(client, prefix);
    let highestUsed = externalReserved;
    if (history.historicalThrough > highestUsed) highestUsed = history.historicalThrough;
    let nextNumber = highestUsed + 1n;
    if (configuredStart > nextNumber) nextNumber = configuredStart;
    if (nextNumber > PATIENT_NUMBER_MAX) {
      throw new Error("Patient numbering capacity exhausted");
    }

    // Durably persist burned watermark outside the DB BEFORE returning to caller.
    rec.reservedThrough[prefix] = nextNumber.toString();
    rec.updatedAt = new Date().toISOString();
    await writeAuthorityDocDurable(dir, doc);

    // Also advance `patient_number_seq` monotonically when numeric value exceeds it so legacy probes never lag.
    await client.query(
      `SELECT setval('patient_number_seq', GREATEST(last_value, $1::bigint), true)
         FROM patient_number_seq
        WHERE last_value < $1::bigint OR (last_value = $1::bigint AND NOT is_called)`,
      [nextNumber.toString()],
    );

    return formatCanonicalPatientNumber(prefix, nextNumber.toString());
  });
}

/**
 * Reconciles a restored database against the independent external authority witness
 * (outside the restored backup archive) so post-restore metadata, settings mirror,
 * and `patient_number_seq` immediately reflect the protected external high-water mark.
 */
export async function reconcileRestoredPatientNumbering(
  client: MinimalDbClient,
  options: { reserveFenceNumber?: boolean } = {},
): Promise<{
  ok: boolean;
  lineage: string;
  activePrefix: string;
  protectedThrough: string;
  nextIssuable: string;
}> {
  if (!options.reserveFenceNumber) {
    const statePath = path.join(resolveAuthorityDir(), AUTHORITY_STATE_FILENAME);
    let hasExternalState = false;
    try {
      const info = await stat(statePath);
      hasExternalState = info.isFile();
    } catch {
      hasExternalState = false;
    }
    if (!hasExternalState) {
      return {
        ok: true,
        lineage: "uninitialized",
        activePrefix: DEFAULT_PREFIX,
        protectedThrough: "0",
        nextIssuable: formatCanonicalPatientNumber(DEFAULT_PREFIX, DEFAULT_START_NUMBER.toString()),
      };
    }
  }

  await client.query(PATIENT_ALLOCATOR_LOCK_SQL);
  const lineage = await resolveClientLineage(client);

  const summary = await withAuthorityLock(async (dir) => {
    const doc = await readAuthorityDoc(dir);
    const rec = ensureLineageRecord(doc, lineage);
    const prefix = rec.activePrefix;
    const history = await readDbPrefixHistory(client, prefix);
    const configuredStart = parseNonNegativeBigInt(
      rec.startNumbers[prefix],
      prefix === DEFAULT_PREFIX ? DEFAULT_START_NUMBER : 1n,
    );

    let externalReserved = parseNonNegativeBigInt(rec.reservedThrough[prefix], 0n);
    const archiveMax = history.historicalThrough > (prefix === DEFAULT_PREFIX && history.seqIsCalled ? history.seqLastValue : 0n)
      ? history.historicalThrough
      : (prefix === DEFAULT_PREFIX && history.seqIsCalled ? history.seqLastValue : 0n);

    if (archiveMax > externalReserved) {
      externalReserved = archiveMax;
      rec.reservedThrough[prefix] = externalReserved.toString();
      rec.updatedAt = new Date().toISOString();
      await writeAuthorityDocDurable(dir, doc);
    }

    const archiveSnapshot: PrefixSnapshot = {
      prefix,
      allocatedThrough: archiveMax,
      pendingNext: configuredStart > externalReserved + 1n ? configuredStart : null,
      historicalThrough: history.historicalThrough,
      historyComplete: true,
      revision: `restore_${Date.now()}`,
    };
    const witness: IndependentNumberingWatermark = {
      lineage: rec.lineage,
      generation: rec.generation,
      prefix,
      reservedThrough: externalReserved,
    };
    const floorPlan = planRestoredNumberingFloor(
      archiveSnapshot,
      { lineage: rec.lineage, generation: rec.generation },
      witness,
    );
    if (!floorPlan.ok) {
      throw new Error(`Post-restore numbering floor check failed: ${floorPlan.reason}`);
    }

    if (prefix !== DEFAULT_PREFIX || configuredStart !== DEFAULT_START_NUMBER || history.storedOwnerPolicy !== null) {
      // Re-mirror sovereign owner prefix/start into restored DB settings so restored older snapshot doesn't revert active prefix!
      await client.query(
        `INSERT INTO settings (key, value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [OWNER_SETTING_KEY, JSON.stringify({ prefix, startNumber: configuredStart.toString() })],
      );
    }

    const nextFloor = BigInt(floorPlan.next);
    await client.query(
      `SELECT setval('patient_number_seq', GREATEST(
         CASE WHEN is_called THEN last_value + 1 ELSE last_value END,
         $1::bigint
       ), false) FROM patient_number_seq`,
      [nextFloor.toString()],
    );

    return {
      archiveSnapshot,
      binding: { lineage: rec.lineage, generation: rec.generation },
      prefix,
      protectedThrough: externalReserved.toString(),
      nextIssuable: floorPlan.preview,
    };
  });

  if (options.reserveFenceNumber) {
    const backend = createExternalFileNumberingReservationBackend();
    const reserved = await reserveRestoredNumber(summary.archiveSnapshot, summary.binding, backend);
    if (!reserved.ok) {
      throw new Error(`Failed to reserve post-restore fence number: ${reserved.reason}`);
    }
    const nextAfterFence = BigInt(reserved.reserved) + 1n;
    return {
      ok: true,
      lineage,
      activePrefix: summary.prefix,
      protectedThrough: reserved.reserved,
      nextIssuable: formatCanonicalPatientNumber(summary.prefix, nextAfterFence.toString()),
    };
  }

  return {
    ok: true,
    lineage,
    activePrefix: summary.prefix,
    protectedThrough: summary.protectedThrough,
    nextIssuable: summary.nextIssuable,
  };
}

export interface StudioNumberingWitness {
  lineage: string;
  generation: string;
  /** SHA-256 of JSON.stringify on the final Studio lineage record, captured from the stopped source. */
  sha256: string;
}

interface StudioSeal {
  transferredTo: string;
  historicRecord: StoredLineageAuthority;
}

export interface StudioAuthorityInspection {
  readonly status: "present" | "missing_file" | "missing_lineage" | "invalid";
  readonly authorityDirConfigured: boolean;
  readonly entryStatus: "unsealed" | "sealed" | "absent" | "invalid";
  readonly transferredTo: string | null;
  readonly record: {
    readonly lineage: string;
    readonly generation: string;
    readonly activePrefix: string;
    readonly startNumbers: Record<string, string>;
    readonly reservedThrough: Record<string, string>;
    readonly updatedAt: string;
  } | null;
  readonly witness: StudioNumberingWitness | null;
  readonly mirrorMatches: boolean | null;
}

/** Read-only inspection of external Studio numbering state without creating directories or mutating files. */
export async function inspectStudioNumberingAuthority(
  lineage: string,
  mirror: string | null = null,
): Promise<StudioAuthorityInspection> {
  const authorityDirConfigured = Boolean(process.env.PATIENT_NUMBERING_AUTHORITY_DIR?.trim());
  if (!validIdentifier(lineage)) {
    return {
      status: "invalid",
      authorityDirConfigured,
      entryStatus: "invalid",
      transferredTo: null,
      record: null,
      witness: null,
      mirrorMatches: false,
    };
  }
  const filePath = path.join(resolveAuthorityDir(), AUTHORITY_STATE_FILENAME);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        status: "missing_file",
        authorityDirConfigured,
        entryStatus: "absent",
        transferredTo: null,
        record: null,
        witness: null,
        mirrorMatches: null,
      };
    }
    return {
      status: "invalid",
      authorityDirConfigured,
      entryStatus: "invalid",
      transferredTo: null,
      record: null,
      witness: null,
      mirrorMatches: false,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      status: "invalid",
      authorityDirConfigured,
      entryStatus: "invalid",
      transferredTo: null,
      record: null,
      witness: null,
      mirrorMatches: false,
    };
  }
  if (
    !parsed
    || typeof parsed !== "object"
    || (parsed as { version?: unknown }).version !== 1
    || !(parsed as { lineages?: unknown }).lineages
    || typeof (parsed as { lineages: unknown }).lineages !== "object"
    || Array.isArray((parsed as { lineages: unknown }).lineages)
  ) {
    return {
      status: "invalid",
      authorityDirConfigured,
      entryStatus: "invalid",
      transferredTo: null,
      record: null,
      witness: null,
      mirrorMatches: false,
    };
  }

  const entries = (parsed as { lineages: Record<string, StoredLineageAuthority | StudioSeal> }).lineages;
  const entry = entries[lineage];
  if (!entry || typeof entry !== "object") {
    return {
      status: "missing_lineage",
      authorityDirConfigured,
      entryStatus: "absent",
      transferredTo: null,
      record: null,
      witness: null,
      mirrorMatches: null,
    };
  }

  const isSealed = "transferredTo" in entry;
  const transferredTo = isSealed && typeof entry.transferredTo === "string" ? entry.transferredTo : null;
  const record = "historicRecord" in entry ? entry.historicRecord : entry;
  const map = (value: unknown): value is Record<string, string> =>
    Boolean(value) && typeof value === "object" && !Array.isArray(value);

  if (
    !record
    || typeof record !== "object"
    || record.lineage !== lineage
    || !validIdentifier(record.generation)
    || !map(record.startNumbers)
    || !map(record.reservedThrough)
    || !PATIENT_PREFIX_PATTERN.test(record.activePrefix)
    || !Object.hasOwn(record.startNumbers, record.activePrefix)
  ) {
    return {
      status: "invalid",
      authorityDirConfigured,
      entryStatus: "invalid",
      transferredTo,
      record: null,
      witness: null,
      mirrorMatches: false,
    };
  }

  for (const [prefix, start] of Object.entries(record.startNumbers)) {
    if (!PATIENT_PREFIX_PATTERN.test(prefix) || typeof start !== "string" || !/^[1-9][0-9]{0,17}$/.test(start)) {
      return {
        status: "invalid",
        authorityDirConfigured,
        entryStatus: "invalid",
        transferredTo,
        record: null,
        witness: null,
        mirrorMatches: false,
      };
    }
  }
  for (const [prefix, issued] of Object.entries(record.reservedThrough)) {
    if (
      !Object.hasOwn(record.startNumbers, prefix)
      || typeof issued !== "string"
      || !/^(0|[1-9][0-9]{0,17})$/.test(issued)
    ) {
      return {
        status: "invalid",
        authorityDirConfigured,
        entryStatus: "invalid",
        transferredTo,
        record: null,
        witness: null,
        mirrorMatches: false,
      };
    }
  }

  let mirrorMatches: boolean | null = null;
  if (mirror !== null) {
    try {
      const policy = JSON.parse(mirror) as { prefix?: unknown; startNumber?: unknown };
      mirrorMatches =
        policy?.prefix === record.activePrefix
        && String(policy?.startNumber ?? "") === record.startNumbers[record.activePrefix];
    } catch {
      mirrorMatches = false;
    }
  }

  const sha256 = createHash("sha256").update(JSON.stringify(record)).digest("hex");
  return {
    status: "present",
    authorityDirConfigured,
    entryStatus: isSealed ? "sealed" : "unsealed",
    transferredTo,
    record: {
      lineage: record.lineage,
      generation: record.generation,
      activePrefix: record.activePrefix,
      startNumbers: { ...record.startNumbers },
      reservedThrough: { ...record.reservedThrough },
      updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
    },
    witness: {
      lineage: record.lineage,
      generation: record.generation,
      sha256,
    },
    mirrorMatches,
  };
}

/** Explicit operator handoff only. A sealed lineage has no writable Studio record:
 * even the immutable old allocator refuses it. Retain all original data for an
 * interrupted database transaction to resume against the exact same writer. */
export async function sealStudioNumberingSource(
  expected: StudioNumberingWitness,
  writerId: string,
  mirror: string | null,
): Promise<StoredLineageAuthority> {
  if (!validIdentifier(expected.lineage) || !validIdentifier(expected.generation) ||
      !/^[0-9a-f]{64}$/.test(expected.sha256) || !/^[0-9a-f-]{36}$/.test(writerId)) {
    throw new Error("STUDIO_NUMBERING_WITNESS_INVALID");
  }
  return withAuthorityLock(async directory => {
    const document = await readAuthorityDoc(directory);
    const entries = document.lineages as Record<string, StoredLineageAuthority | StudioSeal>;
    const entry = entries[expected.lineage];
    if (!entry) throw new Error("STUDIO_NUMBERING_SOURCE_MISSING");
    const previous = "transferredTo" in entry ? entry : null;
    if (previous && previous.transferredTo !== writerId) throw new Error("STUDIO_NUMBERING_ALREADY_TRANSFERRED");
    const record = "historicRecord" in entry ? entry.historicRecord : entry;
    if (record.lineage !== expected.lineage || record.generation !== expected.generation ||
        createHash("sha256").update(JSON.stringify(record)).digest("hex") !== expected.sha256) {
      throw new Error("STUDIO_NUMBERING_SOURCE_MISMATCH");
    }
    const map = (value: unknown): value is Record<string, string> =>
      !!value && typeof value === "object" && !Array.isArray(value);
    if (!map(record.startNumbers) || !map(record.reservedThrough) ||
        !PATIENT_PREFIX_PATTERN.test(record.activePrefix) ||
        !Object.hasOwn(record.startNumbers, record.activePrefix)) throw new Error("STUDIO_NUMBERING_POLICY_INVALID");
    for (const [prefix,start] of Object.entries(record.startNumbers)) {
      if (!PATIENT_PREFIX_PATTERN.test(prefix) || typeof start !== "string" || !/^[1-9][0-9]{0,17}$/.test(start)) {
        throw new Error("STUDIO_NUMBERING_SERIES_INVALID");
      }
    }
    for (const [prefix,issued] of Object.entries(record.reservedThrough)) {
      if (!Object.hasOwn(record.startNumbers, prefix) || typeof issued !== "string" ||
          !/^(0|[1-9][0-9]{0,17})$/.test(issued)) throw new Error("STUDIO_NUMBERING_WATERMARK_INVALID");
    }
    if (mirror !== null) {
      const policy = JSON.parse(mirror);
      if (policy?.prefix !== record.activePrefix || String(policy.startNumber) !== record.startNumbers[record.activePrefix]) {
        throw new Error("STUDIO_NUMBERING_POLICY_MISMATCH");
      }
    }
    if (!previous) {
      entries[expected.lineage] = {transferredTo:writerId,historicRecord:record};
      await writeAuthorityDocDurable(directory, document);
    }
    // Also sync on resume if an earlier process exited between rename and fsync.
    if (process.platform !== "win32") {
      const parent = await open(directory, "r");
      try { await parent.sync(); } finally { await parent.close(); }
    }
    return record;
  });
}
