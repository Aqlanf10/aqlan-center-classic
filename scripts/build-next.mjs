// next build must compile every worker and prerender with the same React environment.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
const result = spawnSync(process.execPath, [next, "build", ...process.argv.slice(2)], {
  env: { ...process.env, NODE_ENV: "production" }, stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
