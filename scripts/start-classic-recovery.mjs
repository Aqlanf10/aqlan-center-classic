import { selectedEnvironment } from "../lib/restore/selection.mjs";

// Docker loads this module as nextjs before the standalone server is imported.
delete process.env.DEVICE_RESTORE_ACTIVE_ID;
const override = await selectedEnvironment(process.env);
if (override) {
  for (const name of ["POSTGRES_URL", "POSTGRES_PRISMA_URL", "POSTGRES_URL_NON_POOLING", "PGSSL_ROOT_CERT"]) delete process.env[name];
  Object.assign(process.env, override);
}
