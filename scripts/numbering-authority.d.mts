export function isValidPgRoleIdentifier(value: unknown): value is string;
export function quotePgIdent(identifier: string): string;
export function sslConfigFor(
  rawUrl: string,
  env?: Record<string, string | undefined>,
): false | { rejectUnauthorized: boolean; ca?: string[] };
export function buildDblinkBridgeSql(options: {
  host: string;
  port: string | number;
  database: string;
  lineage: string;
  generation: string;
  sslmode?: "disable" | "prefer" | "require" | "verify-ca" | "verify-full";
}): string;
