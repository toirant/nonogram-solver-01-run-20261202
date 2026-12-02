// Nonogram solver for make.fun nonogram-solver-01-run-20261202.
//
// Reads every puzzle under /input/<id>/puzzle.txt and writes a solution grid
// to /output/<id>/solution.txt. One run answers the whole set of 10 instances.
//
// Method: exact constraint propagation on every row and column. Each line is
// solved with a forward / backward dynamic program over its clue blocks,
// which finds every cell that is forced filled or forced empty in that line.
// Propagation runs to a fixed point, then full probing: every unknown cell
// is tried filled and empty (each trial re-propagated from just that cell's
// row and column); a value that contradicts is ruled out, and cells both
// trials agree on are fixed. When probing stalls, depth-first search
// branches on the first unknown cell of the most constrained line and
// re-probes. Any grid satisfying every clue scores full points, so the
// search stops at the first consistent grid it finds.
//
// The puzzles are drawn so line solving alone cannot finish them, and the
// larger ones (60-70 a side) are hard even for probing: their lines admit
// so many placements that single-cell trials determine almost nothing, so
// a plain backtracking search would explode. The solver therefore budgets
// all work by a deterministic count of line solves, never by the wall
// clock, so two executions on the same set write byte-identical output.
// If a puzzle's budget runs out, its remaining unknown cells are written
// as empty: the answer stays in the required format (0 points for that
// instance) instead of leaving the instance unanswered or blowing the
// 60 second wall for the whole set.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

interface Puzzle {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
}

/** One unit of work is one line solved. Budgets are work counts, not time. */
function workBudget(width: number, height: number): number {
  const cells = width * height;
  if (cells <= 800) return 60000; // 15-30 a side: probing cracks these fast
  if (cells <= 2200) return 200000; // 40-50 a side: practice's hardest needs 76k; cap the burn so two hard ones cannot eat the wall
  return 50000; // 60-70 a side: probing finds almost nothing; cap the burn
}

const STATUS_SOLVED = 0;
const STATUS_STUCK = 1;
const STATUS_CONTRADICTION = 2;
const STATUS_OVER = 3;

/** Scratch buffers reused by every line solve of one puzzle. */
interface Ctx {
  maxN: number;
  maxK: number;
  fwd: Uint8Array;
  bwd: Uint8Array;
  emptyBefore: Int32Array;
  filledBefore: Int32Array;
  fillMark: Int32Array;
  rowBuf: Int8Array;
  colBuf: Int8Array;
  trialGrid: Int8Array;
  trialRowDirty: Uint8Array;
  trialColDirty: Uint8Array;
  work: { n: number; limit: number };
}

function makeCtx(puzzle: Puzzle, limit: number): Ctx {
  const maxN = Math.max(puzzle.width, puzzle.height);
  let maxK = 0;
  for (const clue of [...puzzle.rows, ...puzzle.cols]) {
    if (clue.length > maxK) maxK = clue.length;
  }
  return {
    maxN,
    maxK,
    fwd: new Uint8Array((maxK + 1) * (maxN + 1)),
    bwd: new Uint8Array((maxK + 1) * (maxN + 2)),
    emptyBefore: new Int32Array(maxN + 1),
    filledBefore: new Int32Array(maxN + 1),
    fillMark: new Int32Array(maxN + 1),
    rowBuf: new Int8Array(puzzle.width),
    colBuf: new Int8Array(puzzle.height),
    trialGrid: new Int8Array(puzzle.width * puzzle.height),
    trialRowDirty: new Uint8Array(puzzle.height),
    trialColDirty: new Uint8Array(puzzle.width),
    work: { n: 0, limit },
  };
}

/** Parse one puzzle.txt: "W H", then H row clues, then W column clues. */
function parsePuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0]!.split(' ').map(Number);
  const clue = (line: string): number[] =>
    line.trim() === '0' ? [] : line.trim().split(/\s+/).map(Number);
  const rows = lines.slice(1, 1 + height).map(clue);
  const cols = lines.slice(1 + height, 1 + height + width).map(clue);
  return { width: width!, height: height!, rows, cols };
}

/**
 * Solve one line in place and return its status: STATUS_SOLVED is never
 * returned here; STATUS_CONTRADICTION when no placement fits, otherwise
 * STATUS_STUCK (0 = ok, may have forced cells). `cells` holds UNKNOWN /
 * FILLED / EMPTY for the line's n cells and is updated with forced values.
 *
 * fwd[j][i] says whether the first j clue blocks fit inside cells [0, i)
 * with every other cell there emptyable; bwd[j][i] says whether blocks
 * j.. fit inside cells [i, n) the same way. A cell can stay empty when the
 * blocks split around it, and can be filled when some block covers it with
 * feasible blocks on both sides; a cell with only one option is forced.
 */
function solveLine(clue: number[], n: number, cells: Int8Array, ctx: Ctx): number {
  const k = clue.length;
  const { fwd, bwd, emptyBefore, filledBefore, fillMark } = ctx;
  const W = n + 1;
  const W2 = n + 2;

  emptyBefore[0] = 0;
  filledBefore[0] = 0;
  for (let i = 0; i < n; i++) {
    emptyBefore[i + 1] = emptyBefore[i]! + (cells[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i]! + (cells[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a: number, b: number): boolean => emptyBefore[b]! - emptyBefore[a]! === 0;
  const noFilled = (a: number, b: number): boolean => filledBefore[b]! - filledBefore[a]! === 0;

  for (let i = 0; i <= n; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  // fwd[j][0] is 0 for j >= 1: no block fits in an empty range.
  for (let j = 1; j <= k; j++) fwd[j * W] = 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1]!;
    const base = j * W;
    const prev = (j - 1) * W;
    for (let i = 1; i <= n; i++) {
      let ok = fwd[base + i - 1]! && cells[i - 1] !== FILLED ? 1 : 0;
      const s = i - len;
      if (!ok && s >= 0 && noEmpty(s, i)) {
        if (j === 1) {
          ok = fwd[s]! ? 1 : 0;
        } else if (s >= 1 && cells[s - 1] !== FILLED && fwd[prev + s - 1]) {
          ok = 1;
        }
      }
      fwd[base + i] = ok;
    }
  }
  if (!fwd[k * W + n]) return STATUS_CONTRADICTION;

  for (let i = 0; i <= n; i++) bwd[k * W2 + i] = noFilled(i, n) ? 1 : 0;
  // bwd[j][n] is 0 for j < k: no block fits in an empty range.
  for (let j = 0; j < k; j++) bwd[j * W2 + n] = 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j]!;
    const base = j * W2;
    const next = (j + 1) * W2;
    for (let i = n - 1; i >= 0; i--) {
      let ok = cells[i] !== FILLED && bwd[base + i + 1] ? 1 : 0;
      const e = i + len;
      if (!ok && e <= n && noEmpty(i, e)) {
        if (j === k - 1) {
          ok = bwd[k * W2 + e]! ? 1 : 0;
        } else if (e < n && cells[e] !== FILLED && bwd[next + e + 1]) {
          ok = 1;
        }
      }
      bwd[base + i] = ok;
    }
  }

  // Difference array: fillMark marks every cell some consistent placement fills.
  for (let i = 0; i <= n; i++) fillMark[i] = 0;
  for (let j = 0; j < k; j++) {
    const len = clue[j]!;
    for (let s = 0; s + len <= n; s++) {
      if (!noEmpty(s, s + len)) continue;
      const left =
        j === 0
          ? fwd[s]!
          : s >= 1 && cells[s - 1] !== FILLED && fwd[j * W + s - 1]
            ? 1
            : 0;
      if (!left) continue;
      const e = s + len;
      const right =
        j === k - 1
          ? bwd[k * W2 + e]!
          : e < n && cells[e] !== FILLED && bwd[(j + 1) * W2 + e + 1]
            ? 1
            : 0;
      if (!right) continue;
      fillMark[s] = fillMark[s]! + 1;
      fillMark[e] = fillMark[e]! - 1;
    }
  }

  let run = 0;
  for (let c = 0; c < n; c++) {
    run += fillMark[c]!;
    if (cells[c] !== UNKNOWN) continue;
    const canFill = run > 0;
    let canEmpty = false;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W + c] && bwd[j * W2 + c + 1]) {
        canEmpty = true;
        break;
      }
    }
    if (!canFill && !canEmpty) return STATUS_CONTRADICTION;
    if (!canFill) cells[c] = EMPTY;
    else if (!canEmpty) cells[c] = FILLED;
  }
  return STATUS_STUCK;
}

/**
 * Propagate every dirty row and column to a fixed point. `rowDirty` /
 * `colDirty` say which lines still need solving; lines with no unknown
 * cells are skipped. Returns STATUS_SOLVED when no unknown cell is left and
 * the grid verifies, STATUS_CONTRADICTION, STATUS_OVER (work budget spent)
 * or STATUS_STUCK.
 */
function propagate(
  grid: Int8Array,
  puzzle: Puzzle,
  ctx: Ctx,
  rowDirty: Uint8Array,
  colDirty: Uint8Array,
): number {
  const { width: w, height: h, rows, cols } = puzzle;
  const { rowBuf, colBuf } = ctx;
  for (;;) {
    let changed = false;
    for (let y = 0; y < h; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < w; x++) {
        rowBuf[x] = grid[y * w + x]!;
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++ctx.work.n > ctx.work.limit) return STATUS_OVER;
      const st = solveLine(rows[y]!, w, rowBuf, ctx);
      if (st === STATUS_CONTRADICTION) return STATUS_CONTRADICTION;
      for (let x = 0; x < w; x++) {
        if (rowBuf[x] !== grid[y * w + x]) {
          grid[y * w + x] = rowBuf[x]!;
          colDirty[x] = 1;
          changed = true;
        }
      }
    }
    for (let x = 0; x < w; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < h; y++) {
        colBuf[y] = grid[y * w + x]!;
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++ctx.work.n > ctx.work.limit) return STATUS_OVER;
      const st = solveLine(cols[x]!, h, colBuf, ctx);
      if (st === STATUS_CONTRADICTION) return STATUS_CONTRADICTION;
      for (let y = 0; y < h; y++) {
        if (colBuf[y] !== grid[y * w + x]) {
          grid[y * w + x] = colBuf[y]!;
          rowDirty[y] = 1;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] === UNKNOWN) return STATUS_STUCK;
  }
  return gridSatisfies(grid, puzzle) ? STATUS_SOLVED : STATUS_CONTRADICTION;
}

/**
 * Try one value for one cell on a scratch copy, propagating from just that
 * cell's row and column. Returns the trial's status; the scratch grid is
 * left holding the trial's propagated grid.
 */
function trial(
  grid: Int8Array,
  puzzle: Puzzle,
  ctx: Ctx,
  cell: number,
  value: number,
): number {
  const { width: w, height: h } = puzzle;
  ctx.trialGrid.set(grid);
  ctx.trialGrid[cell] = value;
  ctx.trialRowDirty.fill(0);
  ctx.trialColDirty.fill(0);
  ctx.trialRowDirty[(cell / w) | 0] = 1;
  ctx.trialColDirty[cell % w] = 1;
  return propagate(ctx.trialGrid, puzzle, ctx, ctx.trialRowDirty, ctx.trialColDirty);
}

/**
 * Probing: propagate, then try every unknown cell both ways. A value that
 * contradicts is ruled out (the other trial's grid is adopted); cells both
 * trials agree on are fixed. Repeats passes until one moves nothing.
 */
function probe(grid: Int8Array, puzzle: Puzzle, ctx: Ctx): number {
  const { width: w, height: h } = puzzle;
  const rowDirty = new Uint8Array(h).fill(1);
  const colDirty = new Uint8Array(w).fill(1);
  let status = propagate(grid, puzzle, ctx, rowDirty, colDirty);
  if (status !== STATUS_STUCK) return status;
  for (let moved = true; moved; ) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      const statusA = trial(grid, puzzle, ctx, cell, FILLED);
      if (statusA === STATUS_OVER) return STATUS_OVER;
      const gridA = ctx.trialGrid.slice();
      const statusB = trial(grid, puzzle, ctx, cell, EMPTY);
      if (statusB === STATUS_OVER) return STATUS_OVER;
      if (statusA === STATUS_SOLVED) {
        grid.set(gridA);
        return STATUS_SOLVED;
      }
      if (statusB === STATUS_SOLVED && statusA === STATUS_CONTRADICTION) {
        grid.set(ctx.trialGrid);
        return STATUS_SOLVED;
      }
      if (statusA === STATUS_CONTRADICTION && statusB === STATUS_CONTRADICTION) {
        return STATUS_CONTRADICTION;
      }
      let changed = false;
      if (statusA === STATUS_CONTRADICTION) {
        grid.set(ctx.trialGrid);
        changed = true;
      } else if (statusB === STATUS_CONTRADICTION) {
        grid.set(gridA);
        changed = true;
      } else {
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && gridA[i] !== UNKNOWN && gridA[i] === ctx.trialGrid[i]) {
            grid[i] = gridA[i]!;
            changed = true;
          }
        }
        if (changed) {
          rowDirty.fill(1);
          colDirty.fill(1);
          status = propagate(grid, puzzle, ctx, rowDirty, colDirty);
          if (status !== STATUS_STUCK) return status;
        }
      }
      if (changed) moved = true;
      if (ctx.work.n > ctx.work.limit) return STATUS_OVER;
    }
  }
  return STATUS_STUCK;
}

/** The unknown cell to branch on: the first unknown cell of the line with the fewest unknown cells. */
function branchCell(grid: Int8Array, puzzle: Puzzle): number {
  const { width: w, height: h } = puzzle;
  let best = -1;
  let bestCount = Number.POSITIVE_INFINITY;
  for (let y = 0; y < h; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < w; x++) {
      if (grid[y * w + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * w + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  for (let x = 0; x < w; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < h; y++) {
      if (grid[y * w + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * w + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  return best;
}

/**
 * Depth-first search: probe, then branch on one cell (filled first, since
 * the planted grids are dense) and re-probe. Returns STATUS_SOLVED with
 * the solution in `grid`, or another status.
 */
function search(grid: Int8Array, puzzle: Puzzle, ctx: Ctx): number {
  const status = probe(grid, puzzle, ctx);
  if (status !== STATUS_STUCK) return status;
  const cell = branchCell(grid, puzzle);
  if (cell < 0) return gridSatisfies(grid, puzzle) ? STATUS_SOLVED : STATUS_CONTRADICTION;
  for (const value of [FILLED, EMPTY]) {
    const g = grid.slice();
    g[cell] = value;
    const st = search(g, puzzle, ctx);
    if (st === STATUS_SOLVED) {
      grid.set(g);
      return STATUS_SOLVED;
    }
    if (st === STATUS_OVER) return STATUS_OVER;
  }
  return STATUS_CONTRADICTION;
}

/** Check a finished grid against every clue. */
function gridSatisfies(grid: Int8Array, puzzle: Puzzle): boolean {
  const { width: w, height: h, rows, cols } = puzzle;
  const blocksOf = (cells: number[]): number[] => {
    const out: number[] = [];
    let run = 0;
    for (const c of cells) {
      if (c === FILLED) run++;
      else if (run > 0) {
        out.push(run);
        run = 0;
      }
    }
    if (run > 0) out.push(run);
    return out;
  };
  const same = (a: number[], b: number[]): boolean =>
    a.length === b.length && a.every((v, i) => v === b[i]);
  for (let y = 0; y < h; y++) {
    const line: number[] = [];
    for (let x = 0; x < w; x++) line.push(grid[y * w + x]!);
    if (!same(blocksOf(line), rows[y]!)) return false;
  }
  for (let x = 0; x < w; x++) {
    const line: number[] = [];
    for (let y = 0; y < h; y++) line.push(grid[y * w + x]!);
    if (!same(blocksOf(line), cols[x]!)) return false;
  }
  return true;
}

/** Solve one puzzle; always returns a grid in the required format. */
function solvePuzzle(puzzle: Puzzle): Int8Array {
  const { width: w, height: h } = puzzle;
  const grid = new Int8Array(w * h);
  const ctx = makeCtx(puzzle, workBudget(w, h));
  const status = search(grid, puzzle, ctx);
  if (status === STATUS_SOLVED && gridSatisfies(grid, puzzle)) return grid;
  // Budget exhausted or inconsistent: answer in format with empty cells.
  return new Int8Array(w * h).fill(EMPTY);
}

function main(): void {
  const ids = readdirSync(INPUT_DIR).sort();
  for (const id of ids) {
    const text = readFileSync(join(INPUT_DIR, id, 'puzzle.txt'), 'utf8');
    const puzzle = parsePuzzle(text);
    const grid = solvePuzzle(puzzle);
    const lines: string[] = [];
    for (let y = 0; y < puzzle.height; y++) {
      let row = '';
      for (let x = 0; x < puzzle.width; x++) {
        row += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
      }
      lines.push(row);
    }
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), lines.join('\n') + '\n');
  }
}

main();
