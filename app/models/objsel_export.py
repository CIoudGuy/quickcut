"""Object selection models (Photo → Select → Object): export to ONNX for the browser. Used by fetch.py.

Needs PyTorch and the model's own code (fetch.py clones it at a pinned commit):
    pip install torch==2.9.1 torchvision==0.24.1 hydra-core iopath timm onnx==1.23.2 onnxruntime==1.23.2 onnxconverter-common==1.16.0 onnxsim==0.8.1
Each model becomes two files:
  encoder: pixels (1,3,S,S), normalised → embeddings (SAM 2 family: image_embed, feat0, feat1)
  decoder: embeddings + coords (1,N,2) [prompt frame, pixels] + labels (1,N) float (-1 pad, 0 neg, 1 pos, 2/3 box corners)
           + mask_input (1,1,256,256) + has_mask (1) → masks (1,T,256,256) logits, iou (1,4)
The decoder returns every mask token; the worker (photo/objsel-worker.js) picks the one the reference
predictor would (see ../photo/OBJECT_SELECT.md). Checked: same masks as the PyTorch predictor (IoU 1.0 on
identical input). Then: constant folding (onnxsim, without the MatMul→Gemm fusion), float16 (Resize kept
float32), MatMul weights 8-bit, stored shapes dropped (ONNX Runtime Web rejects stale ones).
"""
import os, sys, json


_last_repo = None


def _torch():
    import torch, torch.nn as nn
    return torch, nn


def build(family, repo, ckpt, cfg=None, variant=None):
    """The PyTorch model and its prompt encoder / mask decoder / image encoder, plus the worker's settings."""
    torch, nn = _torch()
    # several models in one run: forget the previous model's code (same package name) and Hydra's config
    for k in [k for k in sys.modules if k in ("sam2", "mobile_sam") or k.startswith(("sam2.", "mobile_sam."))]:
        del sys.modules[k]
    try:
        from hydra.core.global_hydra import GlobalHydra
        GlobalHydra.instance().clear()
    except Exception:
        pass
    global _last_repo
    if _last_repo in sys.path:
        sys.path.remove(_last_repo)
    sys.path.insert(0, repo)
    _last_repo = repo
    if family == "sam2":  # SAM 2 / 2.1, EdgeTAM (same code layout)
        from sam2.build_sam import build_sam2
        from sam2.sam2_image_predictor import SAM2ImagePredictor
        m = build_sam2(cfg, ckpt, device="cpu").float().eval()
        p = SAM2ImagePredictor(m)
        dec = m.sam_mask_decoder
        info = {"family": "sam2", "size": m.image_size, "resize": "square", "mean": [0.485, 0.456, 0.406], "std": [0.229, 0.224, 0.225],
                "hq": hasattr(dec, "hf_token"), "stability": [float(dec.dynamic_multimask_stability_delta), float(dec.dynamic_multimask_stability_thresh)] if dec.dynamic_multimask_via_stability else None}
        return m, p._bb_feat_sizes, info
    if family == "mobilesam":
        from mobile_sam import sam_model_registry
        m = sam_model_registry["vit_t"](checkpoint=ckpt).eval()
        info = {"family": "sam", "size": 1024, "frame": 1024, "resize": "long+pad", "mean": [x / 255 for x in m.pixel_mean.flatten().tolist()],
                "std": [x / 255 for x in m.pixel_std.flatten().tolist()], "hq": False, "stability": None}
        return m, None, info
    raise KeyError(family)


def export(family, repo, ckpt, out, cfg=None):
    torch, nn = _torch()
    m, sizes, info = build(family, repo, ckpt, cfg)

    class PE(nn.Module):
        """point embedding as arithmetic (no boolean indexing): same maths as _embed_points"""
        def __init__(s, pe):
            super().__init__()
            s.pe_layer, s.size = pe.pe_layer, pe.input_image_size
            s.register_buffer("nap", pe.not_a_point_embed.weight.detach().clone().reshape(1, 1, -1))
            s.register_buffer("pts", torch.stack([e.weight.detach().clone().reshape(-1) for e in pe.point_embeddings]))

        def forward(s, coords, labels):
            c = (coords + 0.5) / torch.tensor([s.size[1], s.size[0]], dtype=coords.dtype)
            e = s.pe_layer._pe_encoding(c)
            lab = labels.unsqueeze(-1)
            e = e * (lab != -1).to(e.dtype) + s.nap * (lab == -1).to(e.dtype)
            for i in range(s.pts.shape[0]):
                e = e + s.pts[i].reshape(1, 1, -1) * (lab == i).to(e.dtype)
            return e

    sam2 = family == "sam2"
    pe = m.sam_prompt_encoder if sam2 else m.prompt_encoder
    md = m.sam_mask_decoder if sam2 else m.mask_decoder

    class Dec(nn.Module):
        def __init__(s):
            super().__init__()
            s.pe, s.down, s.dec = PE(pe), pe.mask_downscaling, md
            s.register_buffer("nomask", pe.no_mask_embed.weight.detach().clone().reshape(1, -1, 1, 1))
            s.register_buffer("dense_pe", pe.get_dense_pe().detach().clone())
            s.emb = pe.image_embedding_size

        def forward(s, image_embed, *rest):
            if sam2:
                f0, f1, coords, labels, mask_input, has_mask = rest
            else:
                coords, labels, mask_input, has_mask = rest
            sparse = s.pe(coords, labels)
            h = has_mask.reshape(1, 1, 1, 1)
            dense = s.down(mask_input) * h + s.nomask.expand(1, -1, s.emb[0], s.emb[1]) * (1 - h)
            if sam2:
                mk, iou, _, _ = s.dec.predict_masks(image_embed, s.dense_pe, sparse, dense, repeat_image=False, high_res_features=[f0, f1])
            else:
                mk, iou = s.dec.predict_masks(image_embed, s.dense_pe, sparse, dense)
            return mk, iou[:, :4]

    class Enc(nn.Module):
        def __init__(s):
            super().__init__()
            s.m = m

        def forward(s, x):
            if not sam2:
                return s.m.image_encoder(x)
            o = s.m.forward_image(x)
            _, vf, _, _ = s.m._prepare_backbone_features(o)
            if s.m.directly_add_no_mem_embed:
                vf[-1] = vf[-1] + s.m.no_mem_embed
            f = [v.permute(1, 2, 0).reshape(1, -1, *z) for v, z in zip(vf[::-1], sizes[::-1])][::-1]
            return f[-1], f[0], f[1]

    os.makedirs(out, exist_ok=True)
    S = info["size"]
    x = torch.randn(1, 3, S, S)
    enc, dec = Enc().eval(), Dec().eval()
    names = ["image_embed", "feat0", "feat1"] if sam2 else ["image_embed"]
    with torch.no_grad():
        embs = enc(x)
        embs = embs if isinstance(embs, tuple) else (embs,)
        torch.onnx.export(enc, (x,), os.path.join(out, "encoder.onnx"), input_names=["pixels"], output_names=names, opset_version=17, dynamo=False)
        dins = embs + (torch.tensor([[[400.0, 300.0], [500.0, 600.0], [0.0, 0.0]]]), torch.tensor([[1.0, 0.0, -1.0]]), torch.zeros(1, 1, 256, 256), torch.zeros(1))
        torch.onnx.export(dec, dins, os.path.join(out, "decoder.onnx"), input_names=names + ["coords", "labels", "mask_input", "has_mask"], output_names=["masks", "iou"],
                          dynamic_axes={"coords": {1: "n"}, "labels": {1: "n"}}, opset_version=17, dynamo=False)
    return info


def strip(src, dst, sim=False):
    import onnx
    m = onnx.load(src)
    if sim:
        import onnxsim
        m, ok = onnxsim.simplify(m, skipped_optimizers=["fuse_matmul_add_bias_into_gemm", "fuse_gemm"])  # MatMul stays MatMul (4-bit quantisable)
        assert ok
    del m.graph.value_info[:]
    onnx.save(m, dst)


def to_fp16(src, dst):
    """float16 with Resize (and the converter's block list) kept float32; internal casts pointed at float16"""
    import onnx
    from onnxconverter_common import float16
    block = set(float16.DEFAULT_OP_BLOCK_LIST) | {"Resize"}
    m = float16.convert_float_to_float16(onnx.load(src), keep_io_types=True, op_block_list=sorted(block))
    outs = {o.name for o in m.graph.output}
    users = {}
    for n in m.graph.node:
        for x in n.input:
            users.setdefault(x, []).append(n)
    for n in m.graph.node:
        if n.op_type == "Cast" and not n.name.startswith("graph_output_cast") and n.output[0] not in outs and not any(u.op_type in block for u in users.get(n.output[0], [])):
            for a in n.attribute:
                if a.name == "to" and a.i == onnx.TensorProto.FLOAT:
                    a.i = onnx.TensorProto.FLOAT16
    del m.graph.value_info[:]
    onnx.save(m, dst)


def q8(src, dst):
    """MatMul weights to 8 bits (MatMulNBits, block 32, symmetric). 4 bits cost about 0.02 box IoU on our
    sets (0.06 on thin structures); 8 bits measured the same as fp16 (OBJECT_SELECT.md)."""
    import onnx
    from onnxruntime.quantization.matmul_nbits_quantizer import MatMulNBitsQuantizer, DefaultWeightOnlyQuantConfig
    q = MatMulNBitsQuantizer(onnx.load(src), algo_config=DefaultWeightOnlyQuantConfig(block_size=32, is_symmetric=True, bits=8))
    q.process()
    m = q.model.model
    del m.graph.value_info[:]
    onnx.save(m, dst)


def prepare(work, enc_kind, prepare_fn):
    """work/encoder.onnx, work/decoder.onnx → work/enc.onnx (q8f16 | q4f16 | fp16 | q4 | fp32), work/dec.onnx (fp16)"""
    e, d = os.path.join(work, "encoder.onnx"), os.path.join(work, "decoder.onnx")
    es, ds = os.path.join(work, "encoder_s.onnx"), os.path.join(work, "decoder_s.onnx")
    strip(e, es, sim=True)
    strip(d, ds, sim=True)
    out = os.path.join(work, "enc.onnx")
    if enc_kind in ("q8f16", "q4f16", "fp16"):
        h = os.path.join(work, "encoder_fp16.onnx")
        to_fp16(es, h)
        if enc_kind == "q8f16":
            q8(h, out)
        elif enc_kind == "q4f16":
            prepare_fn(h, out, True)
            strip(out, out)
        else:
            os.replace(h, out)
    elif enc_kind == "q4":
        prepare_fn(es, out, True)
        strip(out, out)
    else:
        os.replace(es, out)
    to_fp16(ds, os.path.join(work, "dec.onnx"))
    return out, os.path.join(work, "dec.onnx")
