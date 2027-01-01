/**
 * Mixer — per-track volume/mute overview in one window.
 *
 * One column per track: name, mute toggle, volume slider, and a compact list
 * of the track's FX instances with their first param (usually Amount/wet)
 * editable inline. Purely presentational — all mutations go through callbacks
 * from App, same pattern as every other component.
 */

import type { Track } from '@collab/shared';
import { getFxDef } from '@collab/shared';

interface MixerProps {
  tracks: Track[];
  onSetTrackMeta: (trackId: string, patch: { muted?: boolean; solo?: boolean; volume?: number }) => void;
  onFxChange: (trackId: string, fx: import('@collab/shared').TrackFx) => void;
}

export function Mixer({ tracks, onSetTrackMeta, onFxChange }: MixerProps) {
  if (tracks.length === 0) {
    return <div className="mixer-empty">No tracks yet.</div>;
  }

  return (
    <div className="mixer">
      {tracks.map((track) => (
        <div key={track.id} className="mixer-channel">
          <div className="mixer-channel-header">
            <span className="mixer-channel-name" title={track.name}>{track.name}</span>
            <label className="mixer-mute" title="Mute">
              <input
                type="checkbox"
                checked={track.muted}
                onChange={(e) => onSetTrackMeta(track.id, { muted: e.target.checked })}
              />
              M
            </label>
            <label className="mixer-solo" title="Solo">
              <input
                type="checkbox"
                checked={track.solo ?? false}
                onChange={(e) => onSetTrackMeta(track.id, { solo: e.target.checked })}
              />
              S
            </label>
          </div>

          <label className="mixer-vol">
            <span className="fx-label">
              Vol
              <span className="fx-value">{Math.round(track.volume * 100)}%</span>
            </span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={track.volume}
              onChange={(e) => onSetTrackMeta(track.id, { volume: Number(e.target.value) })}
            />
          </label>

          {track.fx && track.fx.instances.length > 0 && (
            <div className="mixer-fx-list">
              {track.fx.instances.map((inst) => {
                const def = getFxDef(inst.type);
                if (!def) return null;
                // Edit the first param inline (Amount for reverb, etc.).
                const firstParam = def.params[0];
                if (!firstParam) return null;
                const value = inst.params[firstParam.key] ?? firstParam.def;
                return (
                  <label key={inst.id} className="mixer-fx-row" title={`${def.name} — ${firstParam.label}`}>
                    <span className="fx-label">
                      {def.name}
                      <span className="fx-value">
                        {firstParam.unit === 's' ? `${value.toFixed(1)}s` : `${Math.round(value * 100)}%`}
                      </span>
                    </span>
                    <input
                      type="range"
                      min={firstParam.min}
                      max={firstParam.max}
                      step={firstParam.max <= 1 ? 0.01 : 0.1}
                      value={value}
                      onChange={(e) => {
                        const next = {
                          instances: track.fx!.instances.map((i) =>
                            i.id === inst.id ? { ...i, params: { ...i.params, [firstParam.key]: Number(e.target.value) } } : i,
                          ),
                        };
                        onFxChange(track.id, next);
                      }}
                    />
                  </label>
                );
              })}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}