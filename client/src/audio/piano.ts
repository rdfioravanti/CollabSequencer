/**
 * Piano voice — fully synthesized, no samples (matching the project's philosophy).
 * Each note is a per-trigger graph: 3–4 sine/triangle oscillators at harmonic
 * ratios with slight inharmonicity, a fast attack, and an exponential decay whose
 * duration scales inversely with pitch (bass notes ring ~2s, top notes ~0.3s).
 * A quiet noise-burst "hammer" transient adds attack definition.
 */

import type { TriggerParams } from './voices.js';

function midiToHz(note: number): number {
  return 440 * Math.pow(2, (note - 69) / 12);
}

export class PianoVoice {
  private noiseBuffer: AudioBuffer;

  constructor(private ctx: BaseAudioContext, private out: GainNode) {
    // One shared second of white noise for hammer transients.
    this.noiseBuffer = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const data = this.noiseBuffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  }

  /**
   * Fire one note at an exact AudioContext time.
   *
   * `holdSec` is how long the note should be *held* before it starts releasing
   * (0 = no hold). Without it the note rings out on its natural pitch-scaled
   * decay, which is what a one-step note wants; a note dragged to span four
   * steps passes its duration so it sustains instead of dying early.
   */
  trigger(note: number, time: number, velocity: number, params: TriggerParams, holdSec = 0): void {
    const ctx = this.ctx;
    const freq = midiToHz(note);
    const gainMul = params.gain ?? 1;
    const vel = velocity * gainMul;

    // Decay duration scales inversely with pitch: bass ~2s, top ~0.3s.
    const decay = Math.max(0.3, 2.0 * Math.pow(2, -(note - 21) / 87 * 2.5));
    // Release tail after the hold ends — short enough to stay rhythmic.
    const release = 0.12;
    const held = holdSec > 0;
    // Total time the graph is alive: either the natural decay, or the hold plus
    // the release, whichever the caller asked for.
    const life = held ? Math.max(holdSec, 0) + release : decay;

    // Harmonic ratios with slight inharmonicity for realism.
    const harmonics = [
      { ratio: 1, amp: 1.0 },
      { ratio: 2.01, amp: 0.4 },
      { ratio: 3.02, amp: 0.2 },
      { ratio: 4.04, amp: 0.1 },
    ];

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    // Brighter for higher notes, darker for bass.
    const cutoff = Math.min(8000, Math.max(800, freq * 8));
    filter.frequency.setValueAtTime(cutoff, time);
    // Sweep the cutoff over whatever lifetime this note actually has.
    filter.frequency.exponentialRampToValueAtTime(Math.max(200, cutoff * 0.3), time + life * 0.5);

    const amp = ctx.createGain();
    const peak = vel * 0.4;
    amp.gain.setValueAtTime(0, time);
    amp.gain.linearRampToValueAtTime(peak, time + 0.005); // fast attack
    if (held) {
      // Sustain at peak until the hold ends, then release to silence.
      amp.gain.setValueAtTime(peak, time + holdSec);
      amp.gain.exponentialRampToValueAtTime(0.001, time + holdSec + release);
    } else {
      amp.gain.exponentialRampToValueAtTime(0.001, time + decay);
    }

    const oscs: OscillatorNode[] = [];
    for (const h of harmonics) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = freq * h.ratio;
      // Slight detune on fundamental for warmth.
      if (h.ratio === 1) osc.detune.value = 3;
      const hAmp = ctx.createGain();
      hAmp.gain.value = h.amp;
      osc.connect(hAmp);
      hAmp.connect(filter);
      osc.start(time);
      osc.stop(time + life + 0.05);
      oscs.push(osc);
    }

    // Hammer transient: quiet noise burst for attack definition.
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;
    const noiseFilter = ctx.createBiquadFilter();
    noiseFilter.type = 'highpass';
    noiseFilter.frequency.value = 2000;
    const noiseAmp = ctx.createGain();
    noiseAmp.gain.setValueAtTime(vel * 0.15, time);
    noiseAmp.gain.exponentialRampToValueAtTime(0.001, time + 0.03);
    noise.connect(noiseFilter);
    noiseFilter.connect(noiseAmp);
    noiseAmp.connect(this.out);
    noise.start(time);
    noise.stop(time + 0.05);

    filter.connect(amp);
    amp.connect(this.out);

    // Let GC reclaim the graph once it's done.
    oscs[0]!.onended = () => {
      for (const o of oscs) o.disconnect();
      filter.disconnect();
      amp.disconnect();
      noise.disconnect();
      noiseFilter.disconnect();
      noiseAmp.disconnect();
    };
  }

  dispose(): void {
    // Per-trigger graphs clean themselves up; nothing persistent to tear down.
  }
}