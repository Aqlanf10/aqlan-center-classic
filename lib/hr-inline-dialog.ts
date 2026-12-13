/**
 * Embedded-frame-safe confirmation & decision input helpers for HR workflows.
 *
 * Inside the AI Studio preview iframe (`window.self !== window.top`), browser
 * modal dialogs are suppressed by sandbox policies, so these helpers return
 * `"inline"` to open inline React confirmation/notes controls directly in the DOM.
 * When running in a standalone top-level tab (such as Playwright CI journeys),
 * they delegate to the top-level dialog API expected by browser test harnesses.
 */
export function isEmbeddedPreviewFrame(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function confirmTopLevelOrInline(message: string): boolean | "inline" {
  if (isEmbeddedPreviewFrame() || typeof globalThis.confirm !== "function") {
    return "inline";
  }
  return globalThis.confirm(message);
}

export function promptTopLevelOrInline(message: string): string | null | "inline" {
  if (isEmbeddedPreviewFrame() || typeof globalThis.prompt !== "function") {
    return "inline";
  }
  return globalThis.prompt(message);
}
