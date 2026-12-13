// Job-local credentials. The container initializes with a kernel-generated password
// before checkout. Only its own Unix socket can rotate that password before tests.
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const { GITHUB_ACTIONS, GITHUB_ENV, CI_POSTGRES_CONTAINER } = process.env;
if (GITHUB_ACTIONS !== "true" || !GITHUB_ENV) throw new Error("An isolated Actions job is required.");
const password = randomBytes(32).toString("hex");
const session = randomBytes(48).toString("hex");
const url = (name) => `postgresql://ci:${password}@127.0.0.1:5432/${name}?sslmode=disable`;
if (CI_POSTGRES_CONTAINER) {
  if (!/^[a-f0-9]{12,64}$/.test(CI_POSTGRES_CONTAINER)) throw new Error("Invalid PostgreSQL service identity.");
  const change = spawnSync("docker", ["exec", "-i", CI_POSTGRES_CONTAINER, "psql", "-Xq", "-v", "ON_ERROR_STOP=1", "-U", "ci", "-d", "postgres"], {
    input: `ALTER ROLE ci PASSWORD '${password}';\n`, stdio: ["pipe", "ignore", "ignore"],
  });
  if (change.status !== 0) throw new Error("Could not initialize the isolated PostgreSQL service.");
}
const values = { DATABASE_URL: url("aqlan_center_ci"), TEST_DATABASE_URL: url("aqlan_p1_test"),
  CI_MAINTENANCE_DATABASE_URL: url("postgres"), SESSION_SECRET: session };
for (const value of [password, ...Object.values(values)]) process.stdout.write(`::add-mask::${value}\n`);
appendFileSync(GITHUB_ENV, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""));
