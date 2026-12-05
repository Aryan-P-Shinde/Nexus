import React, { useEffect, useRef } from "react";

const P = { fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "square", strokeLinejoin: "miter" };
export const Icon = {
  lock: (p) => <svg width="13" height="13" viewBox="0 0 16 16" {...P} {...p}><rect x="3" y="7" width="10" height="7" /><path d="M5 7V5a3 3 0 0 1 6 0v2" /></svg>,
  search: (p) => <svg width="16" height="16" viewBox="0 0 16 16" {...P} {...p}><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5 14 14" /></svg>,
  clip: (p) => <svg width="16" height="16" viewBox="0 0 16 16" {...P} {...p}><path d="M13 7.5 8 12.5a3 3 0 0 1-4.2-4.2l5.3-5.3a2 2 0 0 1 2.8 2.8L6.7 11a1 1 0 0 1-1.4-1.4L10 5" /></svg>,
  wire: (p) => <svg width="16" height="16" viewBox="0 0 16 16" {...P} {...p}><path d="M1 8h3l2-5 3 10 2-5h4" /></svg>,
  plus: (p) => <svg width="14" height="14" viewBox="0 0 16 16" {...P} {...p}><path d="M8 2v12M2 8h12" /></svg>,
  menu: (p) => <svg width="16" height="16" viewBox="0 0 16 16" {...P} {...p}><path d="M2 4h12M2 8h12M2 12h12" /></svg>,
  x: (p) => <svg width="14" height="14" viewBox="0 0 16 16" {...P} {...p}><path d="M3 3l10 10M13 3 3 13" /></svg>,
  theme: (p) => <svg width="16" height="16" viewBox="0 0 16 16" {...P} {...p}><circle cx="8" cy="8" r="5.5" /><path d="M8 2.5v11" /><path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" /></svg>,
};

export function Wordmark({ size }) {
  return (
    <span className="word" style={size ? { fontSize: size } : undefined}>
      <span className="mark" />nexus
    </span>
  );
}

export function Modal({ title, onClose, children }) {
  const ref = useRef();
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    ref.current?.querySelector("input,button")?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} ref={ref}>
        <h4>{title}</h4>
        {children}
      </div>
    </div>
  );
}

// Dependency-free sparkline.
export function Spark({ values, height = 32, color = "var(--accent)", min = 0, className }) {
  const W = 200;
  if (!values.length) return <svg className={className} viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" />;
  const max = Math.max(...values, min + 1);
  const lo = Math.min(...values, min);
  const step = W / Math.max(1, values.length - 1);
  const pts = values.map((v, i) => `${(i * step).toFixed(1)},${(height - 2 - ((v - lo) / (max - lo || 1)) * (height - 4)).toFixed(1)}`);
  return (
    <svg className={className} viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" aria-hidden="true">
      <polyline points={pts.join(" ")} fill="none" stroke={color} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export const slotColor = (slot) => `var(--a${slot})`;
