# Local performance checks

These measurements use Node 24.22.0 on an Apple M4. They exercise Mage locally without credentials, production data or remote requests. Timings vary with host load. The delays and database fixtures are synthetic, so results do not predict production latency or Azure charges.

To compare two commits with the same harness and installed dependencies, run the following from Mage after `npm ci`. Use a fresh temporary directory for each revision and remove it after the run. The baseline for the first change is `5e70122`.

```sh
revision=5e70122
snapshot=$(mktemp -d)
git archive "$revision" src | tar -x -C "$snapshot"
cp -R bench "$snapshot/"
ln -s "$PWD/node_modules" "$snapshot/node_modules"
node "$snapshot/bench/uploads.mjs" ../chrismcleod.photos/src/assets/images/blog/og-preview.jpeg
```

## Bunny uploads

Run `node bench/uploads.mjs [image]` with the same JPEG or PNG each time. The default is Mage's smaller avatar. The recorded run used the photo site's 1200 × 630 preview JPEG. Each iteration copies the input into a disposable directory, runs the real media handler and encoders, consumes every file stream, waits 25 ms per simulated Bunny response and acknowledges the Cosmos write immediately. Medians exclude one warmup and cover seven uploads.

| 19 PUTs per photo | Peak simultaneous PUTs | First PUT to last response | Whole handler |
| --- | ---: | ---: | ---: |
| Sequential | 1 | 504 ms | 751 ms |
| Original first, then four variants at a time | 4 | 158 ms | 392 ms |

## Cosmos client lifetime

Run `node bench/cosmos.mjs` (baseline `f02a132`). The benchmark uses the real Azure SDK with an invalid host, makes no queries and times 1,000 request database lookups per batch. It checks the database name and counts distinct SDK clients outside the timed section. Medians cover 11 batches after one warmup.

| Database setup per 1,000 requests | Distinct clients | Median |
| --- | ---: | ---: |
| New client per request | 1,000 | 1.916 ms |
| Shared database per process | 1 | 0.011 ms |

The local CPU saving per request is small. The shared client also retains SDK connection pools and caches, following [Microsoft's lifetime guidance](https://learn.microsoft.com/en-us/azure/cosmos-db/best-practices-javascript#sdk-usage). Network effects were not measured.

## Image library

Run `node bench/images.mjs` (baseline `9190726`). A mock Cosmos container applies the requested bounds to 1,000 uploads with 18 variants each. The benchmark exercises the router or last-upload handler, including the mock's JSON round trip and response serialization. It checks the actual records returned. Medians cover 11 calls after a warmup.

| Request | Rows returned by mock Cosmos, before → after | Response bytes, before → after | Local median, before → after |
| --- | ---: | ---: | ---: |
| Gallery, first 48 images | 1,000 → 49 | 1,656,801 → 78,500 | 5.369 → 0.281 ms |
| Image at index 750 | 1,000 → 1 | 1,658 → 1,658 | 3.733 → 0.015 ms |
| Latest upload | 1,000 → 1 | 1,618 → 1,618 | 3.733 → 0.007 ms |

The page uses one lookahead record. The returned row count measures data entering Mage. Cosmos may still process skipped rows for [OFFSET LIMIT](https://learn.microsoft.com/en-us/cosmos-db/query/offset-limit) and scan the library for [substring searches](https://learn.microsoft.com/en-us/cosmos-db/query/contains). Measure request units on a representative container before drawing billing conclusions.
