import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const fromEstree = createRequire(require.resolve("@typescript-eslint/typescript-estree"));
const minimatch = fromEstree("minimatch").minimatch;
const read = (name) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));

describe("Studio parser and lint behavior on the reviewed integration toolchain", () => {
  it("loads the integrity-pinned, development-only minimatch from the reviewed parser", () => {
    const lock = read("package-lock.json");
    const copies = Object.keys(lock.packages).filter((path) => path.endsWith("/minimatch"));
    expect(copies).toEqual(["node_modules/minimatch"]);
    expect(lock.packages[copies[0]]).toMatchObject({
      version: "11.0.10",
      resolved: "https://registry.npmjs.org/minimatch/-/minimatch-11.0.10.tgz",
      integrity: "sha512-L3/cjhQ5E6lft0VCp/2mO3Ic74RnutKy3rz7iGwp/6w1hKcO262g2rbfacFyw6eBig5OdI0nu5PpuA0/WQs9Tw==",
      dev: true,
      engines: { node: "20 || >=22" },
    });
    expect(fromEstree.resolve("minimatch")).toBe(require.resolve("minimatch"));
    expect(lock.packages["node_modules/@isaacs/nonrecursive-glob-match"].dev).toBe(true);
    expect(lock.packages["node_modules/eslint"].version).toBe("10.14.0");
    expect(lock.packages["node_modules/eslint-plugin-react-hooks"].version).toBe("7.1.1");
    expect(read("package.json").engines.node).toBe(">=22 <23");
  });

  it.each([
    ["config.js", "*.js", true],
    [".config.js", "*.js", true],
    ["src/config.ts", "src/*.{ts,tsx}", true],
    ["src/config.test.ts", "src/!(*.test).ts", false],
    ["src/config.ts", "src/!(*.test).ts", true],
    ["other.js", "config.js", false],
    ["src/config.js", "*.js", false],
  ])("retains the estree dot-aware match for %s against %s", (file, pattern, accepted) => {
    expect(minimatch(file, pattern, { dot: true })).toBe(accepted);
  });

  it.each([
    ["config.js", "*.js", true],
    [".config.js", "*.js", true],
    ["other.js", "config.js", false],
  ])("enforces the real parser project-service allowlist for %s", (file, pattern, accepted) => {
    const parser = require("@typescript-eslint/typescript-estree");
    const directory = mkdtempSync(join(tmpdir(), "aqlan-estree-compat-"));
    try {
      writeFileSync(join(directory, "tsconfig.json"), JSON.stringify({
        compilerOptions: { allowJs: true }, include: ["included.ts"],
      }));
      writeFileSync(join(directory, "included.ts"), "export {};\n");
      const parse = () => parser.parseAndGenerateServices("const value = 1;", {
        filePath: join(directory, file), tsconfigRootDir: directory,
        projectService: { allowDefaultProject: [pattern] },
      });
      if (accepted) expect(parse().services.program).toBeDefined();
      else expect(parse).toThrow(/which does not match 'other.js'/);
    } finally {
      parser.clearCaches();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("loads the unchanged ESLint rules and keeps ignored paths excluded", async () => {
    const { ESLint } = await import("eslint");
    const eslint = new ESLint();
    const config = await eslint.calculateConfigForFile("components/PrescriptionModal.tsx");
    expect(config.rules["react-hooks/rules-of-hooks"][0]).toBe(2);
    expect(config.rules["react-hooks/static-components"][0]).toBe(2);
    expect(await eslint.isPathIgnored("node_modules/synthetic/file.ts")).toBe(true);
    expect(await eslint.isPathIgnored(".next/synthetic/file.ts")).toBe(true);
    expect(await eslint.isPathIgnored("components/PrescriptionModal.tsx")).toBe(false);
    const [result] = await eslint.lintText(
      "import {useState} from 'react'; export function Component({ready}) { if (ready) useState(0); return null; }",
      { filePath: "components/SyntheticRuleProbe.tsx" },
    );
    expect(result.messages.some((message) => message.ruleId === "react-hooks/rules-of-hooks" && message.severity === 2)).toBe(true);
  });
});
