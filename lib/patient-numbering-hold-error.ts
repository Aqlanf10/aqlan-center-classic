import { NextResponse } from "next/server";
import { independentNumberingHttpResponse } from "./staging-numbering-bridge";

export const PATIENT_NUMBER_ISSUANCE_HELD_CODE = "patient_number_issuance_held" as const;
export const PATIENT_NUMBER_ISSUANCE_HELD_MESSAGE =
  "إصدار أرقام الملفات موقوف مؤقتًا لحين اعتماد الترقيم. لم يُحفظ المريض.";

export function isPatientNumberIssuanceHeldError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const candidate = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (
      candidate.code === "55000"
      && typeof candidate.message === "string"
      && candidate.message.includes("patient_number_issuance_held")
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

export function patientNumberIssuanceHeldResponse(
  error: unknown,
  headers?: HeadersInit,
): NextResponse | null {
  if (isPatientNumberIssuanceHeldError(error)) {
    return NextResponse.json(
      {
        code: PATIENT_NUMBER_ISSUANCE_HELD_CODE,
        message: PATIENT_NUMBER_ISSUANCE_HELD_MESSAGE,
      },
      {
        status: 409,
        headers: headers ?? { "Cache-Control": "private, no-store" },
      },
    );
  }
  return independentNumberingHttpResponse(error, headers);
}
