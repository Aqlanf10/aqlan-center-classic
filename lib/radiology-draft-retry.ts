type Scope = { userId: number; patientId: number };
type StoragePort = Pick<Storage, "getItem" | "setItem" | "removeItem">;
function slot({ userId, patientId }: Scope) {
  return "mini:radiology:pending:v1:" + userId + ":" + patientId;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Save only the opaque key, never the requested study, center or patient name.
export function pendingRadiologyRequestKey(storage: StoragePort, scope: Scope, generate: () => string) {
  const id = slot(scope);
  const existing = storage.getItem(id);
  if (existing !== null) {
    if (!uuid.test(existing)) throw new Error("Invalid pending radiology reference");
    return existing;
  }
  const next = generate();
  if (!uuid.test(next)) throw new Error("Invalid radiology reference");
  storage.setItem(id, next);
  return next;
}
export function acknowledgeRadiologyRequest(storage: StoragePort, scope: Scope, requestKey: string) {
  const id = slot(scope);
  if (storage.getItem(id) === requestKey) storage.removeItem(id);
}
