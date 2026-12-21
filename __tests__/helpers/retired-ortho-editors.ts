import { build } from "esbuild";
import type { Page } from "playwright";

// Component tests only. Nothing intercepts the actual patient page, API calls,
// session cookies, authorization or writes. Only the two test resources below
// exist in Playwright, on the loopback origin of a disposable HTTP harness.
const prefix = "/__tests__/retired-orthodontic-editors";
let script: Promise<string> | undefined;
const installed = new WeakSet<Page>();
export async function openRetiredEditor(page: Page, origin: string, patientId: number,
  kind: "studies" | "cases" | "adjustments") {
  const url = new URL(origin);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.origin !== origin ||
      !Number.isSafeInteger(patientId) || patientId < 1) throw Error("Expected a local HTTP fixture and synthetic patient ID");
  if (!installed.has(page)) {
    script ??= build({
      entryPoints: ["__tests__/fixtures/retired-ortho-editors.tsx"], bundle: true, write: false,
      platform: "browser", format: "iife", jsx: "automatic", tsconfig: "tsconfig.json",
      define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
    }).then(result => result.outputFiles[0].text);
    const source = await script;
    // Preserve the built stylesheet for layout/RTL regression checks.
    const shell = await page.request.get(origin + "/login");
    if (!shell.ok()) throw Error("Could not load the built styles");
    const styles = [...(await shell.text()).matchAll(/href="(\/_next\/static\/[^"<>]+\.css(?:\?[^"<>]*)?)"/g)]
      .map(match => '<link rel="stylesheet" href="' + match[1] + '">').join("");
    // Login installs the application's service worker. Its network-first
    // navigation and JS fetches belong to the context, outside page.route.
    const target = kind === "adjustments" ? page : page.context();
    await target.route(origin + prefix + "/**", route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() !== "GET") return route.abort();
      if (path === prefix + "/bundle.js") return route.fulfill({ contentType: "application/javascript", body: source });
      if (!/^\/(studies|cases|adjustments)\/[1-9]\d*$/.test(path.slice(prefix.length))) return route.abort();
      return route.fulfill({ contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html lang="ar" dir="rtl"><head><meta name="viewport" content="width=device-width,initial-scale=1">${styles}</head><body><main id="root" class="mx-auto max-w-5xl p-3"></main><script src="${prefix}/bundle.js"></script></body></html>` });
    });
    installed.add(page);
  }
  return page.goto(`${origin}${prefix}/${kind}/${patientId}?tab=treatment&sub=ortho`, { waitUntil: "domcontentloaded" });
}
