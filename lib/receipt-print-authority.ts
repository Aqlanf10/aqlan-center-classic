/** A print grant never changes patient scope. Reception can print only its own receipts. */
export function mayPrintReceipt(
  actor: { username: string; role: string },
  issuedBy: string | null,
  grant: { protectedOwner: boolean; own: boolean; all: boolean },
): boolean {
  if (grant.protectedOwner) return true;
  if (grant.all && actor.role !== "reception") return true;
  return (grant.own || grant.all) && issuedBy === actor.username;
}
