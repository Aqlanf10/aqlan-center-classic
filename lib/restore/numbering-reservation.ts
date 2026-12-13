import type { PrefixSnapshot } from "../patient-numbering-policy";
import {
  planRestoredNumberingFloor,
  type IndependentNumberingWatermark,
  type RestoreNumberingBinding,
} from "./numbering-floor-policy";

export interface IndependentReservationTransaction {
  readFresh(prefix: string): Promise<IndependentNumberingWatermark | null>;
  /** Atomic CAS on the complete binding, prefix and previous watermark. */
  advance(previous: IndependentNumberingWatermark, reservedThrough: bigint): Promise<boolean>;
}

export interface IndependentReservationBackend {
  /** Resolves only after durable commit; rejects on uncertain commit. */
  transaction<T>(
    binding: RestoreNumberingBinding,
    work: (tx: IndependentReservationTransaction) => Promise<T>,
  ): Promise<T>;
}

export type RestoreReservationResult =
  | { ok: false; reason: string }
  | { ok: true; reserved: string; prefix: string };

/**
 * Reserves/burns the next post-restore patient number against an independent
 * authority backend outside the restored database archive.
 */
export async function reserveRestoredNumber(
  archive: PrefixSnapshot,
  binding: RestoreNumberingBinding,
  backend: IndependentReservationBackend | null,
): Promise<RestoreReservationResult> {
  if (!backend) return { ok: false, reason: "independent-reservation-unavailable" };
  try {
    const snapshot: PrefixSnapshot = Object.freeze({ ...archive });
    const expected: RestoreNumberingBinding = Object.freeze({ ...binding });
    return await backend.transaction<RestoreReservationResult>(expected, async (tx) => {
      const witness = await tx.readFresh(snapshot.prefix);
      const plan = planRestoredNumberingFloor(snapshot, expected, witness);
      if (!plan.ok) return plan;
      if (!witness || !(await tx.advance(witness, BigInt(plan.next)))) {
        return { ok: false, reason: "watermark-reservation-conflict" };
      }
      return { ok: true, reserved: plan.next, prefix: plan.prefix };
    });
  } catch {
    return { ok: false, reason: "watermark-reservation-unconfirmed" };
  }
}
