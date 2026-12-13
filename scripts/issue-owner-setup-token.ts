import { writeFileSync } from "node:fs";
import { assertCorrectDatabaseProject } from "../lib/database-scope";
import { ensureSchema, getPool, resetPoolForTesting } from "../lib/db";
import {
  DEFAULT_OWNER_SETUP_TTL_MINUTES,
  MAX_OWNER_SETUP_TTL_MINUTES,
  issueOwnerSetupTokenOn,
  normalizeOperatorProvenance,
} from "../lib/owner-setup";

function readFlag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1 || index + 1 >= args.length) return undefined;
  return args[index + 1];
}

async function main() {
  const args = process.argv.slice(2);
  const username = readFlag(args, "--username");
  const userIdRaw = readFlag(args, "--user-id");
  const operatorRaw = readFlag(args, "--operator") ?? process.env.OWNER_SETUP_OPERATOR;
  const ttlRaw = readFlag(args, "--ttl");
  const outFile = readFlag(args, "--out-file");
  const allowTtyStdout = args.includes("--allow-tty-stdout");

  assertCorrectDatabaseProject(process.env);

  if (!username && !userIdRaw) {
    throw new Error("Specify either --username <username> or --user-id <id>.");
  }
  if (!operatorRaw || !normalizeOperatorProvenance(operatorRaw)) {
    throw new Error("Specify --operator <operator-id> matching operator:<id> (or owner-proof:/verified:).");
  }

  const targetUserId = userIdRaw !== undefined ? Number(userIdRaw) : undefined;
  if (userIdRaw !== undefined && (!Number.isSafeInteger(targetUserId) || Number(targetUserId) <= 0)) {
    throw new Error("--user-id must be a positive safe integer.");
  }

  const ttlMinutes = ttlRaw !== undefined ? Number(ttlRaw) : DEFAULT_OWNER_SETUP_TTL_MINUTES;
  if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > MAX_OWNER_SETUP_TTL_MINUTES) {
    throw new Error(`--ttl must be an integer between 1 and ${MAX_OWNER_SETUP_TTL_MINUTES} minutes.`);
  }

  if (!outFile && !(allowTtyStdout && process.stdout.isTTY === true)) {
    throw new Error(
      "Refusing to emit the raw one-time token to non-TTY stdout or logs. Pass --out-file <secure-path> (0600) or --allow-tty-stdout in an interactive terminal.",
    );
  }

  await ensureSchema();
  try {
    const issued = await issueOwnerSetupTokenOn(getPool(), {
      targetUserId,
      targetUsername: username,
      issuedBy: operatorRaw,
      ttlMinutes,
    });

    if (outFile) {
      writeFileSync(outFile, `${issued.token}\n`, { encoding: "utf8", mode: 0o600 });
    }

    // Print non-secret issuance metadata only; never log raw token to non-TTY/audit streams.
    console.log(
      JSON.stringify(
        {
          ok: true,
          challengeId: issued.tokenId,
          targetUserId: issued.targetUserId,
          targetUsername: issued.targetUsername,
          environmentLabel: issued.environmentLabel,
          bindingVersion: issued.bindingVersion,
          issuedBy: issued.issuedBy,
          expiresAt: issued.expiresAt,
          ...(outFile ? { tokenWrittenTo: outFile } : {}),
        },
        null,
        2,
      ),
    );

    if (!outFile && allowTtyStdout && process.stdout.isTTY === true) {
      process.stdout.write(`\nOne-time Owner Setup token (enter on /settings/owner-setup; not logged):\n${issued.token}\n`);
    }
  } finally {
    await resetPoolForTesting();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Failed to issue owner setup token.");
  process.exitCode = 1;
});
