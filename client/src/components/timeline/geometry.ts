/**
 * Shared timeline geometry — one source of truth for step-to-pixel conversion.
 *
 * The timeline has three layout regions that must agree:
 *  - the grid header (bar numbers above the lanes)
 *  - the track lanes (note spans, pitch rows)
 *  - overlays (playhead, remote cursors, loop brace, locators)
 *
 * Previously each computed offsets independently with inconsistent conventions
 * (stepWidth+3 in the header CSS gap vs stepWidth+1 everywhere else, and the
 * 10px .step-grid padding omitted from some overlays). This module centralizes
 * the constants so they can't drift apart again.
 */

/** Width of the track-label column (fixed, not sticky horizontally). */
export const LABEL_WIDTH = 140;

/** Padding inside .step-grid (see styles.css `.step-grid { padding: 10px }`). */
export const GRID_PADDING = 10;

/** Gap between step columns in the grid header CSS (`gap: 3px` → change to 1). */
export const STEP_GAP = 1;

/**
 * Convert a step index to an x-offset within the scrollable content area,
 * measured from the left edge of .step-grid's padding box.
 *
 * The first step cell starts at LABEL_WIDTH + GRID_PADDING (the label column
 * plus the grid's own padding). Each subsequent step adds STEP_GAP.
 */
export function stepToX(step: number, stepWidth: number): number {
  return LABEL_WIDTH + GRID_PADDING + step * (stepWidth + STEP_GAP);
}

/**
 * Convert a clientX (viewport coordinates) to a step index, given the grid
 * element's bounding rect and current scroll position.
 */
export function xToStep(clientX: number, gridRect: DOMRect, scrollLeft: number, stepWidth: number, steps: number): number {
  const contentX = clientX - gridRect.left + scrollLeft;
  const step = Math.floor((contentX - LABEL_WIDTH - GRID_PADDING) / (stepWidth + STEP_GAP));
  return Math.max(0, Math.min(steps - 1, step));
}

/**
 * Compute the width in pixels of a span covering `len` steps.
 * Adjacent steps are contiguous (no 1px seam) — the old formula subtracted 1
 * from the total, leaving gaps at every internal boundary.
 */
export function spanWidth(len: number, stepWidth: number): number {
  // Each step occupies (stepWidth + STEP_GAP). A span of `len` steps covers
  // len * stepWidth + (len - 1) * STEP_GAP pixels — contiguous by construction.
  return len * stepWidth + (len - 1) * STEP_GAP;
}