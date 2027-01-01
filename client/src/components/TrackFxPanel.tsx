/**
 * TrackFxPanel — per-track effects rack.
 *
 * Data-driven: reads the registered effect definitions from shared/src/fx.ts and
 * renders one control per parameter automatically. Adding a new effect type means
 * registering it there — this panel needs no changes.
 *
 * The panel is deliberately dumb — it reads `track.fx` and calls `onFxChange` with
 * the full next config; all state lives in RoomState and syncs through the
 * `track.fx` protocol message like every other mutation.
 *
 * Knob drags send on every change (same as the volume slider): each send is a
 * tiny frame, the server applies last-write-wins, and peers hear the sweep live.
 */

import type { Track, TrackFx } from '@collab/shared';
import { FX_DEFS, defaultFxParams, getFxDef, newFxInstanceId } from '@collab/shared';

interface TrackFxPanelProps {
  track: Track;
  onFxChange: (trackId: string, fx: TrackFx) => void;
}

export function TrackFxPanel({ track, onFxChange }: TrackFxPanelProps) {
  const instances = track.fx?.instances ?? [];

  const addEffect = (type: string) => {
    const id = newFxInstanceId();
    const params = defaultFxParams(type);
    const next: TrackFx = { instances: [...instances, { id, type, params }] };
    onFxChange(track.id, next);
  };

  const removeEffect = (instanceId: string) => {
    const next: TrackFx = { instances: instances.filter((inst) => inst.id !== instanceId) };
    onFxChange(track.id, next);
  };

  const setParam = (instanceId: string, key: string, value: number) => {
    const next: TrackFx = {
      instances: instances.map((inst) =>
        inst.id === instanceId ? { ...inst, params: { ...inst.params, [key]: value } } : inst,
      ),
    };
    onFxChange(track.id, next);
  };

  return (
    <div className="fx-panel">
      <div className="fx-header">FX Rack</div>

      {instances.length === 0 && (
        <div className="fx-empty">No effects. Add one below.</div>
      )}

      {instances.map((inst) => {
        const def = getFxDef(inst.type);
        if (!def) return null; // unknown type — shouldn't happen (server validates), but be safe
        return (
          <div key={inst.id} className="fx-instance">
            <div className="fx-instance-header">
              <span className="fx-instance-name">{def.name}</span>
              <button className="fx-remove" onClick={() => removeEffect(inst.id)} title="Remove effect">
                ×
              </button>
            </div>
            {def.params.map((param) => (
              <label key={param.key} className="fx-row fx-knob">
                <span className="fx-label">
                  {param.label}
                  <span className="fx-value">
                    {param.unit === 's'
                      ? `${inst.params[param.key].toFixed(1)}s`
                      : param.max <= 1
                        ? `${Math.round(inst.params[param.key] * 100)}%`
                        : inst.params[param.key].toFixed(2)}
                  </span>
                </span>
                <input
                  type="range"
                  min={param.min}
                  max={param.max}
                  step={param.max <= 1 ? 0.01 : 0.1}
                  value={inst.params[param.key]}
                  onChange={(e) => setParam(inst.id, param.key, Number(e.target.value))}
                />
              </label>
            ))}
          </div>
        );
      })}

      <div className="fx-add">
        <select
          value=""
          onChange={(e) => {
            if (e.target.value) addEffect(e.target.value);
          }}
        >
          <option value="">Add effect…</option>
          {FX_DEFS.map((def) => (
            <option key={def.id} value={def.id}>
              {def.name}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}