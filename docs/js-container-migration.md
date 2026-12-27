# JS container packets and reusable indexes

Container parsing, indexing, source clocks and packet selection belong to JS for
MP4/MOV/fMP4, FLV, admitted MPEG-TS, Matroska/WebM and Annex-B elementary streams. WebCodecs and
packet-fed WASM receive the same packets and index; decoder selection does not
select another demuxer. AVI, MPEG-PS and elementary MPEG video retain the
FFmpeg container backend. Removed MOV/Matroska/TS demuxers are not fallback
routes for rejected JS inputs.

For automatic WASM playback of AVC, HEVC and VVC, a single-configuration picture of at most 960×576 pixels
with one observed first-packet slice, one tile, wavefront disabled and indexed timing up to about 30 fps
uses at most two decoder threads. Both CPU budget recovery and VVC live tuning respect this cap.
Progressive FLV/TS opens can establish cadence when their index finishes. Manual VVC settings keep their
independent thread and frame-context counts.

During a random-access seek, WASM may skip conversion before a known, non-colliding packet PTS.
If that floor is missing from actual output, seek retries from the same anchor without the threshold.
Unknown identities and colliding clocks use the output-led path. Only discarded buffers can be recycled.
WebCodecs waits at the bounded input window and wakes on output or failure, with no per-packet timer.

## Admitted combinations

| Container | Video | Playback and analysis boundary |
| --- | --- | --- |
| 188-byte TS | H.264 / HEVC Main / Main10 | Browser or packet WASM; exact analysis additionally requires verified coding layout, source clocks and a safe reference chain. |
| 188-byte TS | MPEG-2 frame pictures | Packet WASM playback; no new exact block/QP analysis capability. |
| Matroska | H.264 / HEVC Main / Main10 | Browser or packet WASM and independent packet analysis under the existing codec limits. |
| Matroska/WebM | VP8 / VP9 | Browser or packet WASM; packet statistics do not imply block/QP support. |
| Matroska | FFV1 | Packet WASM with admitted configuration and source-plane geometry; no block/QP analysis. |
| WebM | AV1 temporal units | Packet playback preserves hidden/show-existing inputs; no exact one-AU picture identity. |
| Annex-B | H.264 / HEVC / VVC | Access-unit byte ranges and picture order for playback, stepping and independent bitstream analysis. |
| MP4/MOV/fMP4 | Supported visual sample descriptions | JS sample tables drive browser or packet WASM; multiple descriptions retain the conservative software policy. |

Finite static stream/configuration rules are checked by the corresponding
adapter. Dynamic/live TS, unsupported field layouts, linked/multiple/laced or
invisible Matroska arrangements and unverified codec/container combinations
remain outside admission. Multi-slice AVC and MBAFF TS playback can preserve
actual decoded pictures while recording `exactPictureMapping:false`; playback
success does not authorize exact analysis. AV1, FFV1 and MPEG-2 playback likewise
do not inherit H.264/HEVC block capability.

Current parser provenance is defined by `shared/media/mediabunny-version.ts`;
TS and Matroska index schemas/builds are owned by
`shared/media/indexing/ts-packet-index.ts` and
`shared/media/containers/matroska-packet-index.ts`. Release locks and actual core
capability manifests define the consumed artifacts. Historical pins and initial
migration matrices are not current support tables.

Mediabunny 1.66 exposes input track ordinals. For MP4 the selected video
ordinal counts video handlers with a media clock and a nonempty visual sample description.
It resolves to the corresponding `tkhd` ID for `trex`/`tfhd`. Fragmented MP4 still
requires exactly one declared video handler. TS uses the PID and stream type from the
program map. Matroska uses the sole video TrackNumber and matches packet
locators to the independently parsed frame payload offsets. Parser upgrades
invalidate these cached indexes. They leave source versions and annotations intact.

## Elementary streams

The supported filename extensions are `.h264` / `.avc`, `.h265` / `.hevc` and
`.h266` / `.vvc`. Detection uses Annex-B start codes and parameter-set headers. When a leading
SEI delays the parameter sets, probes scan in bounded chunks up to 32 MiB.
The source must start with a random access picture and use a single layer and
stable parameter sets. The parser rejects unsupported picture layouts such as
interlaced AVC/HEVC, AVC slice groups and VVC gradual decoder refresh.

The index separates compressed access units from their picture order. It assigns
a playback timeline using nominal AVC/HEVC/VVC SPS timing when available and 30 fps
otherwise. Track information shows the chosen rate and its origin. Raw PTS/DTS
remain unknown. Local files over 4 MiB can present the first random-access picture
and continue scanning in the background. Only a validated complete document can
be exported from the playback worker. An independently read, sealed Annex-B index
supplies the same playback clock and AU ordinals to analysis. The core receives the
derived display time with unknown DTS, and matches output by AU and that display
time. The analysis panel can also plot decode order on a separate clock derived from AU and the same
nominal rate. This coordinate is calculated from the current index, with the
serialized source timing fields kept as unknown. Frame
analysis still requires a verified single-picture layout and a closed anchor
within the existing decode budget.

Local files and external Range URLs use the shared JS scanner. The media library
builds a version-bound index on the server and reuses its byte ranges on playback.
Installed Chromium PWAs advertise the same six extensions for OS launch.

## Identity, clocks and ownership

TS locators are opaque packet locators, not payload byte offsets. Transport
validation and PES-header parsing consume the same forward blocks as picture
enumeration, preserving original 90 kHz ticks and explicit missingness. Derived TS
presentation timestamps cannot mint exact picture identity. Matroska retains
original cluster/block clocks and TimestampScale; raw DTS remains null and is
never replaced with PTS. Payload reads verify the selected locator, size,
timestamp and configuration against the source-owned index.

Playback, local analysis and server analysis each own their reader, container
cursor, abort state and decoder. Metadata reuse borrows no playback seek state.
Independent analysis success, failure and cancellation preserve the committed
playback picture and position. Source/build/configuration/AU identity prevents
old FFmpeg or incompatible JS cache documents from aliasing current pictures.

## Persistent reuse and rebuilding

Self-reported completeness, packet counts and checksums do not prove a complete
scan. Runtime indexes are sealed after complete enumeration or verified delivery
through the application's own source-bound library protocol.

- Local opens use a session-local source identity. File name, size and mtime do
  not authenticate a cached packet table. Eligible TS can begin with a verified
  playback prefix and resume the same scanner. The prefix cannot authorize exact
  analysis. See [startup and library delivery](unified-indexing.md#current-behavior).
- Library indexes bind media ID/version/size, selected stream, parser build and
  integrity. The server validates source version before and after scanning and
  owns the persistent seal. Self-asserted complete JS uploads are rejected.
- Library consumers bind the content URL to the application's origin and source version.
  The index endpoint resolves the ready file, and the consumer validates the returned
  document or contiguous TS progress batches against the expected version and
  byte size before using packet offsets. A partial timeline never seals an index.
  Index redirects are rejected. Corrupt or incompatible documents rebuild with
  JS. A missing required library index does not trigger a client full-track scan
  or a whole-container WASM fallback.

Index terminal state and retained-source integrity remain separate; see
[container recovery](container-recovery.md). IO/version errors, cancellation,
unsupported layouts and resource limits retain their explicit failure category.
A full first scan can read substantial payload data. Logical read counters,
underlying filesystem/Blob IO, decoded queue memory and process RSS describe
different costs and must not be substituted for one another.

## Verification and historical evidence

```sh
node scripts/run-tests.mjs --case node-js-container-index,node-js-container-matrix,node-js-container-server-cache
node scripts/run-tests.mjs ci-analysis-matrix-js-containers --engine chromium
node scripts/run-tests.mjs ci-analysis-matrix-js-containers --engine webkit
```

The registered cases verify complete native-visible pixels, EOF, seeks, raw
clocks, independent readers, corruption, cache reuse and cancellation. Full
codec/container assertions and required selections live in the unified test
manifest; packet statistics are not an exact-picture oracle.

[Final migration evidence](evidence/demux-removal/final/README.md) preserves the
original functional checks, first-scan IO cost and unresolved headless Chromium
throughput/seek-tail observations. The earlier
[TS product matrix](evidence/js-ts-product-route.json),
[initial CI matrix](evidence/js-ts-product-route-ci-initial.json) and
[artifact comparison](evidence/js-ts-core-provenance-comparison.json) retain their
negative performance results and distinct local/CI playback bytes.
[Reuse evidence](evidence/js-container-reuse.json) records its own historical
revision and acceptance limits. None of these earlier measurements certifies
current performance, physical hardware decoding or display scanout.

MP4/MOV inspector metadata comes from the same JS demux result as playback: original video/audio `mdhd` time bases, audio presence and header-derived audio properties. Playback index schema 2 persists these facts and validates them on import. Duplicate presentation timestamps retain all decode-order packets, expose unique display timestamps with an index warning (one displayed frame per colliding timestamp, and non-monotonic decoder outputs in colliding streams are skipped rather than crashing), and remain rejected as `ambiguous-picture-identity` for exact bitstream analysis. The browser retains them privately until inspection is enabled; showing the inspector never reparses missing MP4 headers, reads audio packets or creates an audio decoder. FFmpeg WASM may decode the compressed video packets, but does not demux MP4/MOV.
