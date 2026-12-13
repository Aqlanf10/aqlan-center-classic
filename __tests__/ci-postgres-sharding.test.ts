import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { BaseSequencer } from "vitest/node";

it("runs every PostgreSQL suite in one isolated shard and retains the shared schema and journey gates", async () => {
  const root = resolve(__dirname, "..");
  const directory = resolve(root, "__tests__/postgres");
  const workflow = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8");
  const job = workflow.slice(workflow.indexOf("  postgres_integration:"), workflow.indexOf("  security_http:"));
  expect(job).toContain("fail-fast: false");
  expect(job).toContain("shard: [1, 2]");
  expect(job).toMatch(/run: npm run test:postgres -- [^\n]*--shard=\$\{\{ matrix.shard \}\}\/2\s*\n/);
  for (const gate of ["Generate current schema contract on PostgreSQL 18", "Characterize schema ownership on ephemeral PostgreSQL 18",
    "Operational verification journeys", "Verify committed baseline manifest against fresh generation"]) {
    expect(job).toContain(`- name: ${gate}\n        if: matrix.shard == 1`);
  }
  const suites = readdirSync(directory, {recursive: true, encoding: "utf8"}).filter(name => name.endsWith(".test.ts"))
    .map(name => ({moduleId: resolve(directory, name)}));
  const partitions = await Promise.all([1, 2].map(index => {
    const config = { config: { root, shard: { index, count: 2 } } } as ConstructorParameters<typeof BaseSequencer>[0];
    return new BaseSequencer(config).shard(suites as Parameters<BaseSequencer["shard"]>[0]);
  }));
  expect(partitions.every(part => part.length > 0)).toBe(true);
  expect(partitions.flat().map(suite => suite.moduleId).sort()).toEqual(suites.map(suite => suite.moduleId).sort());
});
