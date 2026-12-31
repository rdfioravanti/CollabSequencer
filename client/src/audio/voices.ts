/**
 * Synth voices: sub, lead, pluck. Each voice is a small graph built per-trigger
 * (oscillator -> filter -> gain envelope -> master). Per-trigger graphs are the
 * standard Web Audio pattern — nodes are cheap and GC'd after they finish, so
 * there's no voice-stealing logic to get wrong in an MVP.
 *
 * Automation params arrive normalized 0..1 and are mapped here:
 *   cutoff -> log-scale lowpass frequency (80..8000 Hz)
 *   pitch  -> semitone offset (-12..+12)
 *   gain   -> linear amplitude multiplier
 */

import type { SynthVoice as VoiceName } from '@collab/shared';

export interface TriggerParams {
  cutoff?: number; // 0..1 normalized
  pitch?: number; // 0..1 normalized (mapped to -12..+12 semitones)
  gain?: number; // 0..1
}

interface VoiceSpec {
  type: OscillatorType;
  /** Base filter cutoff in Hz when no automation is present. */
  baseCutoff: number;
  /** Envelope times in seconds: attack, decay, sustain level, release. */
  env: { a: number; d: number; s: number; r: number };
  /** Second oscillator detune in cents for width (0 = single osc). */
  detune?: number;
}

const SPECS: Record<VoiceName, VoiceSpec> = {
  sub: {
    type: 'sine',
    baseCutoff: 400,
    env: { a: 0.005, d: 0.1, s: 0.7, r: 0.15 },
  },
  lead: {
    type: 'sawtooth',
    baseCutoff: 2400,
    env: { a: 0.01, d: 0.15, s: 0.5, r: 0.25 },
    detune: 7,
  },
  pluck: {
    type: 'triangle',
    baseCutoff: 3200,
    env: { a: 0.002, d: 0.18, s: 0.0, r: 0.1 },
  },
  pad: {
    type: 'sawtooth',
    baseCutoff: 1800,
    env: { a: 0.3, d: 0.4, s: 0.6, r: 0.8 },
    detune: 12,
  },
  bass: {
    type: 'square',
    baseCutoff: 600,
    env: { a: 0.005, d: 0.12, s: 0.8, r: 0.1 },
  },
  arp: {
    type: 'sawtooth',
    baseCutoff: 3600,
    env: { a: 0.005, d: 0.08, s: 0.3, r: 0.12 },
    detune: 5,
  },
};

function midiToHz(note: number): number {
  return 440 * Math.pow(2, (note - 69) / 12);
}

export class SynthVoice {
  constructor(
    private ctx: BaseAudioContext,
    private out: GainNode,
    private name: VoiceName,
  ) {}

  /** Fire one note at an exact AudioContext time. */
  trigger(note: number, time: number, velocity: number, params: TriggerParams): void {
    const spec = SPECS[this.name];
    const ctx = this.ctx;

    const osc = ctx.createOscillator();
    osc.type = spec.type;
    const semitoneOffset = params.pitch !== undefined ? (params.pitch * 24 - 12) : 0;
    osc.frequency.value = midiToHz(note + semitoneOffset);

    let osc2: OscillatorNode | null = null;
    if (spec.detune) {
      osc2 = ctx.createOscillator();
      osc2.type = spec.type;
      osc2.frequency.value = midiToHz(note + semitoneOffset);
      osc2.detune.value = spec.detune;
    }

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    // Log-map the normalized cutoff into the audible range.
    const cutoffNorm = params.cutoff ?? 0.6;
    const cutoffHz = spec.baseCutoff * Math.pow(8000 / spec.baseCutoff, cutoffNorm);
    filter.frequency.setValueAtTime(cutoffHz, time);
    // Quick filter sweep on attack for pluck character.
    if (this.name === 'pluck') {
      filter.frequency.exponentialRampToValueAtTime(Math.max(80, cutoffHz * 0.3), time + spec.env.d + spec.env.a);
    }

    const amp = ctx.createGain();
    const peak = velocity * (params.gain ?? 1) * 0.5;
    const { a, d, s, r } = spec.env;
    amp.gain.setValueAtTime(0, time);
    amp.gain.linearRampToValueAtTime(peak, time + a);
    amp.gain.linearRampToValueAtTime(peak * s, time + a + d);
    amp.gain.linearRampToValueAtTime(0, time + a + d + r);

    osc.connect(filter);
    osc2?.connect(filter);
    filter.connect(amp);
    amp.connect(this.out);

    const stopAt = time + a + d + r + 0.05;
    osc.start(time);
    osc.stop(stopAt);
    osc2?.start(time);
    osc2?.stop(stopAt);

    // Let GC reclaim the graph once it's done.
    osc.onended = () => {
      osc.disconnect();
      osc2?.disconnect();
      filter.disconnect();
      amp.disconnect();
    };
  }

  dispose(): void {
    // Per-trigger graphs clean themselves up; nothing persistent to tear down.
  }
}