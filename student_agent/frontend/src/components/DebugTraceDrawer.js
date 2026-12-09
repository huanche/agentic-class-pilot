"use client";
import { useState } from "react";
export default function DebugTraceDrawer({ enabled, traces = [] }) {
  const [open, setOpen] = useState(false);
  if (!enabled) return null;
  return <details className="debug-trace-drawer" open={open} onToggle={e => setOpen(e.currentTarget.open)}><summary>开发调试轨迹</summary>{traces.map((trace, i) => <div key={i} className="debug-trace"><b>{trace.kind}</b> {trace.toolName || ""} {trace.durationMs != null && `(${trace.durationMs}ms)`}<pre>{typeof trace.payload === "string" ? trace.payload : JSON.stringify(trace.payload, null, 2)}</pre></div>)}</details>;
}
