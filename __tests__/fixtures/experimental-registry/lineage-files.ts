import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { checksumOf, type MigrationFile } from "../../../lib/migration-files";

export async function historicalFiles(lineage: "53c4be78" | "dc281da6" | "9c132cb4", files: MigrationFile[]) {
  const manifest = (await readFile("docs/security/staff-cutover/EXPERIMENTAL_MIGRATION_LINEAGE.tsv", "utf8")).trim().split("\n");
  const index = manifest[0].split("\t").indexOf(lineage);
  assert.ok(index > 2);
  const checked: MigrationFile[] = [];
  for (const line of manifest.slice(1)) {
    const fields = line.split("\t");
    if (fields[index] !== "file") continue;
    const [version,name,checksum] = fields;
    const filename = version + "_" + name + ".sql";
    const sql = files.find(file => file.checksum === checksum)?.sql ??
      await readFile(join("__tests__/fixtures/experimental-registry", filename), "utf8");
    assert.equal(checksumOf(sql), checksum, filename);
    checked.push({version,name,filename,checksum,sql});
  }
  assert.equal(checked.length, lineage === "53c4be78" ? 72 : lineage === "dc281da6" ? 83 : 84);
  return checked;
}
