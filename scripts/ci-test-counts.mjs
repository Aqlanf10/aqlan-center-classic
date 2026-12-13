// Publish only numeric totals. Detailed assertion results stay on the disposable runner.
import { readFileSync } from "node:fs";
const [reportPath, suite] = process.argv.slice(2);
const report = JSON.parse(readFileSync(reportPath, "utf8"));
const fields = ["numPassedTests", "numFailedTests", "numPendingTests", "numTodoTests"];
const counts = fields.map(field => report[field]);
if (counts.some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error("Invalid Vitest totals");
const [passed, failed, skipped, todo] = counts;
console.log(`::notice title=Test counts::${suite} passed=${passed} failed=${failed} skipped=${skipped} todo=${todo}`);
