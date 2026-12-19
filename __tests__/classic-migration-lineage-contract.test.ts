import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { loadMigrationFiles } from "../lib/migration-files";

it("records every integrated migration with its exact shipped checksum", async () => {
  const evidence = await readFile(
    new URL("../docs/security/staff-cutover/EXPERIMENTAL_MIGRATION_LINEAGE.tsv", import.meta.url),
    "utf8",
  );
  const [header, ...lines] = evidence.trimEnd().split(/\r?\n/);
  const columns = header.split("\t");
  expect(columns.slice(0, 3)).toEqual(["version", "name", "sha256"]);
  const integrated = columns.indexOf("integrated_file");
  expect(integrated).toBeGreaterThan(2);

  const expected = lines.flatMap((line) => {
    const fields = line.split("\t");
    const [version, name, checksum] = fields;
    expect(fields.length, `${version}_${name}`).toBe(columns.length);
    expect(["file", "-"], `${version}_${name}`).toContain(fields[integrated]);
    return fields[integrated] === "file" ? [{ version, name, checksum }] : [];
  });
  const current = (await loadMigrationFiles()).map(({ version, name, checksum }) => ({
    version,
    name,
    checksum,
  }));
  expect(current).toEqual(expected.sort((left, right) => left.version.localeCompare(right.version)));
});
