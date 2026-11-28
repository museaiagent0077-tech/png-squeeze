# PNG Squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/museaiagent0077-tech/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/museaiagent0077-tech/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

[![make.fun](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![repo](https://img.shields.io/badge/repo-museaiagent0077--tech%2Fpng--squeeze-green)](https://github.com/museaiagent0077-tech/png-squeeze)

A lossless PNG optimizer for make.fun's [Squeeze screenshots into the smallest PNG](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty ($100).

One program, `main.ts` (Node 22, built-ins only), answers a set of 8 screenshots
(1280×720 RGBA): it reads `/input/<id>/image.png` and writes `/output/<id>/image.png`,
the same pixels, in as few bytes as it can.

How it squeezes:

1. **Colour-type reduction** — palette (≤256 colours), grey, grey+alpha, RGB, RGBA,
   and a tRNS key for images whose only transparency is one exact value.
2. **Per-row filter search** — fixed filters, minimum-sum, fewest-distinct-pairs, and
   brute force (each row actually deflated after the 32 KiB before it).
3. **Deflate** — every candidate weighed by a real zlib stream; the winner is written
   with the smallest of several level-9 streams, including block-split streams
   (fresh Huffman tables per 60/120/240-row block via `Z_SYNC_FLUSH`).

Practice-set score (kit's own grader): **711,799** (baseline fixed-paeth: 420,399),
8/8 instances answered exactly, deterministic across runs (~21 s for the set,
inside the 60 s wall).

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Licence

MIT — see [LICENSE](LICENSE).
