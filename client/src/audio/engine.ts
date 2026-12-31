/**
 * SequencerEngine — the Web Audio brain of the app. Deliberately framework-free:
 * no React imports, no DOM, no component lifecycle. It owns the AudioContext,
 * runs a lookahead scheduler against AudioContext.currentTime, and exposes an
 * event emitter so the UI can subscribe to playhead moves without re-rendering
 * on every tick.
 *
 * Design rules this file encodes:
 *  - Scheduling happens in a setInterval "tick" that looks ~100ms ahead and
 *    queues precise AudioContext-time events. React state ticks never schedule
 *    audio, so UI re-renders can't cause jitter.
 *  - The playhead position is derived from (anchorTime, anchorPosition, bpm),
 *    not accumulated per-tick error — drift-free across long sessions and
 *    across peers (see sync.ts for the peer alignment strategy).
 *  - Autoplay unlock: `unlock()` must be called from a user gesture; until
 *    then the context is suspended and nothing plays.
 */

import type { Pattern, Track, TransportState } from '@collab/shared';
import { getStepNotes, noteLen, sampleAutomation, totalSteps } from '@collab/shared';
import { SynthVoice } from './voices.js';
import { DrumKit } from './drums.js';
import { PianoVoice } from './piano.js';

export interface EngineEvents {
  /** Fired on the scheduler's UI clock — safe to setState from here. */
  playhead: { step: number; time: number };
  statechange: undefined;
}

type Listener<K extends keyof EngineEvents> = (payload: EngineEvents[K]) => void;

export class SequencerEngine {
  readonly ctx: AudioContext;
  private master: GainNode;
  private voices = new Map<string, SynthVoice>(); // trackId -> voice instance
  private pianos = new Map<string, PianoVoice>(); // trackId -> piano voice instance
  private drums: DrumKit;

  private pattern: Pattern | null = null;
  private transport: TransportState = { playing: false, bpm: 120, position: 0, anchoredAt: 0 };

  // Lookahead scheduler state (Chris Wilson's "A Tale of Two Clocks" pattern).
  private timerId: number | null = null;
  private nextStepTime = 0; // AudioContext time of the next step to schedule
  private nextStepIndex = 0; // grid step index of that event
  private readonly lookaheadMs = 25; // how often the tick runs
  private readonly scheduleAheadSec = 0.12; // how far ahead we queue audio

  // Playhead alignment: position at anchorTime, plus bpm to extrapolate.
  private anchorCtxTime = 0;
  private anchorPosition = 0;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private listeners = new Map<keyof EngineEvents, Set<(payload: any) => void>>();

  constructor() {
    // Created lazily-suspended so construction never trips autoplay policies;
    // unlock() resumes it from a user gesture.
    this.ctx = new AudioContext();
    this.master = this.ctx.createGain();
    this.master.gain.value = 0.8;
    this.master.connect(this.ctx.destination);
    this.drums = new DrumKit(this.ctx, this.master);
  }

  // ------------------------------------------------------------------ events

  on<K extends keyof EngineEvents>(event: K, fn: Listener<K>): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    set.add(fn as (payload: any) => void);
    return () => { set?.delete(fn as (payload: any) => void); };
  }

  private emit<K extends keyof EngineEvents>(event: K, payload: EngineEvents[K]): void {
    this.listeners.get(event)?.forEach((fn) => fn(payload));
  }

  // ---------------------------------------------------------------- lifecycle

  /** Call from a click/keydown handler. Returns true once audio is unlocked. */
  async unlock(): Promise<boolean> {
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    return this.ctx.state === 'running';
  }

  get unlocked(): boolean {
    return this.ctx.state === 'running';
  }

  setPattern(pattern: Pattern): void {
    this.pattern = pattern;
    // Rebuild voices when the track list changes shape.
    const ids = new Set(pattern.tracks.map((t) => t.id));
    for (const [id, voice] of this.voices) {
      if (!ids.has(id)) {
        voice.dispose();
        this.voices.delete(id);
      }
    }
    for (const track of pattern.tracks) {
      if (track.kind === 'synth' && !this.voices.has(track.id)) {
        this.voices.set(track.id, new SynthVoice(this.ctx, this.master, track.voice));
      }
      if (track.kind === 'piano' && !this.pianos.has(track.id)) {
        this.pianos.set(track.id, new PianoVoice(this.ctx, this.master));
      }
    }
    // Dispose piano voices whose tracks are gone or no longer piano.
    for (const [id, piano] of this.pianos) {
      const track = pattern.tracks.find((t) => t.id === id);
      if (!track || track.kind !== 'piano') {
        piano.dispose();
        this.pianos.delete(id);
      }
    }
  }

  setTransport(transport: TransportState): void {
    const wasPlaying = this.transport.playing;
    this.transport = transport;

    if (transport.playing && !wasPlaying) {
      // Start from the announced position, anchored at "now".
      this.anchorCtxTime = this.ctx.currentTime;
      this.anchorPosition = transport.position;
      this.nextStepIndex = Math.floor(transport.position);
      this.nextStepTime = this.ctx.currentTime + 0.05;
      this.startScheduler();
    } else if (!transport.playing && wasPlaying) {
      this.stopScheduler();
    } else if (transport.playing && transport.position !== this.anchorPosition) {
      // Seek while playing: re-anchor.
      this.anchorCtxTime = this.ctx.currentTime;
      this.anchorPosition = transport.position;
      this.nextStepIndex = Math.floor(transport.position);
      this.nextStepTime = this.ctx.currentTime + 0.05;
    }
    this.emit('statechange', undefined);
  }

  getTransport(): TransportState {
    return { ...this.transport };
  }

  // -------------------------------------------------------------- scheduler

  private startScheduler(): void {
    if (this.timerId !== null) return;
    this.timerId = window.setInterval(() => this.tick(), this.lookaheadMs);
    this.tick();
  }

  private stopScheduler(): void {
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  /** Current grid position extrapolated from the anchor — drift-free. */
  currentStep(): number {
    if (!this.transport.playing) return this.transport.position;
    const elapsed = this.ctx.currentTime - this.anchorCtxTime;
    // Each grid step is a 16th or 32nd note depending on pattern resolution.
    // At 16 steps/bar: 4 steps per beat (16th notes).
    // At 32 steps/bar: 8 steps per beat (32nd notes).
    const stepsPerBeat = this.pattern ? this.pattern.stepsPerBar / 4 : 4;
    const stepsPerSec = (this.transport.bpm / 60) * stepsPerBeat;
    return this.anchorPosition + elapsed * stepsPerSec;
  }

  private tick(): void {
    if (!this.pattern || !this.transport.playing) return;
    const steps = totalSteps(this.pattern);
    // Step duration depends on resolution: 16th notes at 16 steps/bar, 32nd at 32.
    const secPerStep = 60 / this.transport.bpm / (this.pattern.stepsPerBar / 4);

    // Queue every step that falls inside the lookahead window.
    while (this.nextStepTime < this.ctx.currentTime + this.scheduleAheadSec) {
      const stepIndex = ((this.nextStepIndex % steps) + steps) % steps;

      this.scheduleStep(stepIndex, this.nextStepTime);
      this.nextStepIndex++;
      this.nextStepTime += secPerStep;
    }

    // Emit the playhead for UI highlight — quantized to the *audible* step so
    // the visual never runs ahead of what you hear.
    const audibleStep = Math.floor(this.currentStep());
    this.emit('playhead', { step: ((audibleStep % steps) + steps) % steps, time: this.ctx.currentTime });
  }

  /** Schedule all active tracks for one grid step at an exact AudioContext time. */
  private scheduleStep(step: number, time: number): void {
    const pattern = this.pattern!;
    // Same per-step duration the scheduler clock advances by — notes hold for
    // (len - 1) of these past their start step.
    const secPerStep = 60 / this.transport.bpm / (pattern.stepsPerBar / 4);
    for (const track of pattern.tracks) {
      if (track.muted || !track.steps[step]) continue;
      const velocity = track.velocities[step] ?? 0.8;

      // Sample automation lanes at this step for live parameter modulation.
      const params = this.sampleParams(track, step);

      if (track.kind === 'piano') {
        // Only notes that *start* here. A note spanning four steps must fire once,
        // not on every step it covers — the mirror lights all of them for the UI.
        const notes = getStepNotes(track, step);
        if (notes.length === 0) continue;
        const piano = this.pianos.get(track.id);
        for (const n of notes) {
          // Hold past this step's boundary so the note rings for its full length.
          const holdSec = (noteLen(n) - 1) * secPerStep;
          piano?.trigger(n.note, time, n.velocity * track.volume, params, holdSec);
        }
      } else if (track.kind === 'drum') {
        this.drums.trigger(track.note, time, velocity * track.volume, params);
      } else {
        const voice = this.voices.get(track.id);
        voice?.trigger(track.note, time, velocity * track.volume, params);
      }
    }
  }

  private sampleParams(track: Track, step: number): Record<string, number> {
    const out: Record<string, number> = {};
    for (const lane of track.automation) {
      if (lane.points.length === 0) continue;
      out[lane.param] = sampleAutomation(lane, step);
    }
    return out;
  }

  // ------------------------------------------------------------------- export

  /**
   * Render the pattern to a WAV blob by playing it through an OfflineAudioContext.
   * MVP path for "export/bounce": deterministic, no realtime capture needed.
   */
  async renderWav(bars?: number): Promise<Blob> {
    const pattern = this.pattern;
    if (!pattern) throw new Error('No pattern loaded');
    const useBars = bars ?? pattern.bars;
    const steps = useBars * pattern.stepsPerBar;
    const secPerStep = 60 / this.transport.bpm / (pattern.stepsPerBar / 4);
    const duration = steps * secPerStep + 1.5; // tail for releases

    const off = new OfflineAudioContext(2, Math.ceil(44100 * duration), 44100);
    const master = off.createGain();
    master.gain.value = 0.8;
    master.connect(off.destination);

    // Re-instantiate voices against the offline context (they hold ctx refs).
    const offlineDrums = new DrumKit(off, master);
    const offlineVoices = new Map<string, SynthVoice>();
    const offlinePianos = new Map<string, PianoVoice>();
    for (const track of pattern.tracks) {
      if (track.kind === 'synth') {
        offlineVoices.set(track.id, new SynthVoice(off, master, track.voice));
      }
      if (track.kind === 'piano') {
        offlinePianos.set(track.id, new PianoVoice(off, master));
      }
    }

    for (let step = 0; step < steps; step++) {
      const time = step * secPerStep;
      for (const track of pattern.tracks) {
        if (track.muted || !track.steps[step]) continue;
        const velocity = track.velocities[step] ?? 0.8;
        const params: Record<string, number> = {};
        for (const lane of track.automation) {
          if (lane.points.length > 0) params[lane.param] = sampleAutomation(lane, step);
        }
        if (track.kind === 'piano') {
          // Note *starts* only — see scheduleStep() for why this matters.
          const notes = getStepNotes(track, step);
          if (notes.length === 0) continue;
          const piano = offlinePianos.get(track.id);
          for (const n of notes) {
            const holdSec = (noteLen(n) - 1) * secPerStep;
            piano?.trigger(n.note, time, n.velocity * track.volume, params, holdSec);
          }
        } else if (track.kind === 'drum') {
          offlineDrums.trigger(track.note, time, velocity * track.volume, params);
        } else {
          offlineVoices.get(track.id)?.trigger(track.note, time, velocity * track.volume, params);
        }
      }
    }

    const rendered = await off.startRendering();
    return audioBufferToWav(rendered);
  }

  /** Preview a note immediately (for piano roll clicks outside the scheduler). */
  previewNote(trackId: string, note: number, velocity = 0.8, steps = 1): void {
    const track = this.pattern?.tracks.find((t) => t.id === trackId);
    if (!track || track.kind !== 'piano') return;
    let piano = this.pianos.get(trackId);
    if (!piano) {
      piano = new PianoVoice(this.ctx, this.master);
      this.pianos.set(trackId, piano);
    }
    // Preview at the note's real length so a long note sounds like itself.
    const secPerStep = 60 / this.transport.bpm / ((this.pattern?.stepsPerBar ?? 16) / 4);
    const holdSec = (Math.max(1, steps) - 1) * secPerStep;
    piano.trigger(note, this.ctx.currentTime + 0.01, velocity * track.volume, {}, holdSec);
  }

  dispose(): void {
    this.stopScheduler();
    for (const voice of this.voices.values()) voice.dispose();
    for (const piano of this.pianos.values()) piano.dispose();
    void this.ctx.close();
  }
}

// --------------------------------------------------------------------------
// WAV encoding (16-bit PCM, standard RIFF header)
// --------------------------------------------------------------------------

function audioBufferToWav(buffer: AudioBuffer): Blob {
  const numCh = buffer.numberOfChannels;
  const len = buffer.length;
  const sampleRate = buffer.sampleRate;
  const bytesPerSample = 2;
  const blockAlign = numCh * bytesPerSample;
  const dataSize = len * blockAlign;
  const ab = new ArrayBuffer(44 + dataSize);
  const view = new DataView(ab);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numCh, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  // Interleave channels.
  const channels: Float32Array[] = [];
  for (let c = 0; c < numCh; c++) channels.push(buffer.getChannelData(c));
  let offset = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < numCh; c++) {
      const s = Math.max(-1, Math.min(1, channels[c]![i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }

  return new Blob([ab], { type: 'audio/wav' });
}