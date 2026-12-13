#!/usr/bin/env python3
"""Fetch and prepare the background-remover files (they are too big for the git repo).

    pip install onnx==1.23.2 onnxruntime==1.23.2 onnxconverter-common==1.16.0 numpy
    python models/fetch.py

Downloads pinned upstream files, checks their SHA-256, prepares the model for the browser and
writes them in parts of at most 20 MiB (small enough for any static host or CDN) plus
models/manifest.json, which the page reads. Nothing here is fetched by visitors from anywhere
but the site itself. Re-running is safe: finished files are checked and kept.

Upstream (all permissively licensed):
  * BiRefNet 512×512 (MIT, github.com/ZhengPeng7/BiRefNet), ONNX export by onnx-community
    (huggingface.co/onnx-community/BiRefNet_512x512-ONNX, MIT), fp16.
  * BiRefNet general 1024×1024 (MIT), ONNX export by onnx-community
    (huggingface.co/onnx-community/BiRefNet-ONNX), fp16: "High detail".
  * BiRefNet-matting 1024×1024 (MIT), ONNX export from the BiRefNet v1 release (fp32): soft alpha
    for hair, fur and glass.
  (BiRefNet-portrait "People" and BiRefNet-DIS "Fine detail" were measured and left out: no better
  than High detail, see ../photo/BG_REMOVER.md.)
  * ONNX Runtime Web 1.31.1 WebAssembly binary (MIT, github.com/microsoft/onnxruntime).
  * The upscalers (photo/UPSCALE.md): Fast = 4xLSDIRCompactC3 (Philip Hofmann, CC BY 4.0, architecture
    SRVGGNetCompact from Real-ESRGAN, BSD-3-Clause), Max = SwinIR-L real-world x4 GAN (Apache-2.0 code
    and weights, github.com/JingyunLiang/SwinIR). PyTorch weights -> ONNX in export_upscale.py (needs
    `pip install torch spandrel onnx onnxruntime onnxconverter-common`).
  * Object selection (photo/OBJECT_SELECT.md): Fast = SAM 2.1 tiny, Max = SAM 2.1 large plus SAM-HQ2's
    decoder for boxes, all Apache-2.0 code and weights (github.com/facebookresearch/sam2,
    github.com/SysCV/sam-hq). PyTorch checkpoints -> ONNX in objsel_export.py (needs PyTorch, see there).

Preparation of the model (deterministic):
  1. Split/Concat nodes with more than 8 outputs/inputs are rewritten as small trees: WebGPU lets a
     shader bind only 16 storage buffers, so ONNX Runtime's WebGPU backend can't run a 16-way Split.
  2. Identity nodes on weights are removed (consumers read the weight directly).
  3. MatMul weights are quantised to 4 bits (MatMulNBits, block 32, symmetric): 473 MB → 194 MB,
     same quality on our test set (mask MSE within ±0.02e-3 of fp16).
  0. (fp32 sources, "fp16") converted to float16 first (inputs/outputs stay float32), and the
     Cast-to-float32 nodes inside the graph are pointed at float16 (the converter leaves them,
     which ONNX Runtime rejects as a type mismatch).
  4. ("sum_to_add", all models) the 4-input Sum nodes of the exported deformable convolutions
     become trees of Add. ONNX Runtime's WebGPU backend has no float16 Sum kernel, so these ran on
     the CPU in float32: at 1024² that is 4 × 822 MB per Sum and the run died with std::bad_alloc
     (the 4 GB WebAssembly limit); at 512² they "only" grew the worker to 2.1 GB and cost time.
     As Adds they stay on the GPU. Same maths (a + b + c + d).
"""
import hashlib, json, os, sys, time, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(HERE)
PART = 20 * 1024 * 1024

SOURCES = {
    "ort": {
        "url": "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.asyncify.wasm",
        "sha256": "ca319e9539cd0f1e291cf56074760121eaf39650f5dbf84b6e52c07f4b2944ec",
        "out": "ort/ort-wasm-simd-threaded.asyncify.wasm",
    },
    "birefnet-512": {
        "url": "https://huggingface.co/onnx-community/BiRefNet_512x512-ONNX/resolve/b0b30aff33d009f6bcd7dacdc3cdcf2f8f42175b/onnx/model_fp16.onnx",
        "sha256": "1b254749feb1edf83667a4c9da710cc1962a1980b8d0b2f4432100278c9ac0af",
        # v2 (2026-11-09): + Sum→Add (step 4). v1 (birefnet-512/, without it) stays published
        # unchanged: parts are immutable once uploaded, so a changed file gets a new folder.
        "out": "birefnet-512-v2/model_q4.onnx",
        "prepare": True,
        "sum_to_add": True,
        # SHA-256 of the prepared file with onnx 1.23.2 + onnxruntime 1.23.2 (informational)
        "prepared_sha256": "90fd0f5500431725bad7e2e14b0168c5dc9a063f845414253ed85dc31755cbfe",
    },
    # BiRefNet general 1024×1024 (MIT), onnx-community export, fp16 (490 MB) → 4-bit (210 MB)
    "birefnet-1024": {
        "url": "https://huggingface.co/onnx-community/BiRefNet-ONNX/resolve/534d3c82d3bb8b2f0867db6dfbc3a525b8e42f67/onnx/model_fp16.onnx",
        "sha256": "3654c741eb80bd926ada8fed1713b506ccf8d30eb1f6487e87eb9f234f33df09",
        "out": "birefnet-1024/model_q4.onnx",
        "prepare": True,
        "sum_to_add": True,
        "prepared_sha256": "07126345049e34e3f654b88fd578e32d7e33dabb5cf0acbdfa79bf7b18a96ca6",
    },
    # BiRefNet-matting 1024×1024 (MIT), BiRefNet v1 release, fp32 (973 MB) → fp16 → 4-bit (210 MB)
    "birefnet-matting-1024": {
        "url": "https://github.com/ZhengPeng7/BiRefNet/releases/download/v1/BiRefNet-matting-epoch_100.onnx",
        "sha256": "6065d27c615ea27308f5b88598dd8db116eb07436c7a323ca40d13b2866c309e",
        "out": "birefnet-matting-1024/model_q4.onnx",
        "prepare": True,
        "fp16": True,
        "sum_to_add": True,
        "prepared_sha256": "235d5b2f45b96848d350d63168f4efe23f7b6668cc853e200f84fdd5b66356f0",
    },
    # upscalers: weights are downloaded, checked, then exported to ONNX (export_upscale.py); "tile" is the
    # fixed input size of the exported graph (the worker feeds exactly tile x tile), "overlap" the tile overlap
    "upscale-fast": {
        "url": "https://github.com/Phhofm/models/releases/download/4xLSDIRCompact3/4xLSDIRCompactC3.safetensors",
        "sha256": "8828f49814650bf2a3fe3f347b126323e9e2f2b35eaff5d9bdb0a3e6f16fbd18",
        "out": "upscale-fast/model.onnx",
        "export": {"tile": 128, "fp16": False},
        "prepared_sha256": "98c750b09ed236d3d4a45fa11a4afdc81485a8dad779e3bc75720ea1f4489d95",  # torch 2.11, onnx 1.23, onnxruntime 1.23
    },
    "upscale-max": {
        "url": "https://github.com/JingyunLiang/SwinIR/releases/download/v0.0/003_realSR_BSRGAN_DFOWMFC_s64w8_SwinIR-L_x4_GAN.pth",
        "sha256": "99adfa91350a84c99e946c1eb3d8fce34bc28f57d807b09dc8fe40a316328c0a",
        "out": "upscale-max/model_f16.onnx",
        "export": {"tile": 128, "fp16": True},
        "prepared_sha256": "15c419eb5c5124280f97b11ee1f7c2de0cdd024a4f5af042dadb5cf1ab924f42",
    },
}
MODELS = {
    "birefnet-512": {"file": "birefnet-512", "name": "BiRefNet 512 (4-bit)", "license": "MIT", "input": 512},
    # "gpu": needs WebGPU (≈ 5 GB of GPU memory at the peak of a run, measured on an RTX 5080);
    # "tiles": False = no extra tile pass for "High detail" (the model already sees 1024²)
    "birefnet-1024": {"file": "birefnet-1024", "name": "BiRefNet 1024 (4-bit)", "license": "MIT", "input": 1024, "gpu": True, "tiles": False},
    "birefnet-matting-1024": {"file": "birefnet-matting-1024", "name": "BiRefNet matting 1024 (4-bit)", "license": "MIT", "input": 1024, "gpu": True, "tiles": False},
}
UPSCALE = {
    "default": "fast",
    # "gpu": needs WebGPU with 16-bit floats; the worker (upscale.js) reads tile / overlap / scale
    "models": {
        "fast": {"file": "upscale-fast", "name": "4xLSDIRCompactC3", "license": "CC BY 4.0", "scale": 4, "tile": 128, "overlap": 16},
        "max": {"file": "upscale-max", "name": "SwinIR-L real-world x4 (GAN)", "license": "Apache-2.0", "scale": 4, "tile": 128, "overlap": 16, "gpu": True},
    },
}
# Object selection (Photo → Select → Object, ../photo/OBJECT_SELECT.md): promptable segmentation models
# exported from their PyTorch checkpoints by objsel_export.py (needs PyTorch and the model's code, cloned
# here at a pinned commit; see that file). "info" is what the worker (photo/objsel-worker.js) needs.
OBJSEL = {
    "fast": {
        "folder": "objsel-sam2.1-tiny", "name": "SAM 2.1 tiny (8-bit)", "license": "Apache-2.0",
        "repo": "https://github.com/facebookresearch/sam2.git", "commit": "2b90b9f5ceec907a1c18123530e92e794ad901a4",
        "ckpt": "https://dl.fbaipublicfiles.com/segment_anything_2/092824/sam2.1_hiera_tiny.pt",
        "ckpt_sha256": "7402e0d864fa82708a20fbd15bc84245c2f26dff0eb43a4b5b93452deb34be69",
        "family": "sam2", "cfg": "configs/sam2.1/sam2.1_hiera_t.yaml", "enc": "q8f16",
        # SHA-256 of the prepared files (torch 2.9.1, onnx 1.23.2, onnxruntime(-gpu) 1.23.2, onnxconverter-common 1.16.0, onnxsim 0.8.1; informational)
        "prepared": {"enc": "d274b32b8045cfa6c1382500049643d23964db1fe0088ffd7f05fa4a2ede2fa4", "dec": "4d32f55bd2f3602fd46e52263e4534e84bb817ff57be16f18b0531be23a0f040"},
        "info": {"family": "sam2", "size": 1024, "resize": "square", "mean": [0.485, 0.456, 0.406], "std": [0.229, 0.224, 0.225], "stability": [0.05, 0.98]},
    },
    "max": {
        # SAM 2.1 large for clicks; for a box alone the SAM-HQ2 decoder (HQ-SAM 2: the same encoder and
        # decoder weights as SAM 2.1 large, checked, plus the HQ token), whose box masks are much better on
        # fine detail but whose click masks are worse (measured in OBJECT_SELECT.md)
        "folder": "objsel-sam2.1-large", "name": "SAM 2.1 large + SAM-HQ2 box decoder (8-bit)", "license": "Apache-2.0",
        "repo": "https://github.com/facebookresearch/sam2.git", "commit": "2b90b9f5ceec907a1c18123530e92e794ad901a4",
        "ckpt": "https://dl.fbaipublicfiles.com/segment_anything_2/092824/sam2.1_hiera_large.pt",
        "ckpt_sha256": "2647878d5dfa5098f2f8649825738a9345572bae2d4350a2468587ece47dd318",
        "family": "sam2", "cfg": "configs/sam2.1/sam2.1_hiera_l.yaml", "enc": "q8f16",
        "box": {
            "repo": "https://github.com/SysCV/sam-hq.git", "commit": "e696978d60352dc9a26b12631cd91781502c6546", "subdir": "sam-hq2",
            "ckpt": "https://huggingface.co/lkeab/hq-sam/resolve/09b02a333b37772133eff3997bdba997867374b7/sam2.1_hq_hiera_large.pt",
            "ckpt_sha256": "03b8be4b4f282c3d7365715a033918d9ac67cbc597660ccc274448aa1c8cdb05",
            "cfg": "configs/sam2.1/sam2.1_hq_hiera_l.yaml",
        },
        "prepared": {"enc": "0b2c53de720204f5f0b9ab33f25b05abcfbca4a3745711fb4c2dac8c49deaec6", "dec": "2debb633408e10cbdbb65ca042542716a5d995ad90a4b6feb8929494c81f185a",
                     "box": "2d55c90babf2e05ed1f6fad9465e25a5d9f3332ddb19ab1289eff63aedca856e"},
        "info": {"family": "sam2", "size": 1024, "resize": "square", "mean": [0.485, 0.456, 0.406], "std": [0.229, 0.224, 0.225], "stability": [0.05, 0.98], "gpu": True},
    },
}
_OUT = {"enc": "encoder", "dec": "decoder", "box": "decoder_box"}
for _t, _o in OBJSEL.items():
    for _r in ("enc", "dec", "box"):
        if _r in _o["prepared"]:
            _src = _o["box"] if _r == "box" else _o
            SOURCES[f"objsel-{_t}-{_r}"] = {"url": _src["ckpt"], "sha256": _src["ckpt_sha256"], "out": f"{_o['folder']}/{_OUT[_r]}.onnx",
                                            "objsel": _t, "prepared_sha256": _o["prepared"][_r]}
# small runtime files that live in the repo (vendor/ort); checked here so a version mismatch shows
VENDOR = {
    "ort.webgpu.min.mjs": "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs",
    "ort-wasm-simd-threaded.asyncify.mjs": "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.asyncify.mjs",
}


def sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def download(url, dst, want=None):
    if os.path.exists(dst) and (want is None or sha(dst) == want):
        return
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    print("download", url)
    tmp = dst + ".part"
    for attempt in range(4):  # GitHub release downloads sometimes answer 504 at first
        try:
            with urllib.request.urlopen(url) as r, open(tmp, "wb") as f:
                while True:
                    b = r.read(1 << 20)
                    if not b:
                        break
                    f.write(b)
            break
        except OSError as e:
            if attempt == 3:
                raise
            print("retry", e)
            time.sleep(5 * (attempt + 1))
    if want and sha(tmp) != want:
        os.remove(tmp)
        sys.exit(f"checksum mismatch for {url}")
    os.replace(tmp, dst)


def to_fp16(src, dst):
    import onnx
    from onnxconverter_common import float16
    m = float16.convert_float_to_float16(onnx.load(src), keep_io_types=True)
    outs = {o.name for o in m.graph.output}
    for n in m.graph.node:
        if n.op_type == "Cast" and not n.name.startswith("graph_output_cast") and n.output[0] not in outs:
            for a in n.attribute:
                if a.name == "to" and a.i == onnx.TensorProto.FLOAT:
                    a.i = onnx.TensorProto.FLOAT16
    del m.graph.value_info[:]
    onnx.save(m, dst)


def prepare(src, dst, sum_to_add=False):
    import numpy as np
    import onnx
    from onnx import helper, numpy_helper
    from onnxruntime.quantization.matmul_nbits_quantizer import MatMulNBitsQuantizer, DefaultWeightOnlyQuantConfig

    MAX = 8
    m = onnx.load(src)
    g = m.graph
    consts = {i.name: numpy_helper.to_array(i) for i in g.initializer}
    for n in g.node:
        if n.op_type == "Constant":
            for a in n.attribute:
                if a.name == "value":
                    consts[n.output[0]] = numpy_helper.to_array(a.t)
    out = []
    for n in g.node:
        attr = {a.name: helper.get_attribute_value(a) for a in n.attribute}
        if n.op_type == "Concat" and len(n.input) > MAX:
            ins, lvl = list(n.input), 0
            while len(ins) > MAX:
                nxt = []
                for k in range(0, len(ins), MAX):
                    grp = ins[k:k + MAX]
                    if len(grp) == 1:
                        nxt.append(grp[0]); continue
                    nm = f"{n.name}__c{lvl}_{k // MAX}"
                    out.append(helper.make_node("Concat", grp, [nm], name=nm, axis=attr["axis"]))
                    nxt.append(nm)
                ins, lvl = nxt, lvl + 1
            out.append(helper.make_node("Concat", ins, list(n.output), name=n.name, axis=attr["axis"]))
            continue
        if n.op_type == "Split" and len(n.output) > MAX and len(n.input) > 1 and n.input[1] in consts:
            sizes = [int(v) for v in consts[n.input[1]].tolist()]
            axis = attr.get("axis", 0)
            groups = [list(range(k, min(len(sizes), k + MAX))) for k in range(0, len(sizes), MAX)]
            top = f"{n.name}__sizes"
            g.initializer.append(numpy_helper.from_array(np.array([sum(sizes[i] for i in grp) for grp in groups], dtype="int64"), top))
            mids = [f"{n.name}__g{j}" for j in range(len(groups))]
            out.append(helper.make_node("Split", [n.input[0], top], mids, name=n.name + "__top", axis=axis))
            for j, grp in enumerate(groups):
                sz = f"{n.name}__sizes{j}"
                g.initializer.append(numpy_helper.from_array(np.array([sizes[i] for i in grp], dtype="int64"), sz))
                if len(grp) == 1:
                    out.append(helper.make_node("Identity", [mids[j]], [n.output[grp[0]]], name=f"{n.name}__id{j}"))
                else:
                    out.append(helper.make_node("Split", [mids[j], sz], [n.output[i] for i in grp], name=f"{n.name}__s{j}", axis=axis))
            continue
        if sum_to_add and n.op_type == "Sum" and len(n.input) > 2:
            ins, k = list(n.input), 0
            while len(ins) > 2:
                nxt = []
                for i in range(0, len(ins) - 1, 2):
                    nm = f"{n.name}__a{k}"
                    k += 1
                    out.append(helper.make_node("Add", [ins[i], ins[i + 1]], [nm], name=nm))
                    nxt.append(nm)
                if len(ins) % 2:
                    nxt.append(ins[-1])
                ins = nxt
            out.append(helper.make_node("Add", ins, list(n.output), name=n.name))
            continue
        out.append(n)
    del g.node[:]
    g.node.extend(out)
    # weights read through Identity nodes: point the consumers at the weight itself
    init = {i.name for i in g.initializer}
    alias = {n.output[0]: n.input[0] for n in g.node if n.op_type == "Identity" and n.input[0] in init}
    keep = [n for n in g.node if not (n.op_type == "Identity" and n.output[0] in alias)]
    for n in keep:
        for k, i in enumerate(n.input):
            if i in alias:
                n.input[k] = alias[i]
    del g.node[:]
    g.node.extend(keep)
    q = MatMulNBitsQuantizer(m, algo_config=DefaultWeightOnlyQuantConfig(block_size=32, is_symmetric=True))
    q.process()
    q.model.save_model_to_file(dst, False)


def build_objsel(tier, tmpdir):
    """Object selection model of `tier`: clone its code at the pinned commit, download the checkpoint,
    export and prepare (objsel_export.py), write <folder>/encoder.onnx and decoder.onnx (and, for a model
    with a box decoder, decoder_box.onnx from that second checkpoint)."""
    import shutil, subprocess
    sys.path.insert(0, HERE)
    import objsel_export as X
    o = OBJSEL[tier]
    os.makedirs(os.path.join(HERE, o["folder"]), exist_ok=True)
    for role, src in (("main", o), ("box", o.get("box"))):
        if not src:
            continue
        repo = os.path.join(tmpdir, f"repo-{tier}-{role}")
        if not os.path.isdir(repo):
            subprocess.run(["git", "clone", "-q", src["repo"], repo], check=True)
        subprocess.run(["git", "-C", repo, "checkout", "-q", src["commit"]], check=True)
        ckpt = os.path.join(tmpdir, f"objsel-{tier}-{role}.pt")
        download(src["ckpt"], ckpt, src["ckpt_sha256"])
        print("export", tier, role)
        work = os.path.join(tmpdir, f"objsel-{tier}-{role}")
        X.export(o["family"], os.path.join(repo, src.get("subdir", "")), ckpt, work, src["cfg"])
        enc, dec = X.prepare(work, o["enc"] if role == "main" else "fp32", prepare)
        if role == "main":
            os.replace(enc, os.path.join(HERE, o["folder"], "encoder.onnx"))
            os.replace(dec, os.path.join(HERE, o["folder"], "decoder.onnx"))
        else:
            os.replace(dec, os.path.join(HERE, o["folder"], "decoder_box.onnx"))
        for p in (work, repo):  # (git marks its pack files read-only)
            shutil.rmtree(p, onerror=lambda f, q, e: (os.chmod(q, 0o700), f(q)))
        os.remove(ckpt)


def main():
    files = {}
    tmpdir = os.path.join(HERE, "_src")
    try:
        with open(os.path.join(HERE, "manifest.json")) as f:
            old = json.load(f).get("files", {})
    except (OSError, ValueError):
        old = {}
    for key, s in SOURCES.items():
        out = os.path.join(HERE, s["out"])
        o = old.get(key)
        if o and o.get("file") == s["out"] and not os.path.exists(out) and all(os.path.exists(os.path.join(HERE, p)) for p in o["parts"])                 and sum(os.path.getsize(os.path.join(HERE, p)) for p in o["parts"]) == o["size"]:
            h = hashlib.sha256()
            for p in o["parts"]:
                with open(os.path.join(HERE, p), "rb") as f:
                    h.update(f.read())
            if h.hexdigest() == o["sha256"]:
                files[key] = {**o, "parts": [p.replace("\\", "/") for p in o["parts"]]}  # already prepared and split (URLs: forward slashes)
                continue
        if s.get("objsel"):
            if not os.path.exists(out):
                build_objsel(s["objsel"], tmpdir)  # writes the encoder and the decoder
            got = sha(out)
            if s["prepared_sha256"] and got != s["prepared_sha256"]:
                print(f"note: {key} prepared SHA-256 is {got} (expected {s['prepared_sha256']}); the manifest uses the new one")
        elif s.get("export"):
            raw = os.path.join(tmpdir, key + os.path.splitext(s["url"])[1])
            if not os.path.exists(out):
                download(s["url"], raw, s["sha256"])
                print("export", key)
                os.makedirs(os.path.dirname(out), exist_ok=True)
                from export_upscale import export
                export(raw, out, s["export"]["tile"], s["export"]["fp16"])
                os.remove(raw)
            got = sha(out)
            if s["prepared_sha256"] and got != s["prepared_sha256"]:
                print(f"note: {key} prepared SHA-256 is {got} (expected {s['prepared_sha256']}); the manifest uses the new one")
        elif s.get("prepare"):
            raw = os.path.join(tmpdir, key + ".onnx")
            if not os.path.exists(out):
                download(s["url"], raw, s["sha256"])
                print("prepare", key)
                os.makedirs(os.path.dirname(out), exist_ok=True)
                if s.get("fp16"):
                    half = raw + ".fp16"
                    to_fp16(raw, half)
                    os.remove(raw)
                    raw = half
                prepare(raw, out, s.get("sum_to_add", False))
                os.remove(raw)  # the upstream file isn't served; free the disk
            got = sha(out)
            if s["prepared_sha256"] and got != s["prepared_sha256"]:
                print(f"note: {key} prepared SHA-256 is {got} (expected {s['prepared_sha256']}); the manifest uses the new one")
        else:
            download(s["url"], out, s["sha256"])
        # parts of ≤ 20 MiB
        size = os.path.getsize(out)
        parts = []
        with open(out, "rb") as f:
            i = 0
            while True:
                b = f.read(PART)
                if not b:
                    break
                name = f"{s['out']}.{i:03d}"
                p = os.path.join(HERE, name)
                if not (os.path.exists(p) and os.path.getsize(p) == len(b)):
                    with open(p, "wb") as w:
                        w.write(b)
                parts.append(name)
                i += 1
        files[key] = {"file": s["out"], "size": size, "sha256": sha(out), "parts": parts}
        os.remove(out)  # only the parts are served
    try:
        os.rmdir(tmpdir)
    except OSError:
        pass
    for name, url in VENDOR.items():
        download(url, os.path.join(APP, "vendor", "ort", name))
    manifest = {
        "runtime": "ort",
        "default": "birefnet-512",
        "files": files,
        "models": MODELS,
        "upscale": UPSCALE,
        "objsel": {t: {"name": o["name"], "license": o["license"], "files": [f"objsel-{t}-{r}" for r in ("enc", "dec", "box") if r in o["prepared"]], **o["info"]} for t, o in OBJSEL.items()},
    }
    with open(os.path.join(HERE, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=1)
    print("ok:", ", ".join(f"{k} {v['size'] / 1e6:.1f} MB in {len(v['parts'])} parts" for k, v in files.items()))


if __name__ == "__main__":
    main()
