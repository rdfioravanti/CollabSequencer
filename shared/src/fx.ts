/**
 * The effect registry — the single place that knows what effects exist.
 *
 * An effect is a pure data definition: an id, a display name, and a list of
 * numeric parameters with bounds and defaults. Everything else derives from it:
 *
 *  - the server validates `track.fx` instances against these definitions,
 *  - load-time normalization clamps params into range,
 *  - the client UI renders one control per parameter automatically,
 *  - the engine builds the audio graph for each instance.
 *
 * Adding a new effect (delay, distortion, chorus, …) means adding one entry
 * here plus its audio implementation in `client/src/audio/fx.ts`. No protocol,
 * model, or UI changes — the rack is data-driven end to end.
 */

/** One numeric parameter of an effect: bounds + default, used for validation and UI. */
export interface FxParamDef {
  key: string;
  label: string;
  min: number;
  max: number;
  /** Default applied when the instance is created. */
  def: number;
  /** Optional unit suffix for display (e.g. 's', '%'). */
  unit?: string;
}

/** A registered effect type. Pure data — no audio, no React. */
export interface FxDef {
  /** Registry key stored on `FxInstance.type`. Stable once shipped. */
  id: string;
  /** Display name in the UI. */
  name: string;
  /** One-line description shown under the name in the rack. */
  description: string;
  params: FxParamDef[];
}

/**
 * The built-in effects. Order here is irrelevant — racks store their own order.
 *
 * `reverb` is a send: the dry signal passes through untouched and the wet path
 * runs through a convolution reverb. `wet` 0 = dry only, 1 = fully wetted.
 */
export const FX_DEFS: readonly FxDef[] = [
  {
    id: 'reverb',
    name: 'Reverb',
    description: 'Convolution reverb send. Amount blends dry/wet; Decay sets the tail length.',
    params: [
      { key: 'wet', label: 'Amount', min: 0, max: 1, def: 0.3 },
      { key: 'decay', label: 'Decay', min: 0.2, max: 6, def: 1.8, unit: 's' },
    ],
  },
];

/** Look up a registered effect by id. */
export function getFxDef(id: string): FxDef | undefined {
  return FX_DEFS.find((d) => d.id === id);
}

/** Build a param map of defaults for an effect type — what a new instance starts with. */
export function defaultFxParams(type: string): Record<string, number> {
  const def = getFxDef(type);
  const out: Record<string, number> = {};
  if (!def) return out;
  for (const p of def.params) out[p.key] = p.def;
  return out;
}

/**
 * Validate an instance's params against its registered definition. Returns null
 * when acceptable, otherwise the error message. Unknown effect types are
 * rejected — a client can't invent effects the engine doesn't know how to build.
 */
export function validateFxParams(type: string, params: Record<string, number>): string | null {
  const def = getFxDef(type);
  if (!def) return `Unknown effect type '${type}'`;
  if (!params || typeof params !== 'object') return 'Missing params';
  for (const p of def.params) {
    const v = params[p.key];
    if (typeof v !== 'number' || !(v >= p.min && v <= p.max)) {
      return `Param '${p.key}' (${v}) out of range [${p.min}, ${p.max}]`;
    }
  }
  // Reject extra keys: they'd be silently ignored by the engine, which is exactly
  // the kind of drift this registry exists to prevent.
  for (const key of Object.keys(params)) {
    if (!def.params.some((p) => p.key === key)) return `Unknown param '${key}' for effect '${type}'`;
  }
  return null;
}

/**
 * Clamp an instance's params into range, filling in defaults for anything missing.
 * Load-time normalization only — live edits are validated (rejected), not clamped,
 * so a buggy client hears about it instead of silently getting a different sound.
 */
export function clampFxParams(type: string, params: Record<string, number>): Record<string, number> {
  const def = getFxDef(type);
  const out: Record<string, number> = {};
  if (!def) return out;
  for (const p of def.params) {
    const v = Number(params?.[p.key]);
    out[p.key] = Number.isFinite(v) ? Math.min(p.max, Math.max(p.min, v)) : p.def;
  }
  return out;
}