# Local performance checks

These measurements use Node 24.22.0 on an Apple M4. They exercise Mage locally without credentials, production data or remote requests. Timings vary with host load. The delays and database fixtures are synthetic, so results do not predict production latency or Azure charges.

Run each script from Mage after `npm ci`. To repeat a comparison, use the same harness on both commits with each revision’s lockfile. Substitute the baseline or corresponding change revision below. Use a fresh temporary directory for each revision and remove it after the run. The first baseline is `5e70122`.

```sh
revision=5e70122
snapshot=$(mktemp -d)
git archive "$revision" src package.json package-lock.json | tar -x -C "$snapshot"
cp -R bench "$snapshot/"
(cd "$snapshot" && npm ci --ignore-scripts --no-audit --no-fund)
node "$snapshot/bench/uploads.mjs" ../chrismcleod.photos/src/assets/images/blog/og-preview.jpeg
node "$snapshot/bench/cosmos.mjs"
node "$snapshot/bench/images.mjs"
node "$snapshot/bench/metadata.mjs"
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

## Metadata and event loop

Run `node bench/metadata.mjs` (baseline `800275a`). The script creates deterministic 4,000 × 3,000 pixel fixtures outside the timed section. Each run includes a warmup followed by 11 reads per format. Results below are the medians of five runs alternating baseline and updated code. The second timing measures when a `setImmediate` scheduled just before extraction gets to run. It measures responsiveness to another callback on this workload, not total request latency.

| Input | Extraction time, before → after | Callback wait, before → after |
| --- | ---: | ---: |
| JPEG, 12,183,773 bytes | 1.473 → 0.467 ms | 1.499 → 0.044 ms |
| PNG, 36,066,826 bytes | 5.934 → 0.162 ms | 6.131 → 0.019 ms |

The old PNG path read the whole file and then called a nonexistent `pngMetadata.read` function. Its timing includes that failure on every attempt. The updated path succeeded on every attempt. The JPEG benchmark checks the capture timestamp. The upload tests additionally exercise camera tags, both PNG date spellings and missing or invalid dates.

[Sharp metadata](https://sharp.pixelplumbing.com/api-input/) reads headers asynchronously. JPEG EXIF tags retain the existing parser's names and conversions. PNG date extraction accepts the [standard Creation Time field](https://www.w3.org/TR/png-3/#11keywords) and `creation_time` when present in the header. Text stored after the PNG image data may be unavailable. Mage falls back to upload time.
