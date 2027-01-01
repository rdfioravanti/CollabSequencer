/**
 * Audio implementations of the effects registered in shared/src/fx.ts.
 *
 * Each effect is a factory that builds its audio graph and returns an
 * EffectInstance handle. The engine chains instances per track; adding a new
 * effect means registering it in shared/src/fx.ts AND adding its factory here —
 * no engine or protocol changes needed.
 *
 * Effects are send-based: the dry signal passes through untouched, and the wet
 * path runs through the effect's processing. This matches how hardware outboard
 * gear works (dry/wet blend on a single unit) and keeps the engine simple.
 */

/** Handle to a live effect instance in the audio graph. */
export interface EffectInstance {
  /** Registry key this instance was built from (see shared/src/fx.ts). */
  readonly type: string;
  /** Input node — connect upstream signal here. */
  getInput(): GainNode;
  /** Output nodes — connect these downstream (next effect or master). */
  getOutputs(): GainNode[];
  /** Update one parameter. Called on every knob drag / peer update. */
  setParam(key: string, value: number): void;
  /** Disconnect and release all resources. Called when the track is removed or the rack changes. */
  dispose(): void;
}

/**
 * Generate a reverb impulse response procedurally: white noise shaped by an
 * exponential decay envelope. No sample files needed — same philosophy as the
 * synthesized drums and piano. Stereo (two independent noise channels) for width.
 */
function makeImpulseResponse(ctx: BaseAudioContext, decaySec: number): AudioBuffer {
  const length = Math.max(1, Math.floor(ctx.sampleRate * decaySec));
  const buf = ctx.createBuffer(2, length, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = buf.getChannelData(ch);
    for (let i = 0; i < length; i++) {
      // Exponential decay: amplitude falls to ~0.001 at the end of the window.
      const envelope = Math.pow(1 - i / length, 2.5);
      data[i] = (Math.random() * 2 - 1) * envelope;
    }
  }
  return buf;
}

/**
 * Convolution reverb send. The dry signal passes through untouched; the wet path
 * runs through a convolver with a procedurally generated impulse response.
 *
 * Impulse responses are cached at 0.1s decay granularity so dragging the decay
 * knob doesn't regenerate per frame. IR swaps only happen when the send is silent
 * (wet gain = 0) to avoid clicks from mid-playout buffer changes.
 */
class ReverbEffect implements EffectInstance {
  readonly type = 'reverb';
  private input: GainNode;
  private dry: GainNode;
  private wet: GainNode;
  private convolver: ConvolverNode;
  private params: Record<string, number>;
  private irCache = new Map<number, AudioBuffer>();

  constructor(ctx: BaseAudioContext, initialParams: Record<string, number>) {
    this.params = { ...initialParams };
    this.input = ctx.createGain();
    this.dry = ctx.createGain();
    this.wet = ctx.createGain();
    this.convolver = ctx.createConvolver();

    // Wet starts at the configured level; dry always passes through.
    this.wet.gain.value = this.params['wet'] ?? 0.3;

    // Split: input → dry (straight through) + input → convolver → wet.
    this.input.connect(this.dry);
    this.input.connect(this.convolver);
    this.convolver.connect(this.wet);

    // Load the initial IR if wet > 0.
    if (this.wet.gain.value > 0) {
      const ir = this.getImpulseResponse(this.params['decay'] ?? 1.8, true);
      if (ir) this.convolver.buffer = ir;
    }
  }

  getInput(): GainNode {
    return this.input;
  }

  getOutputs(): GainNode[] {
    return [this.dry, this.wet];
  }

  setParam(key: string, value: number): void {
    if (key === 'wet') {
      const wasSilent = this.wet.gain.value === 0;
      this.wet.gain.value = value;
      // Send just came up from silence: safe to swap in a new IR now.
      if (wasSilent && value > 0) {
        const ir = this.getImpulseResponse(this.params['decay'] ?? 1.8, true);
        if (ir) this.convolver.buffer = ir;
      }
    } else if (key === 'decay') {
      this.params[key] = value;
      // If wet is currently silent, regenerate the IR now so it's ready when needed.
      if (this.wet.gain.value === 0) {
        const ir = this.getImpulseResponse(value, true);
        if (ir) this.convolver.buffer = ir;
      }
    }
  }

  /** Cached impulse response for a decay length. Regenerated only when needed. */
  private getImpulseResponse(decaySec: number, forceRegenerate: boolean): AudioBuffer | null {
    const key = Math.round(decaySec * 10) / 10; // 0.1s granularity — inaudible difference, bounded cache
    if (!forceRegenerate && this.irCache.has(key)) {
      return this.irCache.get(key)!;
    }
    const buffer = makeImpulseResponse(this.convolver.context, key);
    this.irCache.set(key, buffer);
    return buffer;
  }

  dispose(): void {
    this.input.disconnect();
    this.dry.disconnect();
    this.wet.disconnect();
    this.convolver.disconnect();
    this.irCache.clear();
  }
}

/** Factory registry: maps effect type ids to their audio implementations. */
type EffectFactory = (ctx: BaseAudioContext, params: Record<string, number>) => EffectInstance;

const FX_FACTORS: Record<string, EffectFactory> = {
  reverb: (ctx, params) => new ReverbEffect(ctx, params),
};

/** Build an effect instance for a given type. Returns null if the type is unknown. */
export function createEffectInstance(
  ctx: BaseAudioContext,
  type: string,
  params: Record<string, number>,
): EffectInstance | null {
  const factory = FX_FACTORS[type];
  return factory ? factory(ctx, params) : null;
}