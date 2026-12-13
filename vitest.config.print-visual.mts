import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

/** Isolated hosted Chromium/PDF presentation smoke. Synthetic inputs only;
 * deliberately separate from built-app HTTP/DB authorization acceptance. */
export default defineConfig({
  resolve: {
    alias: [
      { find: "@", replacement: fileURLToPath(new URL(".", import.meta.url)) },
      // The renderer executes the Next server component directly in Node.
      { find: /^server-only$/, replacement: fileURLToPath(new URL("./node_modules/next/dist/compiled/server-only/empty.js", import.meta.url)) },
    ],
  },
  test: {
    include: ["__tests__/print-visual/financial-clinic-date.test.tsx", "__tests__/print-visual/hr-native-print.test.tsx", "__tests__/print-visual/compact-print-regressions.test.tsx", "__tests__/print-visual/official-installment-contract.test.tsx", "__tests__/print-visual/unified-print-document.test.tsx", "__tests__/print-visual/unified-print-watermark-safety.test.tsx", "__tests__/print-visual/reports-wide-landscape.test.tsx"],
    pool: "forks",
    fileParallelism: false,
    maxConcurrency: 1,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
