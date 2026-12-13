"use client";

import React, { useRef } from "react";
import { clamp, clampCropRect, getAspectNumericRatio, type AspectOrientation, type AspectPreset, type CropRect } from "@/lib/photo-editor-engine";

interface CropOverlayProps {
  crop: CropRect;
  aspectPreset: AspectPreset;
  aspectOrientation: AspectOrientation;
  orientedWidth: number;
  orientedHeight: number;
  onChange: (next: CropRect) => void;
  onCommit: (next: CropRect) => void;
}

type HandleKind = "move" | "nw" | "ne" | "sw" | "se" | "n" | "s" | "e" | "w";

export const CropOverlay: React.FC<CropOverlayProps> = ({
  crop,
  aspectPreset,
  aspectOrientation,
  orientedWidth,
  orientedHeight,
  onChange,
  onCommit,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    kind: HandleKind;
    startX: number;
    startY: number;
    initial: CropRect;
    latest: CropRect;
  } | null>(null);

  const startDrag = (kind: HandleKind, e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragRef.current = {
      kind,
      startX: e.clientX,
      startY: e.clientY,
      initial: crop,
      latest: crop,
    };
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    const container = containerRef.current;
    if (!drag || !container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dx = (e.clientX - drag.startX) / rect.width;
    const dy = (e.clientY - drag.startY) / rect.height;
    const init = drag.initial;
    const targetRatio = getAspectNumericRatio(aspectPreset, aspectOrientation, orientedWidth, orientedHeight);
    const imgRatio = orientedWidth / Math.max(1, orientedHeight);
    const normRatio = targetRatio !== null ? targetRatio / imgRatio : null;

    let next: CropRect = { ...init };

    if (drag.kind === "move") {
      next.x = clamp(init.x + dx, 0, Math.max(0, 1 - init.w));
      next.y = clamp(init.y + dy, 0, Math.max(0, 1 - init.h));
    } else {
      let left = init.x;
      let top = init.y;
      let right = init.x + init.w;
      let bottom = init.y + init.h;
      const minSize = 0.08;

      if (drag.kind.includes("w")) left = clamp(init.x + dx, 0, right - minSize);
      if (drag.kind.includes("e")) right = clamp(init.x + init.w + dx, left + minSize, 1);
      if (drag.kind.includes("n")) top = clamp(init.y + dy, 0, bottom - minSize);
      if (drag.kind.includes("s")) bottom = clamp(init.y + init.h + dy, top + minSize, 1);

      let w = right - left;
      let h = bottom - top;

      if (normRatio !== null) {
        if (drag.kind === "n" || drag.kind === "s") {
          w = h * normRatio;
          const cx = (left + right) / 2;
          left = cx - w / 2;
          if (left < 0) {
            left = 0;
          }
          if (left + w > 1) {
            left = Math.max(0, 1 - w);
          }
          if (w > 1) {
            w = 1;
            h = w / normRatio;
            top = drag.kind === "n" ? bottom - h : top;
          }
        } else {
          h = w / normRatio;
          if (drag.kind.includes("n")) {
            top = bottom - h;
            if (top < 0) {
              top = 0;
              h = bottom;
              w = h * normRatio;
              if (drag.kind.includes("w")) left = right - w;
            }
          } else {
            if (top + h > 1) {
              h = 1 - top;
              w = h * normRatio;
              if (drag.kind.includes("w")) left = right - w;
            }
          }
        }
      }

      next = clampCropRect({ x: left, y: top, w, h });
    }

    drag.latest = next;
    onChange(next);
  };

  const endDrag = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    if ((e.currentTarget as HTMLElement).hasPointerCapture?.(e.pointerId)) {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    }
    dragRef.current = null;
    onCommit(drag.latest);
  };

  const leftPct = `${crop.x * 100}%`;
  const topPct = `${crop.y * 100}%`;
  const widthPct = `${crop.w * 100}%`;
  const heightPct = `${crop.h * 100}%`;

  const handles: Array<{ kind: HandleKind; className: string; label: string }> = [
    { kind: "nw", className: "-top-1.5 -left-1.5 cursor-nwse-resize", label: "Crop top-left" },
    { kind: "ne", className: "-top-1.5 -right-1.5 cursor-nesw-resize", label: "Crop top-right" },
    { kind: "sw", className: "-bottom-1.5 -left-1.5 cursor-nesw-resize", label: "Crop bottom-left" },
    { kind: "se", className: "-bottom-1.5 -right-1.5 cursor-nwse-resize", label: "Crop bottom-right" },
    { kind: "n", className: "-top-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize", label: "Crop top edge" },
    { kind: "s", className: "-bottom-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize", label: "Crop bottom edge" },
    { kind: "w", className: "top-1/2 -left-1.5 -translate-y-1/2 cursor-ew-resize", label: "Crop left edge" },
    { kind: "e", className: "top-1/2 -right-1.5 -translate-y-1/2 cursor-ew-resize", label: "Crop right edge" },
  ];

  return (
    <div
      ref={containerRef}
      dir="ltr"
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      className="absolute inset-0 select-none touch-none"
    >
      {/* Dimmed regions outside active crop */}
      <div className="absolute inset-x-0 top-0 bg-slate-950/60 pointer-events-none" style={{ height: topPct }} />
      <div
        className="absolute inset-x-0 bottom-0 bg-slate-950/60 pointer-events-none"
        style={{ top: `${(crop.y + crop.h) * 100}%` }}
      />
      <div
        className="absolute left-0 bg-slate-950/60 pointer-events-none"
        style={{ top: topPct, height: heightPct, width: leftPct }}
      />
      <div
        className="absolute right-0 bg-slate-950/60 pointer-events-none"
        style={{ top: topPct, height: heightPct, left: `${(crop.x + crop.w) * 100}%` }}
      />

      {/* Interactive Crop Frame + Rule-of-thirds Grid */}
      <div
        role="region"
        aria-label="Crop selection"
        onPointerDown={(e) => startDrag("move", e)}
        style={{ left: leftPct, top: topPct, width: widthPct, height: heightPct }}
        className="absolute border-2 border-white shadow-[0_0_0_1px_rgba(15,23,42,0.85)] cursor-move"
      >
        <div className="absolute inset-0 pointer-events-none grid grid-cols-3 grid-rows-3">
          {Array.from({ length: 9 }).map((_, idx) => (
            <div key={idx} className="border border-white/25" />
          ))}
        </div>

        {handles.map((h) => (
          <button
            key={h.kind}
            type="button"
            aria-label={h.label}
            onPointerDown={(e) => startDrag(h.kind, e)}
            className={`absolute w-3.5 h-3.5 bg-white border-2 border-teal-500 rounded-sm shadow ${h.className}`}
          />
        ))}
      </div>
    </div>
  );
};
