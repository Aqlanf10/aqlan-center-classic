import { describe, expect, it } from "vitest";
import { assertReceiptPrintPdfSignature, type PrintPdfPage } from "./helpers/print-pdf-glyphs";

/**
 * Calibration test for the receipt A6 PDF signature geometry check (`0.5pt` invariant).
 *
 * Root cause of the ~0.7565pt vs 0.5pt discrepancy observed outside the hosted CI image:
 * - `app/print/receipt/[id]/page.tsx` renders `<div className="sign-row"><span>سجّله: ...</span>`
 *   on refund/reversal receipts, combining Arabic Shadda (`U+0651`) inside `"سجّله:"`.
 * - `app/print/print.css` references `"Noto Naskh Arabic", "Segoe UI", Tahoma, sans-serif`
 *   without bundling `@font-face` font files. Skia / Poppler `pdftotext -bbox` splits the
 *   shaping run around Shadda into `":هل"` and `"جّس"` with font-dependent inter-fragment gap:
 *   ~0.352173pt under the pinned CI font stack (passes `<= 0.5pt`), ~0.7565pt–0.759147pt under
 *   FreeSerif fallback, and ~1.832742pt under unaligned Noto Naskh Arabic metrics (both fail).
 * - The `0.5pt` geometric invariant MUST remain strict rather than widening tolerance.
 */
function receiptSignaturePage(gapPt: number): PrintPdfPage {
  const page: PrintPdfPage = {
    width: 297.64,
    height: 419.53,
    words: [
      { text: "................", xMin: 184, yMin: 350, xMax: 226, yMax: 358 },
      { text: ":هل", xMin: 230, yMin: 350, xMax: 238, yMax: 358 },
      { text: "جّس", xMin: 238 + gapPt, yMin: 350, xMax: 250 + gapPt, yMax: 358 },
    ],
  };
  return page;
}

describe("receipt PDF signature geometry (0.5pt invariant)", () => {
  const expectedSignature = "سجّله: ................";

  it("accepts the pinned CI font gap (~0.352173pt <= 0.5pt) and exact 0.5pt boundary", () => {
    expect(() => assertReceiptPrintPdfSignature(receiptSignaturePage(0.352173), expectedSignature)).not.toThrow();
    expect(() => assertReceiptPrintPdfSignature(receiptSignaturePage(0.5), expectedSignature)).not.toThrow();
  });

  it("rejects the FreeSerif (~0.7565pt / 0.759147pt) and Noto fallback (~1.832742pt) Shadda-split gaps without relaxing the 0.5pt limit", () => {
    expect(() => assertReceiptPrintPdfSignature(receiptSignaturePage(0.7565), expectedSignature)).toThrow(/exact glyph geometry/);
    expect(() => assertReceiptPrintPdfSignature(receiptSignaturePage(0.759147), expectedSignature)).toThrow(/exact glyph geometry/);
    expect(() => assertReceiptPrintPdfSignature(receiptSignaturePage(1.832742), expectedSignature)).toThrow(/exact glyph geometry/);
  });
});
