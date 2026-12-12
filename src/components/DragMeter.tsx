import { useCallback, useRef } from "react";

interface DragMeterProps {
  /** 0..1 fill ratio. */
  value: number;
  /** Called with a 0..1 ratio when the user commits a drag/tap or uses keys. */
  onRatio: (ratio: number) => void;
  /** Live drag callback (optional, for scrub preview). */
  onScrub?: (ratio: number) => void;
  /** Called if a pointer drag is cancelled by the browser/OS. */
  onCancel?: () => void;
  className?: string;
  label?: string;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/**
 * Touch-draggable meter (seek bar / volume). A wide invisible hit area
 * (via .meter::after) makes the thin bar easy to grab; pointer events
 * drive the ratio. No hover dependence.
 */
export default function DragMeter({ value, onRatio, onScrub, onCancel, className, label }: DragMeterProps) {
  const ref = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const ratioFromEvent = useCallback((clientX: number): number => {
    const el = ref.current;
    if (!el) return clamp01(value);
    const rect = el.getBoundingClientRect();
    if (!rect.width) return clamp01(value);
    return clamp01((clientX - rect.left) / rect.width);
  }, [value]);

  const onPointerDown = (e: React.PointerEvent) => {
    dragging.current = true;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    const r = ratioFromEvent(e.clientX);
    onScrub?.(r);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!dragging.current) return;
    onScrub?.(ratioFromEvent(e.clientX));
  };
  const onPointerUp = (e: React.PointerEvent) => {
    if (!dragging.current) return;
    dragging.current = false;
    onRatio(ratioFromEvent(e.clientX));
  };
  const onPointerCancel = () => {
    if (!dragging.current) return;
    dragging.current = false;
    onCancel?.();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const cur = clamp01(value);
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      onRatio(clamp01(cur + 0.05));
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      onRatio(clamp01(cur - 0.05));
    } else if (e.key === "Home") {
      e.preventDefault();
      onRatio(0);
    } else if (e.key === "End") {
      e.preventDefault();
      onRatio(1);
    }
  };

  const pct = `${(clamp01(value) * 100).toFixed(2)}%`;
  return (
    <div
      ref={ref}
      className={"meter" + (className ? " " + className : "")}
      role="slider"
      tabIndex={0}
      aria-label={label ?? "meter"}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamp01(value) * 100)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onKeyDown={onKeyDown}
    >
      <div className="fill" style={{ width: pct }} />
      <div className="head" style={{ left: pct }} />
    </div>
  );
}
