/**
 * SwingEditor — per-measure swing controls for a selected measure.
 *
 * Shows a single slider for the currently selected measure, allowing users to
 * set different swing amounts per bar. Falls back to global transport.swing
 * when no per-measure value is set.
 */

import { useCallback } from 'react';
import type { Pattern } from '@collab/shared';

interface SwingEditorProps {
  pattern: Pattern;
  selectedMeasureIndex: number | null;
  globalSwing: number;
  onSwingChange: (measureIndex: number, swing: number) => void;
  onResetToGlobal: () => void;
}

export function SwingEditor({ pattern, selectedMeasureIndex, globalSwing, onSwingChange, onResetToGlobal }: SwingEditorProps) {
  // Get swing value for the selected measure, falling back to global if not set.
  const getMeasureSwing = useCallback((measureIndex: number): number => {
    if (pattern.swingPerMeasure && measureIndex < pattern.swingPerMeasure.length) {
      return pattern.swingPerMeasure[measureIndex]!;
    }
    return globalSwing;
  }, [pattern.swingPerMeasure, globalSwing]);

  const hasCustomSwing = pattern.swingPerMeasure && pattern.swingPerMeasure.some(s => s !== undefined);

  if (selectedMeasureIndex === null) {
    return (
      <div className="swing-editor">
        <div className="swing-editor-header">
          <span className="swing-editor-title">Per-Measure Swing</span>
        </div>
        <p className="swing-editor-hint">
          Enable "Swing Edit" mode and click a step to edit that measure's swing.
        </p>
      </div>
    );
  }

  const swing = getMeasureSwing(selectedMeasureIndex);
  const isCustom = pattern.swingPerMeasure?.[selectedMeasureIndex] !== undefined;

  return (
    <div className="swing-editor">
      <div className="swing-editor-header">
        <span className="swing-editor-title">Measure {selectedMeasureIndex + 1} Swing</span>
        {isCustom && (
          <button onClick={onResetToGlobal} className="btn-reset-swing">
            Reset to Global ({Math.round(globalSwing * 100)}%)
          </button>
        )}
      </div>

      <div className="swing-measure-row single">
        <label className="swing-measure-label">
          Swing Amount
        </label>
        <input
          type="range"
          min={0}
          max={100}
          value={Math.round(swing * 100)}
          onChange={(e) => onSwingChange(selectedMeasureIndex, Number(e.target.value) / 100)}
          className="swing-measure-slider"
        />
        <span className="swing-measure-value">
          {Math.round(swing * 100)}%
          {isCustom && <span className="custom-badge">*</span>}
        </span>
      </div>

      {!hasCustomSwing && (
        <p className="swing-editor-hint">
          Using global swing. Drag the slider to customize this measure.
        </p>
      )}
    </div>
  );
}