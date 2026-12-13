import { createHmac } from "node:crypto";

/** Vitest shares one ephemeral root with setup, the server and its worker processes. */
export function httpTestCredential(purpose: string): string {
  const root = process.env.SECURITY_HTTP_TEST_SEED;
  if (!root || !/^[a-f0-9]{96}$/.test(root)) throw new Error("Missing isolated HTTP test credentials");
  return createHmac("sha256", root).update(purpose).digest("hex");
}
