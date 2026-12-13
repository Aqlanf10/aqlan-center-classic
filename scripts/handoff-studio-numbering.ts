import { Pool } from "pg";
import { assertCorrectDatabaseProject } from "../lib/database-scope";
import { decideTls } from "../lib/db-tls";
import { handoffStudioNumbering, inspectStudioNumberingHandoff } from "../lib/studio-numbering-handoff";
import { validateLocalVerificationTarget } from "../lib/verification-target-policy.mjs";

function parseArgs(argv: readonly string[]) {
  let mode: "inspect" | "handoff" | null = null;
  let actor = "operator:cli";
  let reason = "اعتماد تسليم ترقيم Studio عبر المشغّل المخوّل";
  let allowStaging = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--inspect") mode = "inspect";
    else if (arg === "--handoff") mode = "handoff";
    else if (arg === "--allow-experimental-staging") allowStaging = true;
    else if (arg === "--actor" && argv[i + 1]) {
      actor = argv[i + 1]!.trim();
      i += 1;
    } else if (arg === "--reason" && argv[i + 1]) {
      reason = argv[i + 1]!.trim();
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { mode, actor, reason, allowStaging };
}

function resolveTargetPool(allowStaging: boolean): Pool {
  assertCorrectDatabaseProject(process.env);
  const rawUrl = process.env.NUMBERING_SOURCE_URL?.trim() || process.env.DATABASE_URL?.trim() || "";
  if (!rawUrl) {
    throw new Error("Provide NUMBERING_SOURCE_URL (or DATABASE_URL with --inspect / --allow-experimental-staging).");
  }
  if (!allowStaging) {
    const validated = validateLocalVerificationTarget(rawUrl, process.env, { varName: "NUMBERING_SOURCE_URL" });
    return new Pool({ connectionString: validated.toString(), ssl: false, max: 1 });
  }
  const dbEnv = (process.env.DATABASE_ENVIRONMENT ?? "").trim().toLowerCase();
  if (dbEnv === "production") {
    throw new Error("Refusing Studio numbering handoff against DATABASE_ENVIRONMENT=production.");
  }
  const tls = decideTls(rawUrl, { productionRuntime: process.env.NODE_ENV === "production" });
  return new Pool({ connectionString: rawUrl, ssl: tls.ssl, max: 1 });
}

async function main() {
  const { mode, actor, reason, allowStaging } = parseArgs(process.argv.slice(2));
  if (!mode) {
    throw new Error("Pass --inspect for read-only diagnosis or --handoff to execute Studio numbering handoff.");
  }
  if (mode === "handoff" && !process.env.PATIENT_NUMBERING_AUTHORITY_DIR?.trim()) {
    throw new Error("Provide the stopped Studio authority directory (PATIENT_NUMBERING_AUTHORITY_DIR) and pass --handoff.");
  }

  const pool = resolveTargetPool(allowStaging || mode === "inspect");
  try {
    if (mode === "inspect") {
      const preview = await inspectStudioNumberingHandoff(pool, process.env);
      process.stdout.write(`${JSON.stringify(preview, null, 2)}\n`);
      return;
    }

    const result = await handoffStudioNumbering(
      pool,
      {
        lineage: process.env.STUDIO_WITNESS_LINEAGE ?? "",
        generation: process.env.STUDIO_WITNESS_GENERATION ?? "",
        sha256: process.env.STUDIO_WITNESS_SHA256 ?? "",
      },
      {
        actor: { username: actor, role: "admin" },
        reason,
        environment: process.env,
      },
    );
    process.stdout.write(
      `${JSON.stringify({ ok: true, message: "Sealed the Studio source and enabled the original PostgreSQL writer.", ...result })}\n`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Numbering handoff failed");
  process.exitCode = 1;
});
