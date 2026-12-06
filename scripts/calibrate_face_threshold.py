#!/usr/bin/env python3
"""Measure FAR / FRR / TPR / detection recall / spoof detection rate and propose thresholds.

The thresholds shipped in public/arcface/face-model-config.js are UNCALIBRATED defaults. Run this on embeddings
collected from YOUR cameras and a representative set of people, then copy the proposed values into the config.

Input JSON (all keys except "people" optional):
  {
    "model": "w600k_mbf",
    "people":   {"alice": [[512 floats], ...], "bob": [[...], ...]},     # >= 2 samples each, L2-normalisation optional
    "spoof":    {"live": [0.97, 0.91, ...], "attack": [0.04, 0.2, ...]}, # anti-spoof live-probabilities
    "detection": {"faces_present": 500, "faces_detected": 489}
  }
Export embeddings from the browser with DEFENX_ARCFACE tooling or from the same model in Python (see docs).

Usage: python scripts/calibrate_face_threshold.py samples.json [--target-far 0.001] [--out report.json]
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from itertools import combinations

import numpy as np


def _unit(rows):
    a = np.asarray(rows, dtype=np.float64)
    n = np.linalg.norm(a, axis=1, keepdims=True)
    n[n == 0] = 1
    return a / n


def pair_scores(people: dict):
    """Cosine scores of same-person pairs (genuine) and different-person pairs (impostor)."""
    emb = {k: _unit(v) for k, v in people.items() if len(v) >= 1}
    genuine, impostor = [], []
    for name, e in emb.items():
        if len(e) >= 2:
            g = e @ e.T
            genuine.extend(g[np.triu_indices(len(e), 1)])
    for (_, a), (_, b) in combinations(emb.items(), 2):
        impostor.extend((a @ b.T).ravel())
    return np.array(genuine), np.array(impostor)


def rates_at(genuine, impostor, thr):
    far = float(np.mean(impostor >= thr)) if len(impostor) else float("nan")
    frr = float(np.mean(genuine < thr)) if len(genuine) else float("nan")
    return {"threshold": round(float(thr), 4), "FAR": far, "FRR": frr, "TPR": None if math.isnan(frr) else 1 - frr}


def eer(genuine, impostor):
    best = None
    for t in np.linspace(-1, 1, 2001):
        r = rates_at(genuine, impostor, t)
        gap = abs(r["FAR"] - r["FRR"])
        if best is None or gap < best[0]:
            best = (gap, t, (r["FAR"] + r["FRR"]) / 2)
    return {"threshold": round(float(best[1]), 4), "EER": best[2]}


def threshold_for_far(impostor, target):
    """Lowest threshold whose observed FAR <= target. Also reports whether the sample is large enough to claim it."""
    n = len(impostor)
    s = np.sort(impostor)[::-1]
    k = int(math.floor(target * n))
    thr = float(s[k]) + 1e-6 if k < n else float(s[-1])
    # rule of three: with zero observed false accepts in n trials the 95% upper bound on FAR is ~3/n
    resolvable = n >= 3 / target
    return thr, resolvable


def open_set(people: dict, match: float, unknown: float, margin: float):
    """Leave-one-person-out open-set identification using each person's FIRST sample as the enrolment."""
    names = [k for k, v in people.items() if len(v) >= 2]
    if len(names) < 3:
        return None
    emb = {k: _unit(people[k]) for k in names}
    out = {"correct": 0, "wrong_person": 0, "uncertain": 0, "genuine_probes": 0, "unknown_correct": 0, "unknown_false_accept": 0, "unknown_probes": 0}
    for held_out in names:                       # this person is NOT enrolled: their probes must never be recognised
        gallery = {n: emb[n][0] for n in names if n != held_out}
        for probe_owner in names:
            for p in emb[probe_owner][1:]:
                sims = sorted(((float(p @ g), n) for n, g in gallery.items()), reverse=True)
                best, second = sims[0], sims[1] if len(sims) > 1 else (-1, None)
                accepted = best[0] >= match and best[0] - second[0] >= margin
                if probe_owner == held_out:
                    out["unknown_probes"] += 1
                    out["unknown_false_accept" if accepted else "unknown_correct"] += 1
    for probe_owner in names:                    # closed gallery: everyone enrolled
        gallery = {n: emb[n][0] for n in names}
        for p in emb[probe_owner][1:]:
            sims = sorted(((float(p @ g), n) for n, g in gallery.items()), reverse=True)
            best, second = sims[0], sims[1]
            out["genuine_probes"] += 1
            if best[0] >= match and best[0] - second[0] >= margin:
                out["correct" if best[1] == probe_owner else "wrong_person"] += 1
            else:
                out["uncertain"] += 1
    gp, up = out["genuine_probes"], out["unknown_probes"]
    return {**out, "rank1_correct_rate": out["correct"] / gp if gp else None, "wrong_person_rate": out["wrong_person"] / gp if gp else None,
            "unknown_false_accept_rate": out["unknown_false_accept"] / up if up else None}


def spoof_rates(spoof: dict, spoof_thr: float, live_thr: float):
    live, attack = np.array(spoof.get("live", [])), np.array(spoof.get("attack", []))
    res = {"n_live": len(live), "n_attack": len(attack), "spoofThreshold": spoof_thr, "liveThreshold": live_thr}
    if len(attack):
        res["spoof_detection_rate"] = float(np.mean(attack <= spoof_thr))          # attacks flagged SPOOF SUSPECTED
        res["attack_passed_as_live_candidate"] = float(np.mean(attack >= live_thr))
    if len(live):
        res["live_falsely_flagged_spoof"] = float(np.mean(live <= spoof_thr))
        res["live_reaching_live_candidate"] = float(np.mean(live >= live_thr))
    return res


def build_report(data: dict, target_far: float, cfg=None):
    cfg = cfg or {"match": 0.45, "unknown": 0.30, "margin": 0.05, "spoofThreshold": 0.4, "liveThreshold": 0.8}
    people = data.get("people") or {}
    genuine, impostor = pair_scores(people)
    rep = {"model": data.get("model"), "people": len(people), "samples": int(sum(len(v) for v in people.values())),
           "genuine_pairs": int(len(genuine)), "impostor_pairs": int(len(impostor)), "warnings": [], "targetFAR": target_far}
    if len(genuine) < 30 or len(impostor) < 300:
        rep["warnings"].append("Very small dataset: these numbers are indicative only. Use >= 50 people with >= 5 varied samples each (pose, light, distance, camera).")
    if len(genuine) and len(impostor):
        rep["at_current_config"] = {"match": rates_at(genuine, impostor, cfg["match"]), "unknown": rates_at(genuine, impostor, cfg["unknown"])}
        rep["EER"] = eer(genuine, impostor)
        thr, ok = threshold_for_far(impostor, target_far)
        rep["proposed"] = {"match": round(max(thr, cfg["unknown"] + 0.05), 4), "unknown": cfg["unknown"], "margin": cfg["margin"],
                           "basis": f"lowest threshold with observed FAR <= {target_far}",
                           "statistically_resolvable": bool(ok)}
        if not ok:
            rep["warnings"].append(f"{len(impostor)} impostor pairs cannot resolve FAR={target_far}: you need >= {int(3 / target_far)} pairs. The proposed match threshold is NOT a verified FAR guarantee.")
        rep["rates_at_proposed"] = rates_at(genuine, impostor, rep["proposed"]["match"])
        rep["open_set"] = open_set(people, rep["proposed"]["match"], cfg["unknown"], cfg["margin"])
        rep["genuine_mean"] = float(genuine.mean()); rep["impostor_mean"] = float(impostor.mean()); rep["impostor_p99"] = float(np.percentile(impostor, 99))
    else:
        rep["warnings"].append("Need at least two people, and two or more samples for at least one person.")
    d = data.get("detection")
    if d and d.get("faces_present"):
        rep["detection_recall"] = d["faces_detected"] / d["faces_present"]
    if data.get("spoof"):
        rep["anti_spoof"] = spoof_rates(data["spoof"], cfg["spoofThreshold"], cfg["liveThreshold"])
        if rep["anti_spoof"]["n_attack"] < 100:
            rep["warnings"].append("Fewer than 100 attack samples: the spoof detection rate is indicative only, and covers only the attack types you actually tested.")
    rep["note"] = "FAR/FRR describe THIS dataset and camera setup. They are not a guarantee and say nothing about unseen conditions or attack types."
    return rep


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("samples"); ap.add_argument("--target-far", type=float, default=0.001); ap.add_argument("--out")
    args = ap.parse_args(argv)
    with open(args.samples, encoding="utf-8") as fh:
        report = build_report(json.load(fh), args.target_far)
    text = json.dumps(report, indent=2)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(text)
    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
