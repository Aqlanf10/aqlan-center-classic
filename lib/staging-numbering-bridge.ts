import { NextResponse } from "next/server";

export type IndependentNumberingErrorCode =
  | "authority_unavailable"
  | "authority_fenced"
  | "invalid_prefix";

export class IndependentNumberingError extends Error {
  constructor(
    readonly code: IndependentNumberingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "IndependentNumberingError";
  }
}

export interface BridgeQueryClient {
  query: (
    text: string,
    values?: unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>;
}

export const AUTHORITY_UNAVAILABLE_MESSAGE =
  "تعذّر التحقق من السجل الدائم المستقل لأرقام المرضى أو انتهت صلاحية الجيل الحالي؛ تم إيقاف الإصدار حفاظًا على التسلسل.";

export const AUTHORITY_PREFIX_LIMIT_MESSAGE =
  "السجل الدائم المستقل يقبل بادئة لاتينية من حرف إلى 6 أحرف فقط.";

export function isIndependentNumberingRequired(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const flag = (env.PATIENT_NUMBERING_AUTHORITY_REQUIRED ?? "").trim().toLowerCase();
  return flag === "true" || flag === "1";
}

function walkErrorChain(error: unknown): Array<{ code?: string; message?: string }> {
  const out: Array<{ code?: string; message?: string }> = [];
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth += 1) {
    const rec = current as { code?: unknown; message?: unknown; cause?: unknown };
    out.push({
      code: typeof rec.code === "string" ? rec.code : undefined,
      message: typeof rec.message === "string" ? rec.message : undefined,
    });
    current = rec.cause;
  }
  return out;
}

export function isIndependentNumberingError(error: unknown): error is IndependentNumberingError {
  return error instanceof IndependentNumberingError;
}

export function classifyBridgeDriverError(error: unknown): IndependentNumberingError | null {
  if (error instanceof IndependentNumberingError) return error;
  for (const entry of walkErrorChain(error)) {
    const code = entry.code ?? "";
    const msg = entry.message ?? "";
    if (code === "22023" && msg.includes("Invalid numbering prefix for independent authority")) {
      return new IndependentNumberingError("invalid_prefix", AUTHORITY_PREFIX_LIMIT_MESSAGE);
    }
    if (
      code.startsWith("08") ||
      (code === "55000" &&
        (msg.includes("Generation is fenced") ||
          msg.includes("Invalid authority binding") ||
          msg.includes("Invalid independent") ||
          msg.includes("Unconfirmed independent") ||
          msg.includes("Independent numbering choice differs") ||
          msg.includes("Independent history does not cover") ||
          msg.includes("Unexpected local numbering choice"))) ||
      (code === "P0002" && msg.includes("Series is not enrolled")) ||
      msg.includes("could not establish connection") ||
      msg.includes("dblink")
    ) {
      return new IndependentNumberingError(
        msg.includes("fenced") ? "authority_fenced" : "authority_unavailable",
        AUTHORITY_UNAVAILABLE_MESSAGE,
      );
    }
  }
  return null;
}

export function independentNumberingHttpResponse(
  error: unknown,
  headers?: HeadersInit,
): NextResponse | null {
  const classified = classifyBridgeDriverError(error);
  if (!classified) return null;
  const status = classified.code === "invalid_prefix" ? 400 : 503;
  return NextResponse.json(
    {
      code: classified.code,
      message: classified.message,
    },
    {
      status,
      headers: headers ?? { "Cache-Control": "private, no-store" },
    },
  );
}

export async function hasNumberingBridge(client: BridgeQueryClient): Promise<boolean> {
  const { rows } = await client.query(
    "SELECT pg_catalog.to_regnamespace('numbering_bridge') IS NOT NULL AS installed",
  );
  const row = rows[0] as { installed?: boolean } | undefined;
  return row?.installed === true;
}

export type IndependentBridgeState =
  | { readonly bridged: false }
  | { readonly bridged: true; readonly activePrefix: string; readonly activeFirst: string };

/**
 * Verifies the independent numbering authority BEFORE previewing, configuring, or allocating.
 * Fails closed (503) whenever `PATIENT_NUMBERING_AUTHORITY_REQUIRED=true` without a bridge OR
 * whenever an installed bridge cannot reach the authority or belongs to a fenced generation.
 * Never falls back to JSON files or local PostgreSQL sequences on authority failure.
 */
export async function assertIndependentNumberingReady(
  client: BridgeQueryClient,
  env: Record<string, string | undefined> = process.env,
): Promise<IndependentBridgeState> {
  const bridged = await hasNumberingBridge(client);
  if (!bridged) {
    if (isIndependentNumberingRequired(env)) {
      throw new IndependentNumberingError("authority_unavailable", AUTHORITY_UNAVAILABLE_MESSAGE);
    }
    return { bridged: false };
  }

  try {
    const { rows } = await client.query(
      `SELECT chosen.active_prefix,
              chosen.active_first::text AS active_first,
              (
                chosen.active_prefix COLLATE "C" = coalesce(p.prefix, 'P')
                AND (
                  (chosen.active_prefix = 'P' AND chosen.active_first = coalesce(p.minimum_next, 7000))
                  OR (
                    chosen.active_prefix <> 'P'
                    AND EXISTS (
                      SELECT 1 FROM public.patient_number_series s
                       WHERE s.prefix COLLATE "C" = chosen.active_prefix
                         AND s.starting_number = chosen.active_first
                    )
                  )
                )
              ) AS matches
         FROM numbering_bridge.active_choice() chosen
         LEFT JOIN public.patient_numbering_policy p ON p.singleton`,
    );
    const choice = rows[0] as
      | { active_prefix?: string; active_first?: string; matches?: boolean }
      | undefined;
    if (!choice || !choice.matches || !choice.active_prefix || !choice.active_first) {
      throw new IndependentNumberingError("authority_fenced", AUTHORITY_UNAVAILABLE_MESSAGE);
    }
    return {
      bridged: true,
      activePrefix: choice.active_prefix,
      activeFirst: choice.active_first,
    };
  } catch (error) {
    throw classifyBridgeDriverError(error) ?? error;
  }
}

export async function readBridgeNextAvailable(
  client: BridgeQueryClient,
  prefix: string,
): Promise<bigint> {
  if (!/^[A-Z]{1,6}$/.test(prefix)) {
    throw new IndependentNumberingError("invalid_prefix", AUTHORITY_PREFIX_LIMIT_MESSAGE);
  }
  try {
    const { rows } = await client.query(
      "SELECT numbering_bridge.next_available($1)::text AS next_available",
      [prefix],
    );
    const row = rows[0] as { next_available?: string } | undefined;
    if (!row || typeof row.next_available !== "string" || !/^[1-9][0-9]{0,18}$/.test(row.next_available)) {
      throw new IndependentNumberingError("authority_unavailable", AUTHORITY_UNAVAILABLE_MESSAGE);
    }
    return BigInt(row.next_available);
  } catch (error) {
    throw classifyBridgeDriverError(error) ?? error;
  }
}

export async function selectBridgePrefix(
  client: BridgeQueryClient,
  prefix: string,
  firstNumber: string,
): Promise<void> {
  if (!/^[A-Z]{1,6}$/.test(prefix)) {
    throw new IndependentNumberingError("invalid_prefix", AUTHORITY_PREFIX_LIMIT_MESSAGE);
  }
  try {
    const { rows } = await client.query(
      "SELECT numbering_bridge.select_prefix($1, $2::bigint) AS prefix",
      [prefix, firstNumber],
    );
    const row = rows[0] as { prefix?: string } | undefined;
    if (row?.prefix !== prefix) {
      throw new IndependentNumberingError("authority_unavailable", AUTHORITY_UNAVAILABLE_MESSAGE);
    }
  } catch (error) {
    throw classifyBridgeDriverError(error) ?? error;
  }
}
