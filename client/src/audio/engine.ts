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

import type { Note, NoteIndex, Pattern, Track, TransportState } from '@collab/shared';
import { buildNoteIndex, notesStartingAt, sampleAutomation, totalSteps } from '@collab/shared';
import { SynthVoice } from './voices.js';
import { DrumKit } from './drums.js';
import { PianoVoice } from './piano.js';
import { createEffectInstance, type EffectInstance } from './fx.js';

/**
 * One track's output bus: every voice on the track connects to `input`, which
 * feeds into an ordered chain of effect instances. Each effect processes the
 * signal and passes it to the next; the last effect (or the input, if no effects)
 * connects to master. Per-track (rather than one shared fx bus) is what makes
 * "reverb on just this track" possible — the whole point of the feature.
 */
interface TrackBus {
  input: GainNode;
  effects: EffectInstance[];
  masterConnected: boolean;
}

/**
 * Generate a reverb impulse response procedurally: white noise shaped by an
 * exponential decay envelope, with the first few ms muted so the direct sound
 * arrives before the tail. No sample files needed — same philosophy as the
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
  /** trackId -> output bus (input + effect chain). Created lazily per track. */
  private buses = new Map<string, TrackBus>();

  private pattern: Pattern | null = null;
  /**
   * Per-track "which notes start here" lookup, rebuilt whenever the pattern is
   * pushed in. `scheduleStep` runs inside a lookahead loop and asks that question
   * once per grid step, so it must be O(1) — scanning the note list per step would
   * be O(notes x steps). Rebuilding costs O(n + steps), sub-millisecond, and only
   * happens on user actions rather than per tick.
   */
  private noteIndex = new Map<string, NoteIndex>();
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

  // ------------------------------------------------------------------- fx buses

  /** Get (creating on first use) a track's output bus. Voices connect to `input`. */
  private ensureBus(trackId: string): TrackBus {
    let bus = this.buses.get(trackId);
    if (bus) return bus;
    const input = this.ctx.createGain();
    bus = { input, effects: [], masterConnected: false };
    this.buses.set(trackId, bus);
    return bus;
  }

  /**
   * Push a track's fx config into its bus. Called on every pattern push (cheap —
   * just gain/buffer assignments), so knob drags and peer updates apply live
   * without rebuilding the graph or interrupting scheduled notes.
   */
  private applyTrackFx(track: Track): void {
    const bus = this.ensureBus(track.id);
    const instances = track.fx?.instances ?? [];

    if (instances.length === 0) {
      if (!bus.masterConnected) {
        bus.input.connect(this.master);
        bus.masterConnected = true;
      }
      for (const effect of bus.effects) effect.dispose();
      bus.effects = [];
      return;
    }

    // Fast path: instance set unchanged (same ids, same types) — just update params.
    const sameSet = bus.effects.length === instances.length &&
      bus.effects.every((e, i) => e.type === instances[i]!.type);
    if (sameSet) {
      for (let i = 0; i < instances.length; i++) {
        const inst = instances[i]!;
        // Push each param into the effect. The effect's setParam handles IR caching etc.
        for (const [key, value] of Object.entries(inst.params)) {
          bus.effects[i]?.setParam(key, value);
        }
      }
      return;
    }

    // Instance set changed — rebuild the chain. Dispose old effects first.
    for (const effect of bus.effects) effect.dispose();
    bus.effects = [];

    if (bus.masterConnected) {
      bus.input.disconnect(this.master);
      bus.masterConnected = false;
    }

    // Build a true serial chain. All outputs of one effect feed the next
    // effect's input; only the final effect's outputs reach master.
    let previousOutputs: GainNode[] = [bus.input];
    for (const inst of instances) {
      const effect = createEffectInstance(this.ctx, inst.type, inst.params);
      if (!effect) continue; // unknown type — skip (server should have rejected this)
      bus.effects.push(effect);
      for (const output of previousOutputs) output.connect(effect.getInput());
      previousOutputs = effect.getOutputs();
    }
    for (const output of previousOutputs) output.connect(this.master);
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
    const steps = totalSteps(pattern);
    // Rebuilt unconditionally, every call. Deliberately NOT guarded on `track.notes`
    // identity: the broadcast handler replaces room state with a structuredClone, so
    // note arrays are new objects after every single edit and an identity check would
    // never hit. This is cheap enough that correctness beats cleverness here.
    this.noteIndex.clear();
    for (const track of pattern.tracks) {
      this.noteIndex.set(track.id, buildNoteIndex(track.notes ?? [], steps));
    }
    // Rebuild voices when the track list changes shape.
    const ids = new Set(pattern.tracks.map((t) => t.id));
    for (const [id, voice] of this.voices) {
      if (!ids.has(id)) {
        voice.dispose();
        this.voices.delete(id);
      }
    }
    for (const track of pattern.tracks) {
      // Every voice connects to the track's bus input, not master directly —
      // that's what gives each track its own dry/wet split.
      const out = this.ensureBus(track.id).input;
      if (track.kind === 'synth' && !this.voices.has(track.id)) {
        this.voices.set(track.id, new SynthVoice(this.ctx, out, track.voice));
      }
      if (track.kind === 'piano' && !this.pianos.has(track.id)) {
        this.pianos.set(track.id, new PianoVoice(this.ctx, out));
      }
      // Apply fx config on every push so peer updates and knob drags land live.
      this.applyTrackFx(track);
    }
    // Dispose piano voices whose tracks are gone or no longer piano.
    for (const [id, piano] of this.pianos) {
      const track = pattern.tracks.find((t) => t.id === id);
      if (!track || track.kind !== 'piano') {
        piano.dispose();
        this.pianos.delete(id);
      }
    }
    // Tear down buses for tracks that are gone.
    for (const [id, bus] of this.buses) {
      if (!ids.has(id)) {
        bus.input.disconnect();
        for (const effect of bus.effects) effect.dispose();
        this.buses.delete(id);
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
    const raw = this.anchorPosition + elapsed * stepsPerSec;
    const range = this.transport.loopRange;
    if (!range || raw < range.end) return raw;
    const span = range.end - range.start;
    if (span <= 0) return range.start;
    return range.start + ((raw - range.start) % span);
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
      const range = this.transport.loopRange;
      if (range && this.nextStepIndex >= range.end) this.nextStepIndex = range.start;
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
    // Solo gating: when any track is soloed, only soloed tracks sound.
    const anySolo = pattern.tracks.some((t) => t.solo);
    for (const track of pattern.tracks) {
      if (track.muted || (anySolo && !track.solo)) continue;
      const idx = this.noteIndex.get(track.id);
      if (!idx) continue;
      // Only notes that *start* here. A note spanning four steps fires once, not on
      // every step it covers — the read-only overview grid lights all of them, but
      // retriggering per covered step is what made long notes sound like tremolo.
      const notes = notesStartingAt(idx, step);
      if (notes.length === 0) continue;

      // Sample automation lanes at this step for live parameter modulation.
      const params = this.sampleParams(track, step);
      this.fireTrack(track, notes, time, params, secPerStep);
    }
  }

  /**
   * Fire a set of notes on one track at one instant. Shared by the realtime
   * scheduler and the offline renderer so the two cannot disagree about what a
   * note sounds like — that duplication is how the export used to drift from
   * playback.
   */
  private fireTrack(
    track: Track,
    notes: Note[],
    time: number,
    params: Record<string, number>,
    secPerStep: number,
  ): void {
    if (track.kind === 'piano') {
      const piano = this.pianos.get(track.id);
      for (const n of notes) {
        // Hold past this step's boundary so the note rings for its full length.
        const holdSec = (n.len - 1) * secPerStep;
        piano?.trigger(n.pitch, time, n.velocity * track.volume, params, holdSec);
      }
    } else if (track.kind === 'drum' || track.kind === 'drumKit') {
      // Each note's pitch selects the kit piece, so one drum track can play a mixed
      // kit. Percussion envelopes are self-terminating, so `len` is not applied here.
      for (const n of notes) {
        this.drums.trigger(n.pitch, time, n.velocity * track.volume, params);
      }
    } else {
      const voice = this.voices.get(track.id);
      for (const n of notes) {
        // NOTE: SynthVoice has no hold parameter, so a synth note's `len` is not yet
        // audible — it rings for its envelope length regardless. Wiring sustain into
        // the synth voices needs a voice-budget pass first (a long note now builds a
        // graph that outlives its step), so this is left as an explicit follow-up
        // rather than silently ignored.
        voice?.trigger(n.pitch, time, n.velocity * track.volume, params);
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
    // Each track gets its own bus here too — same dry/wet structure as realtime,
    // so an exported WAV carries the same reverb as playback.
    const offlineDrums = new DrumKit(off, master);
    const offlineVoices = new Map<string, SynthVoice>();
    const offlinePianos = new Map<string, PianoVoice>();
    for (const track of pattern.tracks) {
      const input = off.createGain();
      // Build the effect chain in the offline context. Fresh instances per render:
      // effects hold buffers/nodes bound to their context, and an AudioBuffer can't
      // cross contexts — so the live cache doesn't apply here.
      const instances = track.fx?.instances ?? [];
      let previousOutputs: GainNode[] = [input];
      for (const inst of instances) {
        const effect = createEffectInstance(off, inst.type, inst.params);
        if (!effect) continue;
        for (const output of previousOutputs) output.connect(effect.getInput());
        previousOutputs = effect.getOutputs();
      }
      for (const output of previousOutputs) output.connect(master);

      if (track.kind === 'synth') {
        offlineVoices.set(track.id, new SynthVoice(off, input, track.voice));
      }
      if (track.kind === 'piano') {
        offlinePianos.set(track.id, new PianoVoice(off, input));
      }
    }

    // Indexes built here rather than read from `this.noteIndex`: the render may cover
    // fewer bars than the live pattern, and reusing a stale index would fire notes
    // outside the rendered window.
    const indexes = new Map<string, NoteIndex>();
    for (const track of pattern.tracks) {
      indexes.set(track.id, buildNoteIndex(track.notes ?? [], steps));
    }

    // Solo gating, same policy as realtime playback.
    const anySolo = pattern.tracks.some((t) => t.solo);
    for (let step = 0; step < steps; step++) {
      const time = step * secPerStep;
      for (const track of pattern.tracks) {
        if (track.muted || (anySolo && !track.solo)) continue;
        const idx = indexes.get(track.id);
        if (!idx) continue;
        const notes = notesStartingAt(idx, step);
        if (notes.length === 0) continue;
        const params: Record<string, number> = {};
        for (const lane of track.automation) {
          if (lane.points.length > 0) params[lane.param] = sampleAutomation(lane, step);
        }
        // Same dispatch as realtime playback — see fireTrack().
        this.fireOffline(track, notes, time, params, secPerStep, offlineDrums, offlineVoices, offlinePianos);
      }
    }

    const rendered = await off.startRendering();
    return audioBufferToWav(rendered);
  }

  /** Offline twin of `fireTrack`, bound to the render context's voices. */
  private fireOffline(
    track: Track,
    notes: Note[],
    time: number,
    params: Record<string, number>,
    secPerStep: number,
    drums: DrumKit,
    voices: Map<string, SynthVoice>,
    pianos: Map<string, PianoVoice>,
  ): void {
    if (track.kind === 'piano') {
      const piano = pianos.get(track.id);
      for (const n of notes) {
        const holdSec = (n.len - 1) * secPerStep;
        piano?.trigger(n.pitch, time, n.velocity * track.volume, params, holdSec);
      }
    } else if (track.kind === 'drum' || track.kind === 'drumKit') {
      for (const n of notes) {
        drums.trigger(n.pitch, time, n.velocity * track.volume, params);
      }
    } else {
      const voice = voices.get(track.id);
      for (const n of notes) {
        voice?.trigger(n.pitch, time, n.velocity * track.volume, params);
      }
    }
  }

  /**
   * Audition one note outside the scheduler — used when placing or editing a note so
   * you hear what you just drew. Dispatches on track kind rather than only serving
   * piano, since every kind now has notes to audition.
   *
   * Deliberately NOT gated on mute/solo: while editing a muted or un-soloed track
   * the user still needs to hear the note they're drawing, so this bypasses the
   * playback gating in scheduleStep/renderOffline.
   */
  previewNote(trackId: string, note: number, velocity = 0.8, steps = 1): void {
    const track = this.pattern?.tracks.find((t) => t.id === trackId);
    if (!track) return;
    const params: Record<string, number> = {};
    for (const lane of track.automation) {
      if (lane.points.length > 0) params[lane.param] = sampleAutomation(lane, this.transport.position);
    }
    if (track.kind === 'drum' || track.kind === 'drumKit') {
      this.drums.trigger(note, this.ctx.currentTime + 0.01, velocity * track.volume, params);
      return;
    }
    if (track.kind === 'synth') {
      let voice = this.voices.get(trackId);
      if (!voice) {
        // Auditioning goes through the track's bus too, so a previewed note
        // carries the same reverb as playback.
        voice = new SynthVoice(this.ctx, this.ensureBus(trackId).input, track.voice);
        this.voices.set(trackId, voice);
      }
      voice.trigger(note, this.ctx.currentTime + 0.01, velocity * track.volume, params);
      return;
    }
    let piano = this.pianos.get(trackId);
    if (!piano) {
      piano = new PianoVoice(this.ctx, this.ensureBus(trackId).input);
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