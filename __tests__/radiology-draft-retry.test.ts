import { expect, it } from "vitest";
import { acknowledgeRadiologyRequest, pendingRadiologyRequestKey } from "../lib/radiology-draft-retry";

it("reuses an unacknowledged request across reload, scoped to account and patient", () => {
  const saved = new Map<string, string>();
  const storage = () => ({
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => { saved.set(k, v); },
    removeItem: (k: string) => { saved.delete(k); },
  });
  const first = "00000000-0000-4000-8000-000000000001";
  const second = "00000000-0000-4000-8000-000000000002";
  const scope = { userId: 1, patientId: 12 };
  expect(pendingRadiologyRequestKey(storage(), scope, () => first)).toBe(first);
  expect(pendingRadiologyRequestKey(storage(), scope, () => second)).toBe(first);
  expect(pendingRadiologyRequestKey(storage(), { ...scope, userId: 2 }, () => second)).toBe(second);
  expect(pendingRadiologyRequestKey(storage(), { ...scope, patientId: 13 }, () => second)).toBe(second);
  acknowledgeRadiologyRequest(storage(), scope, second);
  expect(pendingRadiologyRequestKey(storage(), scope, () => second)).toBe(first);
  acknowledgeRadiologyRequest(storage(), scope, first);
  expect(pendingRadiologyRequestKey(storage(), scope, () => second)).toBe(second);
});
