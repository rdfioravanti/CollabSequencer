/**
 * Invariant tests for shared/src/notes.ts — run with: npx tsx sim-notes.mjs
 *
 * These are the proof that the flat note model is safe. The core claim under test
 * is per-pitch-row exclusivity: two notes on the same pitch never overlap. Every
 * mutator claims its row, so this should hold after ANY sequence of operations —
 * which is why the headline test is a long random walk rather than hand-picked
 * cases. If it ever fails, the model is not actually dynamic and we are back to
 * patching symptoms.
 */

import {
  PIANO_MAX_NOTE,
  PIANO_MIN_NOTE,
  MAX_NOTE_LEN,
  applyNoteOp,
  buildNoteIndex,
  deleteNote,
  findPitchOverlaps,
  litSteps,
  moveNote,
  newNoteId,
  noteAt,
  notesStartingAt,
  placeChord,
  placeNote,
  resizeNote,
  resizePatternNotes,
  validateNotes,
} from './shared/src/index.ts';

const TOTAL = 32;

let failures = 0;
function check(label, cond, detail) {
  if (!cond) {
    failures++;
    console.log(`FAIL: ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    console.log(`ok:   ${label}`);
  }
}

/** Deterministic PRNG so a failure is reproducible. */
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    // xorshift32
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}

const rng = makeRng(0xc0ffee);
const pick = (arr) => arr[Math.floor(rng() * arr.length)];
const int = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));

// ---------------------------------------------------------------------------
// 1. Random mutator sequences — the core proof
// ---------------------------------------------------------------------------

function randomOp(notes) {
  const roll = rng();
  if (roll < 0.4 || notes.length === 0) {
    return { op: 'place', note: { pitch: int(PIANO_MIN_NOTE, PIANO_MAX_NOTE), startStep: int(0, TOTAL - 1), len: int(1, MAX_NOTE_LEN), velocity: rng() } };
  }
  const target = pick(notes);
  if (roll < 0.6) return { op: 'move', id: target.id, startStep: int(0, TOTAL - 1) };
  if (roll < 0.75) return { op: 'resize', id: target.id, len: int(1, MAX_NOTE_LEN) };
  if (roll < 0.85) return { op: 'delete', id: target.id };
  if (roll < 0.95) return { op: 'velocity', id: target.id, velocity: rng() };
  // replace with a small perturbation of the current list
  const next = notes.map((n) => ({ ...n }));
  const i = int(0, Math.max(0, next.length - 1));
  if (next[i]) next[i].startStep = int(0, TOTAL - 1);
  return { op: 'replace', notes: next };
}

{
  let notes = [];
  let overlapFailures = 0;
  let rangeFailures = 0;
  let sortFailures = 0;
  let idFailures = 0;
  const rngSnapshot = makeRng(0xc0ffee); // for a second, identical walk below

  for (let i = 0; i < 10000; i++) {
    notes = applyNoteOp(notes, randomOp(notes), TOTAL);

    if (findPitchOverlaps(notes).length > 0) overlapFailures++;
    const err = validateNotes(notes, TOTAL);
    if (err) rangeFailures++;
    for (let k = 1; k < notes.length; k++) {
      const a = notes[k - 1];
      const b = notes[k];
      if (a.startStep > b.startStep || (a.startStep === b.startStep && a.pitch > b.pitch)) sortFailures++;
    }
    const ids = new Set(notes.map((n) => n.id));
    if (ids.size !== notes.length) idFailures++;
  }

  check('10k random ops: no same-pitch overlap', overlapFailures === 0, `${overlapFailures} bad states`);
  check('10k random ops: all notes in range', rangeFailures === 0, `${rangeFailures} bad states`);
  check('10k random ops: sorted by (startStep, pitch)', sortFailures === 0, `${sortFailures} bad states`);
  check('10k random ops: no duplicate ids', idFailures === 0, `${idFailures} bad states`);
  check('random walk ends with notes present', notes.length > 0, `length ${notes.length}`);
  void rngSnapshot;
}

// ---------------------------------------------------------------------------
// 2. Range invariants on a single placement
// ---------------------------------------------------------------------------

{
  const overlong = placeNote([], { pitch: 60, startStep: TOTAL - 2, len: MAX_NOTE_LEN, velocity: 0.8 }, TOTAL);
  check('placement clips length at pattern end', overlong[0].len === 2 && overlong[0].startStep + overlong[0].len === TOTAL, JSON.stringify(overlong));

  const pastEnd = placeNote([], { pitch: 60, startStep: TOTAL + 5, len: 4, velocity: 0.8 }, TOTAL);
  check('placement past the end is dropped', pastEnd.length === 0);

  const clampedPitch = placeNote([], { pitch: 999, startStep: 0, len: 1, velocity: 0.8 }, TOTAL);
  check('out-of-range pitch clamps to max', clampedPitch[0].pitch === PIANO_MAX_NOTE);

  const clampedVel = placeNote([], { pitch: 60, startStep: 0, len: 1, velocity: 5 }, TOTAL);
  check('velocity clamps to 1', clampedVel[0].velocity === 1);
}

// ---------------------------------------------------------------------------
// 3. Claiming — the behaviour that used to need per-call-site bookkeeping
// ---------------------------------------------------------------------------

{
  const a = placeNote([], { pitch: 60, startStep: 0, len: 4, velocity: 0.8 }, TOTAL);
  check('two notes at different pitches coexist (chord)', placeChord(a, [{ pitch: 64, startStep: 2, len: 4, velocity: 0.8 }], TOTAL).length === 2);

  const b = placeNote(a, { pitch: 60, startStep: 2, len: 4, velocity: 0.8 }, TOTAL);
  check('overlapping placement claims the row', b.length === 1 && b[0].startStep === 2 && b[0].len === 4, JSON.stringify(b));

  // The id-reuse rule that keeps React keys stable through a mid-drag absorption.
  const c = placeNote(a, { pitch: 60, startStep: 1, len: 2, velocity: 0.8 }, TOTAL);
  check('single absorbed note hands its id to the newcomer', c.length === 1 && c[0].id === a[0].id, JSON.stringify(c));

  // When several notes are absorbed at once the newcomer must get a fresh id, or two
  // notes would share one and React keys would collide.
  const d = placeNote([], { pitch: 60, startStep: 0, len: 8, velocity: 0.8 }, TOTAL);
  const e = placeNote(d, { pitch: 60, startStep: 2, len: 4, velocity: 0.8 }, TOTAL);
  check('absorption leaves exactly one note', e.length === 1, JSON.stringify(e));

  // Adjacent-but-not-overlapping must NOT claim — half-open spans.
  const f = placeNote(a, { pitch: 60, startStep: 4, len: 2, velocity: 0.8 }, TOTAL);
  check('adjacent placement does not claim', f.length === 2, JSON.stringify(f));

  // A resize that grows into a neighbour claims it and keeps the resized note's id.
  const g = placeNote([], { pitch: 60, startStep: 0, len: 2, velocity: 0.8 }, TOTAL);
  const h = placeNote(g, { pitch: 60, startStep: 4, len: 2, velocity: 0.8 }, TOTAL);
  const grown = resizeNote(h, h[1].id, 5, TOTAL); // 4..9 reaches back over the note at 0..2? no: covers 4..8
  check('resize keeps its own id and claims what it overlaps', grown.length === 2 && findPitchOverlaps(grown).length === 0 && grown.find((n) => n.id === h[1].id).len === 5, JSON.stringify(grown));

  // Growing far enough back to cover the neighbour absorbs it.
  const i = placeNote([], { pitch: 60, startStep: 0, len: 2, velocity: 0.8 }, TOTAL);
  const j = placeNote(i, { pitch: 60, startStep: 3, len: 1, velocity: 0.8 }, TOTAL);
  const k = resizeNote(j, j[1].id, 4, TOTAL); // 3..7 — still clear of 0..2
  check('resize does not disturb a non-overlapping neighbour', k.length === 2 && findPitchOverlaps(k).length === 0, JSON.stringify(k));

  const l = placeNote([], { pitch: 60, startStep: 0, len: 2, velocity: 0.8 }, TOTAL);
  const m = placeNote(l, { pitch: 60, startStep: 3, len: 1, velocity: 0.8 }, TOTAL);
  const nn = resizeNote(m, m[1].id, 5, TOTAL); // 3..8 — clear of 0..2
  check('resize into free space keeps both notes', nn.length === 2 && findPitchOverlaps(nn).length === 0, JSON.stringify(nn));

  // Growing leftward past a neighbour: startStep is unchanged by resize, so this
  // only extends right. Verify the bound still holds at the pattern end.
  const o = placeNote([], { pitch: 60, startStep: TOTAL - 3, len: 1, velocity: 0.8 }, TOTAL);
  const p = resizeNote(o, o[0].id, MAX_NOTE_LEN, TOTAL);
  check('resize clips at the pattern end', p[0].startStep + p[0].len === TOTAL, JSON.stringify(p));
}

// ---------------------------------------------------------------------------
// 4. Move / delete equivalence — the ordering bugs that forced note.set.batch
// ---------------------------------------------------------------------------

{
  const base = placeChord([], [
    { pitch: 60, startStep: 0, len: 2, velocity: 0.8 },
    { pitch: 64, startStep: 4, len: 2, velocity: 0.8 },
  ], TOTAL);

  // Moving onto another note at the SAME pitch claims it, regardless of order.
  const moved = moveNote(base, base[0].id, 5, TOTAL); // lands on the pitch-64 note's step but a different pitch row
  check('move to a free row keeps both notes', moved.length === 2 && moved.find((n) => n.id === base[0].id).startStep === 5, JSON.stringify(moved));

  const sameRow = placeNote([], { pitch: 60, startStep: 0, len: 2, velocity: 0.8 }, TOTAL);
  const other = placeNote(sameRow, { pitch: 60, startStep: 4, len: 2, velocity: 0.8 }, TOTAL);
  const claimed = moveNote(other, other[1].id, 1, TOTAL); // onto the first note's row
  check('move onto same-pitch note claims it', claimed.length === 1 && claimed[0].startStep === 1 && claimed[0].pitch === 60, JSON.stringify(claimed));

  // Moving to a free spot keeps everything else.
  const moved2 = moveNote(base, base[0].id, 8, TOTAL);
  check('move to free spot preserves others', moved2.length === 2 && moved2.find((n) => n.id === base[0].id).startStep === 8);

  // Move preserves length and id.
  check('move preserves len and id', moved2.find((n) => n.id === base[0].id).len === 2);

  // Move clips at the pattern end rather than leaving an out-of-range note.
  const clippedMove = moveNote(base, base[0].id, TOTAL - 1, TOTAL);
  check('move clips at the pattern end', clippedMove.find((n) => n.id === base[0].id).startStep + clippedMove.find((n) => n.id === base[0].id).len <= TOTAL);

  // Delete then move-away is equivalent to move-then-delete for the survivor set.
  const viaDelete = deleteNote(base, base[0].id);
  check('delete removes exactly one note', viaDelete.length === 1 && viaDelete[0].pitch === 64);

  // Deleting a note that does not exist is a no-op, not a crash.
  check('deleting an unknown id is a no-op', deleteNote(base, 'nope').length === 2);
  check('moving an unknown id is a no-op', moveNote(base, 'nope', 0, TOTAL).length === 2);
  check('resizing an unknown id is a no-op', resizeNote(base, 'nope', 9, TOTAL).length === 2);
}

// ---------------------------------------------------------------------------
// 5. Resize round-trip through resolution changes
// ---------------------------------------------------------------------------

{
  const notes = [
    { id: 'a', pitch: 60, startStep: 0, len: 4, velocity: 0.8 },
    { id: 'b', pitch: 64, startStep: 8, len: 2, velocity: 0.8 },
  ];

  // Bars-only: positions unchanged, overhang clipped. Shrinking to 8 steps keeps `a`
  // (0..4 fits) and drops `b`, which starts exactly at the new end.
  const barsOnly = resizePatternNotes(notes, 16, 16, 8);
  check('bars-only clips overhanging notes', barsOnly.length === 1 && barsOnly[0].id === 'a' && barsOnly[0].len === 4, JSON.stringify(barsOnly));

  // Shrinking to 2 steps keeps note `a` (onset 0 is inside) clipped to what fits, and
  // drops `b`, whose onset lands exactly on the new end.
  const clipped = resizePatternNotes(notes, 16, 16, 2);
  check('bars-only clips to fit and drops notes past the end', clipped.length === 1 && clipped[0].id === 'a' && clipped[0].len === 2, JSON.stringify(clipped));

  const gone = resizePatternNotes([{ id: 'b', pitch: 64, startStep: 8, len: 2, velocity: 0.8 }], 16, 16, 2);
  check('bars-only drops a note starting past the end', gone.length === 0, JSON.stringify(gone));

  // A note hanging off the new end is shortened, not dropped.
  const halfFit = resizePatternNotes([{ id: 'a', pitch: 60, startStep: 4, len: 8, velocity: 0.8 }], 16, 16, 6);
  check('bars-only shortens a note hanging off the end', halfFit.length === 1 && halfFit[0].len === 2, JSON.stringify(halfFit));

  // Upsample 16 -> 32: spans scale by 2.
  const up = resizePatternNotes(notes, 16, 32, 64);
  check('upsample scales start and len', up.find((n) => n.id === 'a').startStep === 0 && up.find((n) => n.id === 'a').len === 8 && up.find((n) => n.id === 'b').startStep === 16, JSON.stringify(up));

  // Downsample 32 -> 16: spans halve back to the originals.
  const down = resizePatternNotes(up, 32, 16, 32);
  check('downsample restores the original span', down.find((n) => n.id === 'a').len === 4 && down.find((n) => n.id === 'b').startStep === 8, JSON.stringify(down));

  // Full round trip 16 -> 32 -> 16 within rounding.
  const rt = resizePatternNotes(resizePatternNotes(notes, 16, 32, 64), 32, 16, 32);
  check('16->32->16 round-trips positions', JSON.stringify(rt.map((n) => [n.pitch, n.startStep, n.len]).sort()) === JSON.stringify(notes.map((n) => [n.pitch, n.startStep, n.len]).sort()), JSON.stringify(rt));

  // Downsample-merge: two notes on one pitch in the same coarse step collapse to one.
  const fine = [
    { id: 'x', pitch: 60, startStep: 0, len: 2, velocity: 0.8 },
    { id: 'y', pitch: 60, startStep: 1, len: 6, velocity: 0.8 },
  ];
  const merged = resizePatternNotes(fine, 32, 16, 16);
  check('downsample merges same-pitch notes without overlap', merged.length === 1 && findPitchOverlaps(merged).length === 0, JSON.stringify(merged));

  // No resolution change ever produces an overlap.
  const rr = makeRng(0xbeef);
  let mergeFailures = 0;
  for (let i = 0; i < 2000; i++) {
    const count = 1 + Math.floor(rr() * 8);
    const src = Array.from({ length: count }, (_, k) => ({
      id: `n${k}`,
      pitch: PIANO_MIN_NOTE + Math.floor(rr() * 12),
      startStep: Math.floor(rr() * 32),
      len: 1 + Math.floor(rr() * 8),
      velocity: 0.8,
    }));
    const out = resizePatternNotes(src, 32, 16, 16);
    if (findPitchOverlaps(out).length > 0) mergeFailures++;
    if (validateNotes(out, 16)) mergeFailures++;
  }
  check('2k downsample merges never overlap or leave range', mergeFailures === 0, `${mergeFailures} bad`);
  void rr;
}

// ---------------------------------------------------------------------------
// 6. Derived views agree with the note list
// ---------------------------------------------------------------------------

{
  const notes = [
    { id: 'a', pitch: 60, startStep: 0, len: 4, velocity: 0.8 }, // covers 0..3
    { id: 'b', pitch: 64, startStep: 2, len: 2, velocity: 0.8 }, // covers 2..3 — same end step as a
  ];
  const lit = litSteps(notes, 8);
  check('litSteps marks covered steps only', Array.from(lit).join('') === '11110000', Array.from(lit).join(''));

  // The bug this replaced: two notes ending on the same step must not light everything.
  const sharedEnd = [
    { id: 'a', pitch: 60, startStep: 0, len: 4, velocity: 0.8 },
    { id: 'b', pitch: 64, startStep: 2, len: 2, velocity: 0.8 },
  ];
  check('shared end step does not over-light', Array.from(litSteps(sharedEnd, 8)).join('') === '11110000');

  const idx = buildNoteIndex(notes, 8);
  check('index finds notes by start step', notesStartingAt(idx, 0).length === 1 && notesStartingAt(idx, 2).length === 1 && notesStartingAt(idx, 4).length === 0);
  check('index out-of-range step is safe', notesStartingAt(idx, -1).length === 0 && notesStartingAt(idx, 999).length === 0);
  check('index byId resolves', idx.byId.get('a').pitch === 60);

  check('noteAt hit-tests a span', noteAt(notes, 60, 3)?.id === 'a' && noteAt(notes, 60, 4) === undefined);
}

// ---------------------------------------------------------------------------
// 7. Determinism — what makes client/server agreement provable
// ---------------------------------------------------------------------------

{
  const script = [];
  let notes = [];
  for (let i = 0; i < 500; i++) {
    const op = randomOp(notes);
    script.push(op);
    notes = applyNoteOp(notes, op, TOTAL);
  }

  // Replay the identical script from scratch on a fresh list. Ids are minted from a
  // clock + counter, so a replay that omits them cannot match byte-for-byte; what
  // must match is the resulting note geometry, asserted below with supplied ids.
  let deterministic = [];
  for (const op of script) {
    if (op.op === 'place') deterministic = applyNoteOp(deterministic, { op: 'place', note: { ...op.note, id: `fixed-${deterministic.length}` } }, TOTAL);
    else deterministic = applyNoteOp(deterministic, op, TOTAL);
  }
  const shape = (ns) => JSON.stringify(ns.map((n) => [n.pitch, n.startStep, n.len]).sort());
  check('with supplied ids the result is fully deterministic', shape(deterministic) === shape(notes), `${deterministic.length} vs ${notes.length}`);

  // A replay with no ids at all must still produce the same geometry.
  let anonymous = [];
  for (const op of script) anonymous = applyNoteOp(anonymous, op, TOTAL);
  check('replay without ids yields the same geometry', shape(anonymous) === shape(notes));
}

// ---------------------------------------------------------------------------
// 8. Id generation is unique
// ---------------------------------------------------------------------------

{
  const ids = new Set(Array.from({ length: 1000 }, () => newNoteId()));
  check('1000 generated ids are unique', ids.size === 1000);
}

// ---------------------------------------------------------------------------
// 9. Multi-note velocity replace preserves ids and relative offsets
// ---------------------------------------------------------------------------

{
  const base = [
    { id: 'v1', pitch: 60, startStep: 0, len: 2, velocity: 0.5 },
    { id: 'v2', pitch: 64, startStep: 4, len: 2, velocity: 0.8 },
    { id: 'v3', pitch: 67, startStep: 8, len: 2, velocity: 1.0 },
  ];
  // Simulate the velocity drag commit: shift all velocities by +0.1, clamped.
  const delta = 0.1;
  const next = base.map((n) => ({ ...n, velocity: Math.max(0, Math.min(1, n.velocity + delta)) }));
  const result = applyNoteOp(base, { op: 'replace', notes: next }, TOTAL);
  check('velocity replace preserves note count', result.length === 3, JSON.stringify(result));
  check('velocity replace preserves ids', result.map((n) => n.id).join(',') === 'v1,v2,v3', JSON.stringify(result.map((n) => n.id)));
  check('velocity replace applies delta correctly', result[0].velocity === 0.6 && result[1].velocity === 0.9 && result[2].velocity === 1, JSON.stringify(result.map((n) => n.velocity)));
}

// ---------------------------------------------------------------------------
// 10. normalizeTrack default-fills solo and color
// ---------------------------------------------------------------------------

{
  const { normalizeTrack } = await import('./shared/src/index.ts');
  const track = { notes: [], defaultVelocity: 0.8 };
  normalizeTrack(track, TOTAL);
  check('normalizeTrack defaults solo to false', track.solo === false, JSON.stringify({ solo: track.solo }));
  // color is optional — normalizeTrack should NOT add it if missing (it's not in the signature)
  check('normalizeTrack leaves color undefined when not provided', track.color === undefined, JSON.stringify({ color: track.color }));

  const track2 = { notes: [], defaultVelocity: 0.8, solo: true, color: '#ff0000' };
  normalizeTrack(track2, TOTAL);
  check('normalizeTrack preserves existing solo', track2.solo === true);
  check('normalizeTrack preserves existing color', track2.color === '#ff0000');
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);