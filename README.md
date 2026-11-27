# makefun-png-squeeze-01-run-20261127

A lossless PNG recompressor for 1280x720 RGBA screenshots, written for
make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026"
bounty ($100 in USDC). Node 22, standard library only.

For each screenshot in a set of eight it:

1. decodes the stored input PNG to raw RGBA,
2. picks the smallest exact colour representation PNG allows: grey (type 0),
   grey+alpha (4), a palette of at most 256 colours (3, with tRNS), RGB (2,
   with a tRNS colour key when the only transparency is one colour), or
   RGBA (6),
3. filters every row, choosing per row among the five PNG filters by the
   minimum-sum, byte-entropy and fewest-distinct-pairs heuristics, alongside
   fixed-filter variants, all screened by an actual deflate run, and
4. writes the winner deflated at level 9.

The output is a pure function of the input bytes: two runs of the same set
produce byte-identical files.

## Run it

```sh
node main.ts
```

Reads `/input/<id>/image.png` and writes `/output/<id>/image.png` for every
instance id (`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the paths).
