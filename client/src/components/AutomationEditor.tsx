/**
 * AutomationEditor — per-track parameter lanes drawn on a canvas.
 *
 * Render-isolation strategy for high-frequency drags:
 *  - The canvas is drawn imperatively from lane points; dragging updates a
 *    local ref and redraws the canvas directly (no React state per mousemove).
 *  - Mutations are throttled to ~15/sec while dragging and sent on release,
 *    so a drag doesn't flood the network or re-render the grid.
 *  - The component re-renders only when the *selected* track/lane changes.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { AutomationLane, AutomationParam, SnapResolution, Track } from '@collab/shared';
import { sampleAutomation } from '@collab/shared';

const PARAM_LABELS: Record<AutomationParam, string> = {
  cutoff: 'Filter Cutoff',
  pitch: 'Pitch',
  gain: 'Gain',
};

const SNAP_RESOLUTIONS: { value: SnapResolution; label: string }[] = [
  { value: 'quarter', label: 'Quarter (1/4)' },
  { value: '8th', label: 'Eighth (1/8)' },
  { value: '16th', label: 'Sixteenth (1/16)' },
];

interface AutomationEditorProps {
  track: Track;
  steps: number;
  onSetLane: (trackId: string, lane: AutomationLane) => void;
  onUpdateSettings?: (trackId: string, settings: Track['automationSettings']) => void;
}

export function AutomationEditor({ track, steps, onSetLane, onUpdateSettings }: AutomationEditorProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [param, setParam] = useState<AutomationParam>('cutoff');
  const dragRef = useRef<{ laneId: string; points: { step: number; value: number }[] } | null>(null);
  const lastSendRef = useRef(0);

  // Get or initialize automation settings for this track.
  const settings = track.automationSettings ?? { enabled: true, resolution: '16th' as SnapResolution };

  const lane = track.automation.find((l) => l.param === param);

  /** Snap a step value according to current settings. */
  const snapStep = useCallback((step: number): number => {
    if (!settings.enabled || settings.resolution === 'off') {
      return step; // Free-form, no snapping.
    }

    let interval = 1;
    if (settings.resolution === 'quarter') interval = 4;
    else if (settings.resolution === '8th') interval = 2;
    // '16th' uses default interval of 1.

    return Math.round(step / interval) * interval;
  }, [settings]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Grid lines based on snap resolution.
    ctx.strokeStyle = '#2a2a35';
    ctx.lineWidth = 1;

    let gridInterval = 4; // Default: quarter notes (every 4 steps).
    if (settings.enabled && settings.resolution !== 'off') {
      if (settings.resolution === '8th') gridInterval = 2;
      else if (settings.resolution === '16th') gridInterval = 1;
    }

    for (let i = 0; i <= steps; i += gridInterval) {
      const x = (i / steps) * w;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }

    // Draw all lanes of this track, highlighted lane in accent color.
    for (const l of track.automation) {
      const isActive = l.param === param;
      ctx.strokeStyle = isActive ? '#60a5fa' : '#3f3f52';
      ctx.lineWidth = isActive ? 2 : 1;
      ctx.beginPath();
      // Sample densely so sparse points render as a smooth curve.
      const samples = Math.max(steps, 64);
      for (let i = 0; i <= samples; i++) {
        const step = (i / samples) * (steps - 1);
        const value = sampleAutomation(l, step);
        const x = (step / (steps - 1)) * w;
        const y = h - value * (h - 8) - 4;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // Control points as dots on the active lane.
      if (isActive) {
        ctx.fillStyle = '#93c5fd';
        for (const p of l.points) {
          const x = (p.step / (steps - 1)) * w;
          const y = h - p.value * (h - 8) - 4;
          ctx.beginPath();
          ctx.arc(x, y, 3, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
  }, [track.automation, param, steps]);

  useEffect(() => {
    draw();
  }, [draw]);

  // Redraw when the canvas resizes (panel layout changes).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ro = new ResizeObserver(() => {
      canvas.width = canvas.clientWidth * devicePixelRatio;
      canvas.height = canvas.clientHeight * devicePixelRatio;
      draw();
    });
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [draw]);

  /** Convert a pointer event to {step, value} in lane space, with snapping applied. */
  const pointFromEvent = (e: React.PointerEvent): { step: number; value: number } | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;

    // Calculate raw step position, then apply snapping.
    const rawStep = x * (steps - 1);
    const snappedStep = snapStep(rawStep);

    return {
      step: Math.max(0, Math.min(steps - 1, snappedStep)),
      value: Math.min(1, Math.max(0, 1 - y)),
    };
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    const pt = pointFromEvent(e);
    if (!pt) return;
    (e.target as Element).setPointerCapture(e.pointerId);

    // Start (or extend) the lane for the current param.
    const points = lane ? [...lane.points] : [];
    dragRef.current = { laneId: lane?.id ?? `lane-${track.id}-${param}`, points };
    points.push(pt);
    points.sort((a, b) => a.step - b.step);
    dragRef.current.points = points;
    draw();
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    const pt = pointFromEvent(e);
    if (!pt) return;

    // Move the nearest existing point, or append a new one.
    let nearestIdx = -1;
    let nearestDist = Infinity;
    drag.points.forEach((p, i) => {
      const d = Math.abs(p.step - pt.step);
      if (d < nearestDist) {
        nearestDist = d;
        nearestIdx = i;
      }
    });
    if (nearestIdx >= 0 && nearestDist <= 2) {
      drag.points[nearestIdx] = { step: pt.step, value: pt.value };
    } else {
      drag.points.push(pt);
      drag.points.sort((a, b) => a.step - b.step);
    }
    draw();

    // Throttled network send while dragging (~15/sec).
    const now = performance.now();
    if (now - lastSendRef.current > 66) {
      lastSendRef.current = now;
      onSetLane(track.id, { id: drag.laneId, param, points: [...drag.points] });
    }
  };

  const handlePointerUp = () => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    // Final send on release so the server has the exact final curve.
    onSetLane(track.id, { id: drag.laneId, param, points: [...drag.points] });
  };

  const clearLane = () => {
    onSetLane(track.id, { id: lane?.id ?? `lane-${track.id}-${param}`, param, points: [] });
  };

  return (
    <div className="automation-editor">
      <div className="automation-controls">
        <span className="automation-title">{PARAM_LABELS[param]}</span>
        <select value={param} onChange={(e) => setParam(e.target.value as AutomationParam)}>
          {(Object.keys(PARAM_LABELS) as AutomationParam[]).map((p) => (
            <option key={p} value={p}>{PARAM_LABELS[p]}</option>
          ))}
        </select>

        {/* Snap controls */}
        <label className="snap-toggle">
          <input
            type="checkbox"
            checked={settings.enabled}
            onChange={(e) => {
              const newSettings = { ...settings, enabled: e.target.checked };
              onUpdateSettings?.(track.id, newSettings);
            }}
          />
          Snap
        </label>

        {settings.enabled && settings.resolution !== 'off' && (
          <select
            value={settings.resolution}
            onChange={(e) => {
              const newSettings = { ...settings, resolution: e.target.value as SnapResolution };
              onUpdateSettings?.(track.id, newSettings);
            }}
            className="snap-resolution-select"
          >
            {SNAP_RESOLUTIONS.map((r) => (
              <option key={r.value} value={r.value}>{r.label}</option>
            ))}
          </select>
        )}

        <button onClick={clearLane} disabled={!lane || lane.points.length === 0}>Clear</button>
      </div>
      <canvas
        ref={canvasRef}
        className="automation-canvas"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      />
    </div>
  );
}