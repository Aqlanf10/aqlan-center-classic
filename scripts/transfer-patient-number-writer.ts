import { Pool } from "pg";
import { transferPatientNumberWriter } from "../lib/patient-number-transfer";
import { validateLocalVerificationTarget } from "../lib/verification-target-policy.mjs";

async function main() {
  if (process.argv.slice(2).join(" ") !== "--transfer") throw new Error("Pass --transfer to retire the archive writer and enable this restored target.");
  const connect = (name: string) => {
    const address = validateLocalVerificationTarget(process.env[name], process.env, { varName: name });
    return new Pool({ connectionString: address.toString(), ssl: false, max: 1 });
  };
  const source = connect("NUMBERING_SOURCE_URL");
  const target = connect("NUMBERING_RESTORED_TARGET_URL");
  try { await transferPatientNumberWriter(source, target); }
  finally { await Promise.all([source.end(), target.end()]); }
  console.log("انتقل إصدار الملفات إلى هدف الاستعادة، وحُجز الإصدار في المصدر.");
}
main().catch(error => { console.error(error instanceof Error ? error.message : "Number writer transfer failed"); process.exitCode = 1; });
