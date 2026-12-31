# Sizing a server

How much CPU and RAM a Bunryu server needs. Use it to choose a machine before you install
([Native install](3-install.md)); the supported ceilings are in
[Capacity and limits](1-introduction.md#capacity-and-limits).

CPU is in **vCPUs**: 1.0 is one vCPU fully busy, and a GCP vCPU is one hyperthread. The
costs come from two GCP machine types:

- **`n2d`** (AMD EPYC Milan, Ubuntu 24.04): what production runs now, with
  [our own FFmpeg build](../4-reference/3-design-decisions.md#our-own-ffmpeg-build-sends-youtube-larger-rtmp-chunks).
  Read from the server itself while it was live, 26-27 and 30-31 December 2026.
- **`n2`** (Xeon 2.8 GHz, October 2026): a loopback benchmark, and production before that. Still the
  only source for video encodes and for copy outputs on an SRT input.

## What production uses

One `n2d-highcpu-2` (2 vCPUs, 2 GB) with three loads, every output to YouTube:

|                               |     15 RTMP inputs | The same and a bonded SRT input |             3 SRT inputs and 1 RTMP |
| ----------------------------- | -----------------: | ------------------------------: | ----------------------------------: |
| Measured for                  |               16 h |                             6 h |                                32 h |
| Received by the inputs        |           133 Mbps |                        142 Mbps |                             49 Mbps |
| Outputs                       | 15 copy, 8-11 Mbps |  The same and 1 audio re-encode | 1 copy, 3 audio re-encodes (one 4K) |
| FFmpeg, all outputs           |               0.16 |                            0.29 |                                0.32 |
| SRS                           |               0.13 |                            0.13 |                                0.01 |
| Goryu                         |               0.02 |                            0.10 |                                0.38 |
| The Node process              |               0.01 |                            0.01 |                                0.01 |
| Kernel network work (softirq) |               0.14 |                            0.19 |                                0.15 |
| **Whole server, vCPU**        |           **0.41** |                        **0.63** |                            **0.81** |
| Busiest minute                |               0.59 |                            0.82 |                                1.29 |
| RAM, with the OS              |             985 MB |                         1013 MB |                              759 MB |

The whole server is the kernel's own count. The rows add up to a little more, because network work
done while a process runs can be counted in both.
**The dashboard of version 3.3.0 and older shows a lower host CPU** (0.28, 0.49 and 0.71 here),
because it leaves out softirq, the kernel's work for network packets. No UDP packets were dropped.

## Costs

### Outputs

What the output's own FFmpeg uses; the [estimate](#estimating) adds its share of SRS and the kernel.

| One output at about 8 Mbps                                      | RTMP input |      SRT input |      RAM |
| --------------------------------------------------------------- | ---------: | -------------: | -------: |
| Copy (video and audio copied)                                   | 0.011 vCPU |      0.04 (\*) | 30-45 MB |
| Audio re-encode (a track selected, e.g. `T1`)                   |  0.13 (\*) | 0.10-0.13 vCPU | 47-52 MB |
| Reads a [shared encode](../2-usage/2-outputs.md#shared-encodes) | 0.011 (\*) |     0.011 (\*) |    35 MB |

(\*) Not measured on the `n2d`. Copy from SRT is the `n2` benchmark's 0.03, when outputs read from
SRS and not Goryu, plus sending. Audio re-encode from RTMP cost less than from SRT on the `n2`, so
the SRT figure is a safe one. An output that reads a shared encode is a copy output on an RTMP input.

- **15 copy outputs cost the same each as one:** 0.009-0.011 vCPU. An 11 Mbps one used no more than an
  8 Mbps one.
- **Sending is cheap now.** An 8 Mbps copy output to YouTube cost 0.036 vCPU on the `n2` with
  FFmpeg's 128-byte RTMP chunks and costs about 0.01 on the `n2d` with 4096-byte ones. Copy outputs to
  two platforms that ask for large chunks themselves cost 0.006 on the `n2`. Part of the difference
  may be the machine. A platform that asks for none, other than YouTube, still costs about 0.004 vCPU
  per Mbps.
- **Outputs of one pipeline with the same encode** pay for it once, about 0.13 vCPU for an audio
  track, and then cost the same as a copy output.

### SRT readers have a ceiling

Goryu sends to all readers, of all SRT inputs, from **one thread**: about **1.2 Gbit/s in
total** on a laptop (Intel i5-10210U), and past that every reader of every SRT input loses
packets ([Goryu's load test](https://github.com/live-miracles/goryu/blob/master/docs/3-operations/1-reliability.md#how-many-readers):
100 readers on one 10 Mbit/s stream, 1.4 cores). A reader is each output that reads an SRT
input directly (about 150 such outputs at 8 Mbit/s reach that figure), plus the preview, probes
and Switcher. Outputs that use a [shared encode](../2-usage/2-outputs.md#shared-encodes) read
it from SRS over RTMP and do not count; the encode itself is one reader.

### Video encodes

`720p` down-converts a 1080p input, `1080p` a 4K input, and `vertical_rotate` and
`vertical_blur` are applied to a 1080p input. Both production feeds are 50 fps.

These are from the `n2`; the `n2d` has not run one.

| Encode, with its usual input   |                                   vCPU |        RAM |
| ------------------------------ | -------------------------------------: | ---------: |
| `720p` from 1080p50            |                                   2.05 | 270–280 MB |
| `vertical_rotate` from 1080p50 |                         about 1.5 (\*) |     340 MB |
| `vertical_blur` from 1080p50   |                         about 1.5 (\*) |     350 MB |
| `1080p` from 4K50              | 5.94 on 8 vCPUs; does not keep up on 4 | 930–940 MB |

- `720p` is one encode of the live feed, sent to YouTube for 60 s at 1.0x speed. At 30
  fps the benchmark gave 1.1–1.7, so the cost grows with the frame rate.
- (\*) The vertical encodes were measured only on a development machine (1.45 vCPU from
  a generated 1080p50 file, 2.15 from 4K50), not on the `n2`. They halve 50 fps to 25.
- `1080p` from the 24 Mbps 4K50 feed ran at 1.0x on an 8-vCPU `n2`, which leaves that
  host about 90% busy, so plan on 10 or more vCPUs. On 4 vCPUs it ran at 0.53–0.58x and
  after about 20 s the SRT pull broke (`Packet corrupt`, `Input/output error`) because
  FFmpeg read too slowly. Decoding the 4K50 feed alone takes 1.83 vCPU.

### Fixed and ingest

- The Node process uses about 1% of a vCPU and 120–220 MB, SRS 31–92 MB and Goryu
  12–25 MB. The 24 hours of SRT charts add about 1.3 MB to Node for each SRT link (a bonded
  input has one per leg).
- SRT ingest costs Goryu about **0.01 vCPU per Mbps** of the input, bonding and one reader
  included: 0.09 for one bonded 9 Mbps input, 0.23 with a second, plain one, and 0.38 with a
  bonded 22 Mbps one as well. Its receiving thread uses the most. RTMP ingest costs SRS a tenth of
  that, about **0.001 vCPU per Mbps** with one reader each: 0.125 for 15 inputs of 133 Mbps in total.
- A pipeline with [backup on](../2-usage/1-publishing.md#backup-input) adds one copy FFmpeg, the
  Switcher: about 30 MB of RAM and a few percent of a vCPU for an 8 Mbps input (an
  estimate from the spike runs, not a benchmark), plus about 200 ms of latency on SRT inputs.
  Count it with the outputs.
- On the `n2`, a live event (one RTMP and one SRT input, 17 Mbps in; 21 outputs on average, copy
  and audio re-encode) used **1.07 vCPU on average and 2.40 at the peak**, and 1.15 GB
  of RAM (1.28 GB at the peak), without the kernel's network work. The peak was more than twice the
  average.

## Estimating

1. Add up:
   - the base: **0.1**;
   - the inputs: **0.01** × the Mbps of all SRT inputs + **0.001** × the Mbps of all RTMP inputs;
   - each video encode, if any (table above);
   - each audio re-encode: **0.15**, once per shared encode;
   - each output: **0.02** (copy from an RTMP input, or reading a shared encode) or **0.05** (copy
     from an SRT input). An output with an audio re-encode of its own is only the 0.15 above.
2. Divide by **0.7**: a live event must not run the host flat out, and an encode that
   cannot keep up falls behind real time.
3. Round up to a whole number of vCPUs, at least 2.

This is for outputs of up to about 10 Mbps. For the three loads above, step 1 gives 0.53, 0.78 and
0.99, and the server used 0.41, 0.63 and 0.81.

For RAM, add 0.6 GB for the system and services, the RAM of each video encode, about 35 MB per copy
output (45 MB from an SRT input) and 60 MB per audio re-encode.

Examples, with one 8 Mbps input and every output sending 8 Mbps:

| Workload                                             | vCPUs |    RAM |   Egress |
| ---------------------------------------------------- | ----: | -----: | -------: |
| 20 copy outputs, RTMP input                          |     2 | 1.5 GB | 160 Mbps |
| 100 copy outputs, RTMP input                         |     4 | 4.5 GB | 800 Mbps |
| 200 copy outputs, RTMP input                         |     6 |   8 GB | 1.6 Gbps |
| 100 outputs sharing one audio re-encode, SRT input   |     4 | 4.5 GB | 800 Mbps |
| 100 copy outputs, SRT input                          |     8 | 5.5 GB | 800 Mbps |
| 20 outputs, each with an audio re-encode of its own  |     5 |   2 GB | 160 Mbps |
| 100 outputs, each with an audio re-encode of its own |    22 |   7 GB | 800 Mbps |

**Do not run an event on these numbers alone.** The rows with 100 and 200 outputs multiply what up to
16 outputs cost on a server that was at most 40% busy. A vCPU does less work when its twin hyperthread
is busy too, so many outputs can cost more each. Until a run with many outputs has been measured,
take twice the vCPUs for a big event (12 for 200 copy outputs), and try the real number of outputs on
the machine first. The `highcpu` machine types have 1 GB of RAM per vCPU, so with copy outputs RAM
often decides the size. Check the machine type's egress cap too.

## The dashboard at the supported ceiling

Measured on the isolated test stack ([Development](../4-reference/2-development.md)) on
an 8-core laptop shared with other work: 50 pipelines, each with a live 720p RTMP input
(a looped clip, stream copy) and 10 copy outputs, so 500 outputs, all running. The
outputs are a stand-in for FFmpeg that reports progress and sends nothing, so FFmpeg's
own CPU and RAM are not here (see [Outputs](#outputs)). These numbers are the cost of
the control plane and the dashboard.

| Measure                                                | Result                                                                                                                                                 |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Control plane with one dashboard open                  | about 17% of one core, 251 MB RSS                                                                                                                      |
| `/api/health`, fetched every 5 s by each dashboard     | 296 KB, 18 KB gzipped, about 30 ms to produce                                                                                                          |
| `/api/config`                                          | 149 KB, 11 KB gzipped                                                                                                                                  |
| Dashboard first render (headless Chrome, same machine) | 0.7-0.8 s (one run of four took 1.3 s), about 9,100 DOM nodes                                                                                          |
| Overview page length                                   | about 28,000 px (about 32 screens): 50 input rows, then 500 output rows                                                                                |
| Status view (50 pipelines, 501 outputs)                | one screen at 1920×1080, 935 DOM nodes; a poll that finds nothing new takes about 16 ms (worst of 20: 27 ms), a full rebuild about 36 ms (worst 56 ms) |

What the dashboard shows at that size:

- The header totals (48 of 50 inputs live, 480 of 500 outputs healthy, 20 flagged) and
  the sidebar's pipeline groups and status dots show a problem without scrolling. With
  two inputs taken offline, those two pipelines turned yellow in their groups.
- The **Issues** tab narrows the output list to the affected outputs, each with its
  reason ("Output is running but input is not live").
- A pipeline's own view shows its 10 outputs on one screen.

Each table has a search box for names; the page itself is long, see [Known issues](../3-operations/5-known-issues.md#the-overview-is-one-long-page).

## Limits of these numbers

- **At most 16 outputs on the `n2d`,** all to YouTube, and the 15 copy outputs each had an input of
  their own, so many outputs on one input are not measured there. The figures per output are
  averages; an audio re-encode's busiest minute was up to 1.5 times that.
- **Two machine families,** `n2d` and `n2`, not compared with the same load. Do not use shared-core
  types (`e2-micro`, `e2-small`, `e2-medium`) for live work: their CPU is burstable and throttles
  under a sustained encode.
- **4K on the `n2`,** before the larger chunks: an audio re-encode output measured 0.17–0.18 vCPU and 56–61 MB, and SRS spent
  about 0.03 vCPU per 20 Mbps reader. The memory watchdog allows twice the RAM for a 4K
  input ([Reliability](../3-operations/4-reliability.md)).
- **Not measured:** previews, and outputs that share an encode on the `n2d`.

Why this is a table and not a calculator in the dashboard:
[Design decisions](../4-reference/3-design-decisions.md#sizing-guidance-is-a-measured-table-not-a-calculator).
