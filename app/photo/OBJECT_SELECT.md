# Object selection (Photo)

**Select tool → Object** (key **W**). Hover tints the object under the cursor; a click selects it
and exposes **Tab** / `1 · 2 · 3` to cycle SAM's three nested granularity masks (part, object, whole)
with zero extra inference; **Shift** click adds another object (inside the current object's box: one
more positive `+` point); **Alt** click subtracts (inside the current object: negative `-` point; on
any existing pin: removes that click); a drag selects the object in the box. **Subject** (`Shift S`)
selects the main subject; **Refine** redoes any active selection's edges with the background remover's
model (hair, fur, thin parts). The AI model menu also offers **Hover preview**, **Sample (All layers /
Layer)**, and **Device (Auto / CPU)**. The result is an ordinary selection (`{kind: "px"}`: a soft
mask of the object's box plus its outline for the ants), so Delete, Copy/Cut to layer, Mask from
selection, Edge (Expand/Contract/Feather), Fill, Adjust, crop, invert, Shift/Alt with the other
shapes and undo all work seamlessly. Everything runs in the browser: `objsel.js` (page) and
`objsel-worker.js` (worker); the models come from this site only (`../models/`, see
`../models/README.md`), same cache and checks as the background remover.

## Tiers (all Apache-2.0, code and weights)

| Tier | Model | Download | Needs |
|---|---|---|---|
| **Fast** | SAM 2.1 tiny (encoder fp16 with 8-bit MatMul weights, decoder fp16) | 55 MB | anything (WebGPU, else CPU) |
| **Max** | SAM 2.1 large (encoder fp16 + 8-bit MatMul) with **2-pass SAM-HQ2 edge cascade** on both clicks and boxes: SAM 2.1 large's decoder selects the cohesive connected object (preferring whole objects over tiny sub-parts while preserving `Tab` / `1 · 2 · 3` scope cycling), then SAM-HQ2's high-res decoder refines the object's tight bounding box (+15–25 ms, gated on ≥ 0.75 overlap and click preservation). Also tested `onnx-community/sam3-tracker-ONNX` (2026-12): `q4f16`/`q4` 4-bit weights introduced speckles/holes on whole objects vs 8-bit SAM 2.1 large, and `int8` fell back to CPU (`32.8 s` vs `0.23 s`). | 272 MB | WebGPU with 16-bit floats (as High detail) |

Subject and Refine use the background remover's model (BiRefNet, `bg.js`, the quality chosen there; asks
before its download if it isn't on the device yet).

Rule: permissive licence for code **and** weights (Apache-2.0 / MIT / BSD). The choice of GPU or CPU is the
background remover's (`quickcut.photo.bgep`); the tier is remembered in `quickcut.photo.osq`.

## Candidates and licences (checked 2026-11-09)

Tested (code and weights both permissive):

| Model | Released | Code | Weights | Encoder input | Size in the browser (encoder 4-bit + decoder fp16) |
|---|---|---|---|---|---|
| SAM 2.1 tiny / base+ / large | 2024-09 | Apache-2.0 ([sam2](https://github.com/facebookresearch/sam2)) | Apache-2.0 ([HF](https://huggingface.co/facebook/sam2.1-hiera-large)) | 1024² | 29+12 / 55+12 / 141+12 MB |
| SAM-HQ2 large (HQ-SAM 2) | 2024-11 | Apache-2.0 ([sam-hq](https://github.com/SysCV/sam-hq/tree/main/sam-hq2)) | Apache-2.0 ([HF lkeab/hq-sam](https://huggingface.co/lkeab/hq-sam)) | 1024² | 141+13 MB |
| EdgeTAM | 2025-01 | Apache-2.0 ([EdgeTAM](https://github.com/facebookresearch/EdgeTAM)) | Apache-2.0 ([HF](https://huggingface.co/facebook/EdgeTAM)) | 1024² | 10+12 MB |
| MobileSAM | 2023-06 | Apache-2.0 ([MobileSAM](https://github.com/ChaoningZhang/MobileSAM)) | MIT ([HF card](https://huggingface.co/dhkim2810/MobileSAM)) | 1024 long side | 14+12 MB |
| EfficientViT-SAM L0 / L1 | 2024-02 | Apache-2.0 ([efficientvit](https://github.com/mit-han-lab/efficientvit)) | Apache-2.0 ([HF](https://huggingface.co/mit-han-lab/efficientvit-sam)) | 512 long side | 62+12 / 87+12 MB |

Excluded or not used, with the reason:

| Model | Why |
|---|---|
| **SAM 3** (2025-11) / **SAM 3.1** (2026-03) | Meta's own ["SAM License"](https://github.com/facebookresearch/sam3/blob/main/LICENSE) (updated 2025-11-19): royalty-free use and redistribution, but with field-of-use bans (ITAR, military, nuclear, espionage…), a ban on reverse engineering, an indemnity, termination if you sue Meta, and Meta may change the terms at any time; the weights are gated (manual approval on [HF facebook/sam3](https://huggingface.co/facebook/sam3), [facebook/sam3.1](https://huggingface.co/facebook/sam3.1)). Not an Apache/MIT/BSD-like licence, so out (and 848 M parameters, too big for a browser anyway). Not measured: the gated weights can't be downloaded without accepting it. |
| **EfficientSAM3** (2026) | Apache-2.0 distilled edge students (RepViT / TinyViT, 5M–21M params): reported ~64.8–66.3% COCO mIoU, trailing SAM 2.1 large (75.4% mIoU@1) + SAM-HQ2 box decoder (90–96% fine-detail box IoU). |
| EdgeSAM | NTU S-Lab License 1.0 (non-commercial) |
| ZIM (matting, NAVER) | repo LICENSE is CC BY-NC 4.0, the HF card says CC BY 4.0: conflicting, out |
| MatAnyone / MatAnyone 2 (2026) | NTU S-Lab License 1.0 (non-commercial) |
| SegNext (CVPR 2024), SimpleClick, FocalClick / ClickSEG | code MIT (ClickSEG's page also says Apache), weights on Google Drive with no licence: unclear, out. (They are also click-only models that re-run the whole network per click.) |
| Inter2Former (2025) | no licence file |
| SAM-REF (CVPR 2025), HRSAM, NTClick | no released code / licence found |
| RepViT-SAM, TinySAM, SlimSAM, EfficientSAM, EfficientTAM, Light HQ-SAM, SAM 2.1 small, EfficientViT-SAM XL | permissive (RepViT-SAM: not verified) but not measured here: time went to the models above. EfficientSAM's decoder takes no previous-mask input. |
| ViTMatte (MIT) / BiRefNet-matting as a refiner | not tested as a refiner (needs a trimap / a crop pass); the guided-filter refinement below was measured instead |

No published, measured comparison against Photoshop's Object Selection or Select Subject was found
(papers, benchmarks; only forum posts and reviews).

## How it was measured

- **Sets** (downloaded for the test, deleted afterwards): the standard interactive-segmentation sets
  GrabCut (50), Berkeley (100), DAVIS-345 (345) and COCO-MVal (every 8th of 800 = 100), and the HQSeg-44K
  test sets for fine detail: DIS5K validation (every 3rd of 470 = 157), ThinObject-5K test (every 3rd of
  500 = 167), COIFT (every 2nd of 280 = 140), HRSOD test (every 3rd of 400 = 134). Pictures over 2048 px were
  scaled to 2048 on the long side (ground truth with them). HQ-SAM 2 was trained on HQSeg-44K's *training*
  split; these are its test/validation splits.
- **Clicks** (the RITM / SAM protocol): each click goes to the centre of the largest wrong region (positive in
  a missed part, negative in an extra part); all clicks so far plus the previous low-resolution mask go in;
  the first click asks for three masks and takes the one the model scores best. **NoC@85 / NoC@90** = clicks
  to reach IoU 0.85 / 0.90 (20 if never). **mIoU@1** = after one click. **Box** = the tight ground-truth box.
  **BIoU** = boundary IoU (Cheng et al. 2021, band 2 % of the diagonal), the HQ-SAM edge measure.
- PyTorch fp32 for the model tables (CPU, or the RTX 5080 when the shared GPU lock was free); the shipped
  4-bit ONNX files through the browser pipeline for the quantisation rows; the real worker in headless
  Chrome (WebGPU, RTX 5080) for speed, memory and browser quality.

## Results (PyTorch fp32, same subsets for every model)

Clicks: **NoC@85 · NoC@90 · mIoU@1** (fewer clicks / higher IoU = better):

| Model | GrabCut | Berkeley | DAVIS | COCO-MVal |
|---|---|---|---|---|
| SAM 2.1 tiny (**Fast**) | 1.42 · 1.48 · 0.796 | 1.39 · 1.89 · 0.806 | 3.39 · 4.57 · 0.679 | 2.61 · 3.74 · 0.634 |
| SAM 2.1 large (**Max**, clicks) | 1.42 · 1.44 · 0.805 | 1.31 · 1.59 · 0.804 | 2.99 · 4.29 · 0.761 | 2.21 · 3.62 · 0.754 |
| SAM-HQ2 large, official (HQ mask added) | 2.52 · 2.58 · 0.392 | 2.52 · 3.00 · 0.461 | 4.13 · 5.43 · 0.375 | 3.46 · 4.96 · 0.462 |
| EdgeTAM | 1.72 · 1.84 · 0.644 | 1.61 · 1.95 · 0.683 | 4.06 · 5.25 · 0.484 | 3.11 · 4.92 · 0.567 |
| MobileSAM | 1.52 · 1.54 · 0.793 | 1.45 · 2.55 · 0.774 | 4.51 · 5.53 · 0.620 | 2.82 · 4.41 · 0.661 |
| EfficientViT-SAM L0 | 1.38 · 1.52 · 0.845 | 1.49 · 2.57 · 0.779 | 4.84 · 6.26 · 0.638 | 3.25 · 5.21 · 0.664 |
| EfficientViT-SAM L1 | 1.48 · 1.50 · 0.821 | 1.51 · 2.20 · 0.780 | 4.77 · 5.94 · 0.652 | 3.03 · 4.83 · 0.700 |

Fine detail (HQSeg-44K test sets): **NoC@90 · box IoU · box boundary IoU**:

| Model | DIS-VD | ThinObject | COIFT | HRSOD |
|---|---|---|---|---|
| SAM 2.1 tiny (**Fast**) | 12.78 · 0.601 · 0.521 | 3.74 · 0.794 · 0.678 | 2.36 · 0.939 · 0.881 | 2.59 · 0.923 · 0.805 |
| SAM 2.1 large (**Max**, clicks) | 12.16 · 0.614 · 0.545 | 3.14 · 0.860 · 0.759 | 1.66 · 0.947 · 0.903 | 2.40 · 0.915 · 0.825 |
| SAM-HQ2 large, official (HQ mask added) | 12.10 · 0.718 · 0.645 | 4.62 · 0.903 · 0.817 | 3.04 · 0.958 · 0.918 | 3.89 · 0.944 · 0.868 |
| EdgeTAM | 14.26 · 0.530 · 0.448 | 5.12 · 0.634 · 0.519 | 3.29 · 0.920 · 0.847 | 3.35 · 0.919 · 0.774 |
| MobileSAM | 14.51 · 0.561 · 0.466 | 5.29 · 0.636 · 0.528 | 4.16 · 0.893 · 0.824 | 3.36 · 0.915 · 0.803 |
| EfficientViT-SAM L0 | 15.33 · 0.618 · 0.534 | 4.95 · 0.787 · 0.678 | 2.97 · 0.939 · 0.884 | – |
| EfficientViT-SAM L1 | 15.17 · 0.624 · 0.543 | 4.97 · 0.804 · 0.697 | 2.89 · 0.945 · 0.892 | – |

- **SAM 2.1 tiny** is the best small model on clicks (DAVIS NoC@90 4.57 vs 5.25–6.26 for EdgeTAM,
  MobileSAM, EfficientViT-SAM L0/L1; COCO-MVal 3.74 vs 4.41–5.21) and on boxes of thin objects (ThinObject
  0.794 vs 0.63–0.80). EfficientViT-SAM L0 has the best first click on GrabCut (0.845) but needs the most
  clicks on DAVIS / DIS. EdgeTAM is the smallest but the weakest after one click (0.48 on DAVIS).
- **SAM 2.1 large** needs fewer clicks than tiny everywhere (DAVIS 4.29, COIFT 1.66 vs 2.36, ThinObject 3.14
  vs 3.74) and its first click is much better (DAVIS 0.761 vs 0.679, COCO 0.754 vs 0.634).
- **SAM-HQ2** as published (HQ mask added to every output) has by far the best **box** masks on fine detail
  (DIS 0.718 vs 0.614, ThinObject 0.903 vs 0.860, HRSOD 0.944 vs 0.915; boundary IoU +0.04 to +0.10) but bad
  **click** masks (DAVIS first click 0.375, NoC@90 5.43). Hence Max = SAM 2.1 large's decoder for clicks and
  SAM-HQ2's for a box. Measured on the 8-bit ONNX files (browser pipeline):

| Max decoder for clicks | NoC@90 GrabCut · Berkeley · DAVIS · COIFT | mIoU@1 DAVIS | box IoU DAVIS · COIFT |
|---|---|---|---|
| **SAM 2.1 large's** (chosen for clicks) | 1.44 · 1.60 · 4.29 · 1.76 | **0.759** | 0.887 · 0.947 |
| SAM-HQ2's, HQ mask off | 1.62 · 1.66 · 4.57 · 1.76 | 0.632 | 0.887 · 0.948 |
| SAM-HQ2's, HQ mask from the 2nd click on | 1.84 · 2.08 · 4.72 · 1.84 | 0.632 | **0.918 · 0.958** |
| SAM-HQ2's, HQ mask always (published; chosen for a box) | 2.62 · 2.95 · 5.41 · 3.11 | 0.372 | **0.918 · 0.958** |

### Quantisation and browser parity

The ONNX export gives the same masks as the PyTorch predictor on the same input tensor (IoU 1.000, box and
click; checked for SAM 2.1 tiny, EdgeTAM, MobileSAM, EfficientViT-SAM L1). The browser resizes the picture
itself (canvas); on its own that changes little (box masks agree at IoU 0.99 on average). The weights:

| SAM 2.1 tiny encoder (40 ground-truth boxes: DIS-VD, COIFT, HRSOD, DAVIS × 10) | Size | Box IoU vs ground truth |
|---|---|---|
| PyTorch fp32 | – | 0.837 |
| fp16 (ONNX) | 67 MB | 0.830 |
| **fp16 + 8-bit MatMul (shipped)** | 42 MB | **0.830** (in Chrome, real worker: 0.836) |
| fp16 + 4-bit MatMul, symmetric / asymmetric | 29 MB | 0.810 / 0.812 (DIS-VD 0.515 vs 0.572) |

4 bits lose 0.02 IoU (0.06 on thin structures), 8 bits nothing, so both tiers ship 8-bit encoders. SAM 2.1
large at 8 bits = PyTorch on the click sets (DAVIS NoC@90 4.29 = 4.29, Berkeley 1.60 vs 1.59). In Chrome
(WebGPU) on 9 photos, Fast's masks vs PyTorch's: box IoU 0.996–0.999 on 7, 0.94 and 0.87 on two thin objects;
click IoU ≥ 0.88 on 8, 0.52 on one where the first click is ambiguous (two of the three candidate masks score
almost the same and the other one wins; fp16 does the same).

### Edges

1. **Guided filter** (always on, no extra download; the maths of `bg.js`, applied within 6 grid cells of the
   model's edge, which measured slightly better than bg.js's uncertainty band; outside it the edge is the
   model's own, anti-aliased, so the inside stays fully selected). Box IoU, 40 per set, SAM 2.1 tiny,
   PyTorch → refined: DIS-VD 0.659 → 0.665, COIFT 0.934 → 0.953, HRSOD 0.935 → 0.939, DAVIS 0.888 → 0.892
   (boundary IoU +0.01 to +0.035). In Chrome, real worker, 40 ground-truth boxes: Fast 0.836 → 0.847, Max
   (SAM-HQ2 box) 0.908 → 0.914.
2. **Refine** (button; BiRefNet on the object's box + 15 %, used only within 2 % of the box diagonal of the
   segmentation's edge). Box IoU / boundary IoU, 40 per set (PyTorch + ONNX BiRefNet):

| | DIS-VD | COIFT | HRSOD | DAVIS |
|---|---|---|---|---|
| SAM 2.1 tiny, box | 0.659 / 0.571 | 0.934 / 0.870 | 0.935 / 0.819 | 0.888 / 0.836 |
| + Refine (BiRefNet 512 = Fast) | 0.767 / 0.727 | 0.951 / 0.912 | 0.963 / 0.914 | 0.909 / 0.850 |
| + Refine (BiRefNet 1024 = High detail) | 0.782 / 0.750 | 0.948 / 0.910 | 0.967 / 0.928 | 0.904 / 0.842 |
| SAM 2.1 large, box | 0.739 / 0.666 | 0.944 / 0.902 | 0.936 / 0.856 | 0.881 / 0.834 |
| + Refine (BiRefNet 512) | **0.793 / 0.744** | 0.957 / 0.919 | 0.958 / 0.904 | 0.897 / 0.835 |

   After one click it helps too (SAM 2.1 tiny: DIS 0.194 → 0.219, HRSOD 0.481 → 0.512, DAVIS 0.697 → 0.714).
   It is the biggest edge gain measured here: fine detail (DIS-VD) +0.11 IoU, +0.16 boundary IoU.
3. **Subject** (BiRefNet on the whole picture) against the segmentation model's best guess for "the whole
   picture" (a full-frame box): BiRefNet 512 IoU 0.83 / 0.85 / 0.97 / 0.86 on DIS-VD / COIFT / HRSOD / DAVIS
   (1024: 0.86 / 0.86 / 0.98 / 0.83); the full-frame box 0.00–0.08. So Subject uses BiRefNet.

## Speed and memory (Chrome 156 headless, WebGPU, RTX 5080, the real worker)

| | Start (cached) | Encoder per picture, warm (1st) | Hover (decode + tint) | Click decode | Full-resolution mask with edges (0.4–10 MP) | GPU memory at peak (whole browser) |
|---|---|---|---|---|---|---|
| **Fast** | 0.9 s | 42–63 ms (159 ms) | 12–16 ms | 11–13 ms | 52–240 ms | +1.4 GB |
| **Max** | 2.0 s | 210–300 ms | 13–15 ms | 11–12 ms | 36–234 ms | +2.6 GB |
| Fast on the CPU (WASM, 8 threads; same PC) | 1.0 s | 2.2 s | 37–44 ms | 34–38 ms | 71–298 ms | – |

Other candidates on the same GPU (4-bit encoders; warm encoder / click decode): EdgeTAM 39–119 / 14 ms,
MobileSAM 57–77 / 13–16 ms, EfficientViT-SAM L0 21–61 / 14–17 ms. A click decodes in well under the 50 ms
budget on the GPU, so hover runs live; the encoder runs once per picture (again only after the picture
changed: a hash of the composite decides). GPU memory is `nvidia-smi` "used" during the run minus before;
other programs move it by ±1 GB.

## Photoshop

No published, measured comparison of Photoshop's Object Selection / Select Subject against ground truth was
found, and Photoshop wasn't run here, so **this does not show that QuickCut beats Photoshop**. What it shows:
the chosen models are the best measured among the permissively licensed ones, and the Max box masks (SAM-HQ2)
and Refine (BiRefNet) add the edge quality measured above; everything runs locally in the browser.

## Verdict

- **Fast = SAM 2.1 tiny, 8-bit (55 MB)**: the best small model measured on clicks and thin objects; runs on
  any WebGPU device and on the CPU.
- **Max = SAM 2.1 large + SAM-HQ2's box decoder, 8-bit (272 MB)**: fewer clicks and a much better first click
  than tiny; SAM-HQ2 masks for a box (fine detail). Needs a 16-bit-float WebGPU GPU.
- **Refine** (BiRefNet on the object's box) for hair and thin parts; **Subject** = BiRefNet on the whole picture.
- Not chosen: EdgeTAM / MobileSAM / EfficientViT-SAM (fewer MB, worse masks), SAM-HQ2's decoder for clicks
  (worse), 4-bit encoders (−0.02 IoU), SAM 3 / 3.1 (licence).

## Worker protocol (`objsel-worker.js`)

- `status` → `{models: {fast|max: {name, size, bytes, cached, unfit}}, gpu}`; `unfit` = why a tier can't run here.
- `init {tier, ep}` → downloads (progress `{stage: "download", loaded, total}`), checks and caches the files, starts
  the encoder and the decoder (WebGPU with the encoder's outputs kept on the GPU and fed straight to the decoder;
  else WASM). `cancel` aborts a download.
- `embed {bitmap, full, key, W, H}`: the document composite (≤ 1024 px) through the encoder; `full` = the
  composite at full size (≤ 40 MP) for the edges. The same `key` (a hash of the composite) twice is free.
- `decode {points: [[x, y, 1|0]…], box, obj, multi, hover}` (document pixels): `hover {pw, ph}` → a tint
  bitmap; else `{mask, x, y, w, h, polys}`: the object's box at full resolution (white + alpha) and its outline.
  `obj` keeps the previous low-res mask for the next click on the same object.
- `outline {alpha, w, h}` (Subject) → box and outline; `blend {sam, bir, w, h, x, y}` (Refine) → the
  selection's and BiRefNet's alpha joined in the edge band, as a new mask and outline;
  a box alone goes to the box decoder when the model has one (Max); `remove {tiers}` → deletes those models (and the runtime
  when no other model uses it); `{idle: true}` after 2 min without work (sessions released; the page ends it).
- Cache Storage `quickcut-models-v1`, same keys and checks as `bg.js`. `bg.js`'s "remove all" keeps the runtime
  while an object-selection model is still on the device.

## Sources

- SAM 2 / 2.1: [paper](https://arxiv.org/abs/2408.00714), [code (Apache-2.0)](https://github.com/facebookresearch/sam2), checkpoints under `dl.fbaipublicfiles.com/segment_anything_2/092824/`, [HF weights (Apache-2.0)](https://huggingface.co/facebook/sam2.1-hiera-large).
- HQ-SAM / SAM-HQ2: [paper](https://arxiv.org/abs/2306.01567), [code (Apache-2.0)](https://github.com/SysCV/sam-hq), [weights (Apache-2.0)](https://huggingface.co/lkeab/hq-sam).
- EdgeTAM: [paper](https://arxiv.org/abs/2501.07256), [code and weights (Apache-2.0)](https://github.com/facebookresearch/EdgeTAM).
- MobileSAM: [code (Apache-2.0)](https://github.com/ChaoningZhang/MobileSAM). EfficientViT-SAM: [code (Apache-2.0)](https://github.com/mit-han-lab/efficientvit), [weights](https://huggingface.co/mit-han-lab/efficientvit-sam).
- SAM 3: [paper](https://arxiv.org/abs/2511.16719), [licence](https://github.com/facebookresearch/sam3/blob/main/LICENSE). EdgeSAM: [repo (S-Lab licence)](https://github.com/chongzhou96/EdgeSAM). ZIM: [repo (CC BY-NC 4.0)](https://github.com/naver-ai/ZIM). MatAnyone 2: [repo (S-Lab)](https://github.com/pq-yang/MatAnyone2). SegNext: [repo](https://github.com/uncbiag/SegNext). Inter2Former: [paper](https://arxiv.org/abs/2507.09612), [repo](https://github.com/YouHuang67/inter2former).
- Benchmarks: GrabCut, Berkeley, DAVIS-345, COCO-MVal via the links in the [SimpleClick README](https://github.com/uncbiag/SimpleClick); HQSeg-44K test sets as mirrored on Hugging Face ([DIS5K](https://huggingface.co/datasets/nobg/DIS5K), [ThinObject-5K](https://huggingface.co/datasets/nobg/ThinObject-5K), [COIFT](https://huggingface.co/datasets/nobg/COIFT), [HRSOD](https://huggingface.co/datasets/nobg/HRSOD)); boundary IoU: [Cheng et al. 2021](https://arxiv.org/abs/2103.16562).
- BiRefNet (Subject, Refine): [code and weights (MIT)](https://github.com/ZhengPeng7/BiRefNet); see `BG_REMOVER.md`.
