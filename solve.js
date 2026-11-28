// A faster drop-in for makefun-diff 1.0.0: run(input) returns, for { old, new }, exactly the patch
// makefun-diff 1.0.0 returns, byte for byte, at a fraction of its CPU time.
//
// How it stays exact. The patch rule is makefun-diff's own: split both texts into lines (cut after
// every "\n"; a last line without one is a line too; lines are equal only as whole code-unit strings,
// newline included), keep the common prefix of lines, then the common suffix of the rest, and between
// them run Myers's greedy search with makefun-diff's tie-break (the candidate reaching further into
// the old text wins; a tie goes to the deletion), following every snake of equal lines to its end and
// stopping at the first path that reaches both ends. That search is jsdiff's, and jsdiff carries a
// whole path history per diagonal. This module runs the identical search over per-depth snapshots of
// the furthest-point array held in one Int32Array (row d at offset d*d), then walks the snapshots
// backwards applying the same tie-break at every step, which retraces the very path jsdiff's history
// would have kept. Lines are interned to integer ids through one Map per case, so every equality the
// search and the prefix/suffix scans test is an integer compare; the patch is then written from the
// runs exactly as makefun-diff writes it (hunks with 3 lines of context, runs at most 6 kept lines
// apart merged, deletions before insertions, "%" after a line that ends its text without a newline).

const KEEP = 0;
const DEL = 1;
const INS = 2;
const INVALID = -1073741824; // a diagonal no path reaches at this depth (jsdiff's undefined)

/** Intern one text's lines: returns an Int32Array of line ids, ids shared through `intern`. */
function internLines(text, intern, lineStr) {
  const ids = [];
  let start = 0;
  let nl = text.indexOf('\n');
  while (nl !== -1) {
    const line = text.slice(start, nl + 1);
    let id = intern.get(line);
    if (id === undefined) {
      id = lineStr.length;
      intern.set(line, id);
      lineStr.push(line);
    }
    ids.push(id);
    start = nl + 1;
    nl = text.indexOf('\n', start);
  }
  if (start < text.length) {
    const line = text.slice(start);
    let id = intern.get(line);
    if (id === undefined) {
      id = lineStr.length;
      intern.set(line, id);
      lineStr.push(line);
    }
    ids.push(id);
  }
  return Int32Array.from(ids);
}

/**
 * The middle search: A[a0, a1) into B[b0, b1) (line ids). Returns the edit ops of the middle as an
 * Int8Array of KEEP / DEL / INS, one per line consumed, in order. The forward pass is jsdiff's greedy
 * Myers with makefun-diff's tie-break, cell for cell; the backward pass re-derives the same script
 * from the stored rows.
 */
function middleOps(A, a0, a1, B, b0, b1) {
  const oldLen = a1 - a0;
  const newLen = b1 - b0;
  const ops = new Int8Array(oldLen + newLen);
  let fill = ops.length; // ops are emitted backwards, from the tail
  if (oldLen === 0 && newLen === 0) return ops.subarray(fill);

  // Furthest-point rows: row d holds, for each diagonal k = -d..d step 2, the furthest oldPos
  // (last old line consumed, -1 for none) a path of d edits reaches on k after its snake.
  // Row d sits at offset d * d in one buffer that doubles as depths outgrow it.
  let cap = 1 << 20;
  let buf = new Int32Array(cap);
  const grow = (d) => {
    const need = (d + 1) * (d + 1);
    if (need <= cap) return;
    while (cap < need) cap *= 2;
    const next = new Int32Array(cap);
    next.set(buf);
    buf = next;
  };

  // Depth 0: the bare snake from the start, as jsdiff's first extractCommon.
  let sx = -1;
  let sy = -1;
  while (sx + 1 < oldLen && sy + 1 < newLen && A[a0 + sx + 1] === B[b0 + sy + 1]) {
    sx++;
    sy++;
  }
  buf[0] = sx;
  let depth = 0;
  let endK = 0;
  let done = sx + 1 >= oldLen && sy + 1 >= newLen;

  for (let d = 1; !done && d <= oldLen + newLen; d++) {
    grow(d);
    const prevOff = (d - 1) * (d - 1);
    const curOff = d * d;
    const prevSpan = d - 1; // row d - 1 holds diagonals -(d-1)..(d-1)
    for (let k = -d; k <= d; k += 2) {
      // The deletion's candidate: one old line past row d-1's furthest on diagonal k - 1.
      let byDel = -2;
      if (k - 1 >= -prevSpan) {
        const v = buf[prevOff + k - 1 + prevSpan];
        if (v !== INVALID && v + 1 < oldLen) byDel = v + 1;
      }
      // The insertion's candidate: row d-1's furthest on diagonal k + 1, old position unchanged.
      let byIns = -2;
      if (k + 1 <= prevSpan) {
        const v = buf[prevOff + k + 1 + prevSpan];
        if (v !== INVALID && v - k < newLen) byIns = v;
      }
      if (byDel === -2 && byIns === -2) {
        buf[curOff + k + d] = INVALID;
        continue;
      }
      // makefun-diff's tie-break: further into the old text wins, the deletion on a tie.
      let x = byDel >= byIns ? byDel : byIns;
      let y = x - k;
      while (x + 1 < oldLen && y + 1 < newLen && A[a0 + x + 1] === B[b0 + y + 1]) {
        x++;
        y++;
      }
      buf[curOff + k + d] = x;
      if (x + 1 >= oldLen && y + 1 >= newLen) {
        depth = d;
        endK = k;
        done = true;
        break;
      }
    }
  }
  if (!done) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backwards over the rows, the same tie-break at every step, emitting ops from the tail.
  let cx = oldLen - 1;
  let ck = endK;
  for (let d = depth; d >= 1; d--) {
    const prevOff = (d - 1) * (d - 1);
    const prevSpan = d - 1;
    const k = ck;
    let byDel = -2;
    if (k - 1 >= -prevSpan) {
      const v = buf[prevOff + k - 1 + prevSpan];
      if (v !== INVALID && v + 1 < oldLen) byDel = v + 1;
    }
    let byIns = -2;
    if (k + 1 <= prevSpan) {
      const v = buf[prevOff + k + 1 + prevSpan];
      if (v !== INVALID && v - k < newLen) byIns = v;
    }
    if (byDel >= byIns) {
      const predX = buf[prevOff + k - 1 + prevSpan];
      const moveX = predX + 1; // the deleted line
      for (let x = cx; x > moveX; x--) ops[--fill] = KEEP;
      ops[--fill] = DEL;
      cx = predX;
      ck = k - 1;
    } else {
      const predX = buf[prevOff + k + 1 + prevSpan];
      for (let x = cx; x > predX; x--) ops[--fill] = KEEP;
      ops[--fill] = INS;
      cx = predX;
      ck = k + 1;
    }
  }
  for (let x = cx; x >= 0; x--) ops[--fill] = KEEP;
  return ops.subarray(fill);
}

/** One line as the patch writes it: its op, the line, and "%" on its own line when it had no "\n". */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input: its patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const intern = new Map();
  const lineStr = [];
  const A = internLines(input.old, intern, lineStr);
  const B = internLines(input.new, intern, lineStr);
  const n = A.length;
  const m = B.length;

  // The common prefix, then the common suffix of what is left (integer compares on interned ids).
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;

  const mid = middleOps(A, prefix, n - suffix, B, prefix, m - suffix);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old
  // line o and new line p. Walk the whole op stream: prefix keeps, the middle ops, suffix keeps.
  const co = [];
  const cp = [];
  const cd = [];
  const ci = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  let open = -1; // index of the change run still being extended, -1 after a kept line
  const feed = (kind) => {
    if (kind === KEEP) {
      o++;
      p++;
      open = -1;
      return;
    }
    if (open === -1) {
      open = co.length;
      co.push(o);
      cp.push(p);
      cd.push(0);
      ci.push(0);
    }
    if (kind === DEL) {
      cd[open]++;
      o++;
      deleted++;
    } else {
      ci[open]++;
      p++;
      inserted++;
    }
  };
  for (let i = 0; i < prefix; i++) feed(KEEP);
  for (let i = 0; i < mid.length; i++) feed(mid[i]);
  for (let i = 0; i < suffix; i++) feed(KEEP);

  // The hunks: change runs at most 6 kept lines apart share one (3 shown before and after a run).
  const hunkFirst = [];
  const hunkLast = [];
  for (let c = 0; c < co.length; c++) {
    const h = hunkLast.length - 1;
    if (h >= 0) {
      const prev = hunkLast[h];
      if (co[c] - (co[prev] + cd[prev]) <= 6) {
        hunkLast[h] = c;
        continue;
      }
    }
    hunkFirst.push(c);
    hunkLast.push(c);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunkFirst.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let h = 0; h < hunkFirst.length; h++) {
    const first = hunkFirst[h];
    const last = hunkLast[h];
    const oldStart = Math.max(0, co[first] - 3);
    const newStart = cp[first] - (co[first] - oldStart);
    const after = Math.min(3, n - (co[last] + cd[last]));
    const oldEnd = co[last] + cd[last] + after;
    const newEnd = cp[last] + ci[last] + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let c = first; c <= last; c++) {
      for (; at < co[c]; at++) out.push(written('=', lineStr[A[at]]));
      for (let i = 0; i < cd[c]; i++) out.push(written('-', lineStr[A[co[c] + i]]));
      for (let i = 0; i < ci[c]; i++) out.push(written('+', lineStr[B[cp[c] + i]]));
      at = co[c] + cd[c];
    }
    for (; at < oldEnd; at++) out.push(written('=', lineStr[A[at]]));
  }
  return out.join('');
}
