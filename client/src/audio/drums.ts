/**
 * Drum kit — fully synthesized, no sample files needed for the MVP. Each drum
 * is a short noise/oscillator burst shaped by envelopes and filters, triggered
 * at an exact AudioContext time. MIDI-ish note numbers map to kit pieces:
 *   36 = kick, 38 = snare, 42 = closed hat, 46 = open hat, 39 = clap, 49 = crash.
 *
 * Swapping in real samples later means replacing `trigger` with a
 * buffer-source playback against preloaded AudioBuffers — the call sites and
 * automation plumbing stay identical.
 */

import type { TriggerParams } from './voices.js';

type KitPiece = 'kick' | 'snare' | 'hat' | 'openhat' | 'clap' | 'crash' | 'rimshot' | 'hightom' | 'lowtom' | 'ride';

const NOTE_MAP: Record<number, KitPiece> = {
  36: 'kick',
  38: 'snare',
  39: 'clap',
  40: 'rimshot',
  42: 'hat',
  45: 'lowtom',
  46: 'openhat',
  48: 'hightom',
  49: 'crash',
  51: 'ride',
};

export class DrumKit {
  private noiseBuffer: AudioBuffer;

  constructor(private ctx: BaseAudioContext, private out: GainNode) {
    // One shared second of white noise, re-used by every percussive trigger.
    this.noiseBuffer = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const data = this.noiseBuffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  }

  trigger(note: number, time: number, velocity: number, params: TriggerParams): void {
    const piece = NOTE_MAP[note] ?? 'hat';
    const gainMul = params.gain ?? 1;
    switch (piece) {
      case 'kick': this.kick(time, velocity * gainMul, params); break;
      case 'snare': this.snare(time, velocity * gainMul); break;
      case 'clap': this.clap(time, velocity * gainMul); break;
      case 'rimshot': this.rimshot(time, velocity * gainMul); break;
      case 'hat': this.hat(time, velocity * gainMul, false); break;
      case 'openhat': this.hat(time, velocity * gainMul, true); break;
      case 'lowtom': this.tom(time, velocity * gainMul, 120); break;
      case 'hightom': this.tom(time, velocity * gainMul, 200); break;
      case 'crash': this.crash(time, velocity * gainMul); break;
      case 'ride': this.ride(time, velocity * gainMul); break;
    }
  }

  private kick(time: number, vel: number, params: TriggerParams): void {
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();
    // Pitch drop from ~150Hz to ~45Hz gives the thump.
    osc.frequency.setValueAtTime(150, time);
    osc.frequency.exponentialRampToValueAtTime(45, time + 0.12);
    amp.gain.setValueAtTime(vel, time);
    amp.gain.exponentialRampToValueAtTime(0.001, time + 0.3);
    osc.connect(amp).connect(this.out);
    osc.start(time);
    osc.stop(time + 0.35);
    osc.onended = () => { osc.disconnect(); amp.disconnect(); };
    // Pitch automation nudges the drop endpoint for experimental effects.
    if (params.pitch !== undefined) {
      osc.frequency.linearRampToValueAtTime(45 + params.pitch * 20, time + 0.12);
    }
  }

  private snare(time: number, vel: number): void {
    const ctx = this.ctx;
    // Noise burst through a bandpass + tonal body oscillator.
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;
    const noiseFilter = ctx.createBiquadFilter();
    noiseFilter.type = 'bandpass';
    noiseFilter.frequency.value = 1800;
    noiseFilter.Q.value = 0.8;
    const noiseAmp = ctx.createGain();
    noiseAmp.gain.setValueAtTime(vel * 0.7, time);
    noiseAmp.gain.exponentialRampToValueAtTime(0.001, time + 0.18);

    const body = ctx.createOscillator();
    body.type = 'triangle';
    body.frequency.value = 180;
    const bodyAmp = ctx.createGain();
    bodyAmp.gain.setValueAtTime(vel * 0.5, time);
    bodyAmp.gain.exponentialRampToValueAtTime(0.001, time + 0.1);

    noise.connect(noiseFilter).connect(noiseAmp).connect(this.out);
    body.connect(bodyAmp).connect(this.out);
    noise.start(time);
    noise.stop(time + 0.2);
    body.start(time);
    body.stop(time + 0.12);
    noise.onended = () => { noise.disconnect(); noiseFilter.disconnect(); noiseAmp.disconnect(); };
    body.onended = () => { body.disconnect(); bodyAmp.disconnect(); };
  }

  private clap(time: number, vel: number): void {
    // Three quick noise bursts stacked into one "clap".
    for (let i = 0; i < 3; i++) {
      const t = time + i * 0.02;
      const noise = this.ctx.createBufferSource();
      noise.buffer = this.noiseBuffer;
      const filter = this.ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = 1200;
      filter.Q.value = 1.5;
      const amp = this.ctx.createGain();
      amp.gain.setValueAtTime(vel * (i === 2 ? 0.6 : 0.3), t);
      amp.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
      noise.connect(filter).connect(amp).connect(this.out);
      noise.start(t);
      noise.stop(t + 0.15);
      noise.onended = () => { noise.disconnect(); filter.disconnect(); amp.disconnect(); };
    }
  }

  private hat(time: number, vel: number, open: boolean): void {
    const ctx = this.ctx;
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;
    // Highpass makes it read as a hat rather than a hiss.
    const filter = ctx.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.value = 7000;
    const amp = ctx.createGain();
    const decay = open ? 0.4 : 0.05;
    amp.gain.setValueAtTime(vel * 0.4, time);
    amp.gain.exponentialRampToValueAtTime(0.001, time + decay);
    noise.connect(filter).connect(amp).connect(this.out);
    noise.start(time);
    noise.stop(time + decay + 0.05);
    noise.onended = () => { noise.disconnect(); filter.disconnect(); amp.disconnect(); };
  }

  private crash(time: number, vel: number): void {
    const ctx = this.ctx;
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.value = 5000;
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(vel * 0.5, time);
    amp.gain.exponentialRampToValueAtTime(0.001, time + 1.2);
    noise.connect(filter).connect(amp).connect(this.out);
    noise.start(time);
    noise.stop(time + 1.3);
    noise.onended = () => { noise.disconnect(); filter.disconnect(); amp.disconnect(); };
  }

  private rimshot(time: number, vel: number): void {
    // Short, sharp click — bandpassed noise burst with a tonal ping.
    const ctx = this.ctx;
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 2500;
    filter.Q.value = 3;
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(vel * 0.6, time);
    amp.gain.exponentialRampToValueAtTime(0.001, time + 0.04);

    // Add a quick tonal ping for the "rim" character.
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = 800;
    const oscAmp = ctx.createGain();
    oscAmp.gain.setValueAtTime(vel * 0.3, time);
    oscAmp.gain.exponentialRampToValueAtTime(0.001, time + 0.03);

    noise.connect(filter).connect(amp).connect(this.out);
    osc.connect(oscAmp).connect(this.out);
    noise.start(time);
    noise.stop(time + 0.05);
    osc.start(time);
    osc.stop(time + 0.04);
    noise.onended = () => { noise.disconnect(); filter.disconnect(); amp.disconnect(); };
    osc.onended = () => { osc.disconnect(); oscAmp.disconnect(); };
  }

  private tom(time: number, vel: number, baseFreq: number): void {
    // Tuned drum with pitch drop — sine oscillator with frequency sweep.
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    osc.frequency.setValueAtTime(baseFreq * 1.5, time);
    osc.frequency.exponentialRampToValueAtTime(baseFreq, time + 0.15);

    const amp = ctx.createGain();
    amp.gain.setValueAtTime(vel * 0.7, time);
    amp.gain.exponentialRampToValueAtTime(0.001, time + 0.25);

    // Add a touch of noise for the beater attack.
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;
    const noiseFilter = ctx.createBiquadFilter();
    noiseFilter.type = 'bandpass';
    noiseFilter.frequency.value = baseFreq * 2;
    const noiseAmp = ctx.createGain();
    noiseAmp.gain.setValueAtTime(vel * 0.15, time);
    noiseAmp.gain.exponentialRampToValueAtTime(0.001, time + 0.03);

    osc.connect(amp).connect(this.out);
    noise.connect(noiseFilter).connect(noiseAmp).connect(this.out);
    osc.start(time);
    osc.stop(time + 0.3);
    noise.start(time);
    noise.stop(time + 0.05);
    osc.onended = () => { osc.disconnect(); amp.disconnect(); };
    noise.onended = () => { noise.disconnect(); noiseFilter.disconnect(); noiseAmp.disconnect(); };
  }

  private ride(time: number, vel: number): void {
    // Shimmering cymbal — layered noise with bandpass and long decay.
    const ctx = this.ctx;
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;

    // Two bandpass filters for a metallic shimmer.
    const filter1 = ctx.createBiquadFilter();
    filter1.type = 'bandpass';
    filter1.frequency.value = 6000;
    filter1.Q.value = 2;

    const filter2 = ctx.createBiquadFilter();
    filter2.type = 'bandpass';
    filter2.frequency.value = 9000;
    filter2.Q.value = 1.5;

    const amp = ctx.createGain();
    amp.gain.setValueAtTime(vel * 0.35, time);
    amp.gain.exponentialRampToValueAtTime(0.001, time + 0.8);

    noise.connect(filter1).connect(filter2).connect(amp).connect(this.out);
    noise.start(time);
    noise.stop(time + 0.9);
    noise.onended = () => { noise.disconnect(); filter1.disconnect(); filter2.disconnect(); amp.disconnect(); };
  }
}