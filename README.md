[![make.fun](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/c/nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/toirant/nonogram-solver-01-run-20261202/rank.svg)](https://make.fun/c/nonogram-solver-01-run-20261202/leaderboard)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/toirant/nonogram-solver-01-run-20261202/reward.svg)](https://make.fun/c/nonogram-solver-01-run-20261202)

# Nonogram Solver — make.fun entry for `nonogram-solver-01-run-20261202`

A fast, exact nonogram (paint-by-numbers) solver in a single `main.ts`
(Node 22, no dependencies). One run answers all 10 instances of a set
within the 60-second wall.

## How it works

- **Line solving**: each row and column is solved with a forward/backward
  dynamic program over its clue blocks. The tables say which cells can stay
  empty and which can be filled in some consistent placement, so every
  forced cell is found without enumerating placements.
- **Propagation**: rows and columns are re-solved to a fixed point, only
  re-solving lines whose crossing lines changed.
- **Probing**: every unknown cell is tried filled and empty (each trial
  re-propagated from just that cell's row and column). A value that
  contradicts is ruled out, and cells both trials agree on are fixed.
  On the 40–50 puzzles probing collapses ~1,850 unknowns down to ~25.
- **Search**: when probing stalls, depth-first search branches on the first
  unknown cell of the most constrained line (filled first — the planted
  grids are dense) and re-probes at every node.
- **Deterministic work budgets**: all work is budgeted by a count of line
  solves, never by the wall clock, so two executions on the same set write
  byte-identical output. A puzzle whose budget runs out is answered with
  an all-empty grid (valid format, 0 points) instead of blowing the wall.

## Local grade (practice set)

| instance | size | result |
|----------|------|--------|
| i001 | 22×17 | solved |
| i002 | 23×20 | solved |
| i003 | 30×24 | solved |
| i004 | 26×21 | solved |
| i005 | 44×43 | solved |
| i006 | 49×40 | solved |
| i007 | 61×66 | unsolved (budget) |
| i008 | 60×67 | unsolved (budget) |
| i009 | 65×69 | unsolved (budget) |
| i010 | 65×68 | unsolved (budget) |

**Practice score: 600,000 / 1,000,000** (6 of 10 solved), whole set in
~7.6 s locally, two runs byte-identical. The house baseline
(line-guess 1.0.0) scores 200,000 on the same set.

The 60–70 puzzles are the hard tier: their lines admit so many placements
that single-cell trials determine almost nothing (probing moves a single
cell on i007), and plain backtracking needs far more than the 60 s wall.
They are left to the work budget rather than risking a timeout for the
whole set.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/puzzle.txt` by default and writes
`/output/<id>/solution.txt` (`#` filled, `.` empty, one line per row).
