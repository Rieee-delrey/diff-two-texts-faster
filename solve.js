// Fast drop-in for makefun-diff 1.0.0.
//
// Same answer as the reference on every input: common prefix, then common
// suffix, then Myers's greedy search over the lines left, keeping on each
// diagonal the path furthest into the old text, deletion preferred when a
// deletion and an insertion reach the same point, no move past either text's
// end, no edge-diagonal pruning, every run of equal lines followed as far as
// it goes, first path to both ends wins; then the same patch format
// (makefun-diff/1 header, hunks with 3 kept lines of context, deletions
// before insertions in a change run, "%" after a line with no newline).
//
// Speed comes from how the search is stored, not from a different search:
// the reference keeps one linked-list path object per diagonal per depth,
// allocating a node per step. This keeps one small integer V array per
// depth (furthest old-lines-consumed per diagonal) and backtracks it,
// and it interns lines to integers once, so the hot snake loop compares
// ints in typed arrays instead of strings. No result changes, only the
// bookkeeping. (A single flat trace buffer was tried and measured slower:
// the 67 MB zero-fill per case plus worse cache locality beat the
// per-depth arrays, so it was reverted.)

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
export function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(parts[i] + '\n');
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/**
 * The edit script of the middle slices A into B as [kind, count] runs, in
 * order. A and B are Int32Arrays of interned line ids, so equal lines are
 * equal integers. The search is the reference's Myers, depth by depth:
 * V[d][k] is the furthest old-lines-consumed on diagonal k after d edits
 * and its snake, or -1 when that diagonal died (no candidate move). The
 * trace of one small V array per depth is kept so the winning path can be
 * walked back exactly as the forward search chose it, deletion on a tie.
 */
function editRuns(A, B) {
  const n = A.length;
  const m = B.length;
  if (n === 0 && m === 0) return [];
  const trace = [];
  // Depth 0: the snake from the origin.
  let x0 = 0;
  let y0 = 0;
  while (x0 < n && y0 < m && A[x0] === B[y0]) { x0++; y0++; }
  const v0 = new Int32Array(1);
  v0[0] = x0;
  trace.push(v0);
  if (x0 >= n && y0 >= m) return [[KEEP, x0]];

  const maxEdit = n + m;
  let D = -1;
  let kEnd = 0;
  for (let d = 1; d <= maxEdit; d++) {
    const prev = trace[d - 1];
    const vd = new Int32Array(2 * d + 1);
    let found = false;
    for (let k = -d; k <= d; k += 2) {
      const idx = k + d;
      // Predecessors at depth d-1: diagonal k-1 (a deletion) lives at
      // index k+d-2, diagonal k+1 (an insertion) at k+d. Either may be
      // out of range, meaning that diagonal never existed.
      const delIdx = k + d - 2;
      const insIdx = k + d;
      const pvDel = delIdx >= 0 && delIdx < prev.length ? prev[delIdx] : -1;
      const pvIns = insIdx >= 0 && insIdx < prev.length ? prev[insIdx] : -1;
      // A move past either text's end is no candidate.
      const canDel = pvDel >= 0 && pvDel < n;
      const canIns = pvIns >= 0 && pvIns - (k + 1) < m;
      let x;
      if (canDel && (!canIns || pvDel + 1 >= pvIns)) {
        x = pvDel + 1; // deletion, preferred on a tie
      } else if (canIns) {
        x = pvIns; // insertion
      } else {
        vd[idx] = -1; // diagonal died
        continue;
      }
      let y = x - k;
      while (x < n && y < m && A[x] === B[y]) { x++; y++; }
      vd[idx] = x;
      if (x >= n && y >= m) {
        D = d;
        kEnd = k;
        trace.push(vd);
        found = true;
        break;
      }
    }
    if (found) break;
    trace.push(vd);
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the winning path back, undoing one edit per depth, then the
  // depth-0 snake. Each step contributes its edit and the snake after it;
  // reversing gives the forward order, merging runs of one kind.
  const segs = [];
  let x = n;
  let y = m;
  let k = kEnd;
  for (let d = D; d >= 1; d--) {
    const prev = trace[d - 1];
    const delIdx = k + d - 2;
    const insIdx = k + d;
    const pvDel = delIdx >= 0 && delIdx < prev.length ? prev[delIdx] : -1;
    const pvIns = insIdx >= 0 && insIdx < prev.length ? prev[insIdx] : -1;
    const canDel = pvDel >= 0 && pvDel < n;
    const canIns = pvIns >= 0 && pvIns - (k + 1) < m;
    let fromDel;
    if (k === -d) fromDel = false; // only an insertion could reach here
    else if (k === d) fromDel = true; // only a deletion could reach here
    else if (canDel && (!canIns || pvDel + 1 >= pvIns)) fromDel = true;
    else fromDel = false;
    const pv = fromDel ? pvDel : pvIns;
    const xMove = fromDel ? pv + 1 : pv;
    const snake = x - xMove;
    if (snake > 0) segs.push([KEEP, snake]);
    segs.push([fromDel ? DELETE : INSERT, 1]);
    const prevK = fromDel ? k - 1 : k + 1;
    x = pv;
    y = x - prevK;
    k = prevK;
  }
  if (x > 0) segs.push([KEEP, x]);
  segs.reverse();
  const runs = [];
  for (const [kind, count] of segs) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** make.fun's own patch of input.old into input.new (the header). */
export function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;
  // Intern each distinct line once, so the search compares integers.
  const ids = new Map();
  const aIds = new Int32Array(n);
  const bIds = new Int32Array(m);
  let nextId = 0;
  for (let i = 0; i < n; i++) {
    let id = ids.get(a[i]);
    if (id === undefined) { id = nextId++; ids.set(a[i], id); }
    aIds[i] = id;
  }
  for (let j = 0; j < m; j++) {
    let id = ids.get(b[j]);
    if (id === undefined) { id = nextId++; ids.set(b[j], id); }
    bIds[j] = id;
  }
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...editRuns(aIds.subarray(prefix, n - suffix), bIds.subarray(prefix, m - suffix)));
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', a[at]));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
