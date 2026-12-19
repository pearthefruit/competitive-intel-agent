"""Typed knowledge-graph payload for the Signals Board (Board v2).

The legacy board endpoint (`/api/board`) returns threads + narratives only, and
the old graph view derived its edges from "any one shared entity" — untyped,
undirected, and dominated by fuzzy `concept` entities. This module builds the
graph the board should be drawing: several node kinds joined by named,
directed relationships, with the per-node fields the renderer needs already
computed (evidence tier, recency, source mix, prediction counts, reach).

Everything is gathered with a handful of bulk queries. The old endpoint ran
two-plus queries per thread (`compute_thread_momentum`,
`get_pattern_signal_noise_counts`), which does not scale to the extra kinds.

Payload shape::

    {
      "nodes": [{"id": "t:12", "kind": "thread", ...}, ...],
      "links": [[source_idx, target_idx, rel, extra_or_None], ...],
      "notes": [...board notes...],
      "meta":  {...counts, newest/oldest signal...},
    }

Link direction always points the way evidence flows:
    entity  -mentioned in->  thread | signal
    thread  -part of->       narrative      extra: {supporting, contradicting}
    thread  -spawned->       prediction     (parent; also signal/narrative parents)
    thread  -evidence->      prediction     extra: {supports, partial, refutes}
    thread  -linked-         thread         extra: {label, link_id}  (undirected, user-made)
"""

from collections import Counter, defaultdict
from datetime import datetime

# Entity types as the LLM extractor emits them are inconsistent ("economic
# concept", "country", "city"). Collapse to a small vocabulary the legend can show.
ENTITY_TYPE_ALIASES = {
    "economic concept": "concept",
    "country": "geography",
    "city": "geography",
    "region": "geography",
    "university": "organization",
    "org": "organization",
}

# Entity types that connect threads without telling you much: "AI" or
# "inflation" (concept) or a news outlet (publication) bridge almost anything.
# They still appear as nodes (off by default in the UI) but never earn a thread
# the "linked" credit in its evidence tier.
WEAK_ENTITY_TYPES = {"concept", "publication"}

# Legacy rows store "narrative" as a thread domain (rule R2 forbids it now).
# Drop it and fall back to the majority domain of the thread's signals.
LEGACY_DOMAINS = {"narrative", "targeted", ""}

MAX_SUB_CHARS = 320


def _parse_ts(value):
    if not value:
        return None
    s = str(value).strip().replace("Z", "+00:00")
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(s[:19], fmt)
        except ValueError:
            continue
    try:
        return datetime.fromisoformat(s).replace(tzinfo=None)
    except ValueError:
        return None


def _split_domains(raw):
    out = []
    for d in (raw or "").split("|"):
        d = d.strip().lower()
        if d and d not in LEGACY_DOMAINS and d not in out:
            out.append(d)
    return out


def _norm_entity_type(t):
    t = (t or "").strip().lower()
    return ENTITY_TYPE_ALIASES.get(t, t) or "other"


def _is_weak_entity(etype, value):
    # A bare year ("2026", extracted as an event) bridges threads by coincidence.
    return etype in WEAK_ENTITY_TYPES or value.strip().isdigit()


def _clip(text, n=MAX_SUB_CHARS):
    text = (text or "").strip()
    return text if len(text) <= n else text[: n - 1].rstrip() + "…"


def build_board_graph(conn):
    nodes, index, links = [], {}, []

    def add(node):
        index[node["id"]] = len(nodes)
        nodes.append(node)
        return node

    def link(a, b, rel, extra=None):
        if a in index and b in index and a != b:
            links.append([index[a], index[b], rel, extra])

    # ---- time frame: recency is relative to the newest signal, not to today ----
    # Collection stalls for months at a time; measured against today every
    # thread reads as equally dormant and the encoding carries no information.
    span = conn.execute("SELECT MIN(collected_at), MAX(collected_at) FROM signals").fetchone()
    oldest, newest = _parse_ts(span[0]), _parse_ts(span[1])
    span_days = max(1.0, (newest - oldest).total_seconds() / 86400) if newest and oldest else 1.0

    def recency(ts):
        dt = _parse_ts(ts)
        if not dt or not newest:
            return None
        age = (newest - dt).total_seconds() / 86400
        return round(max(0.0, min(1.0, 1 - age / span_days)), 3)

    def days_before_newest(ts):
        dt = _parse_ts(ts)
        return round((newest - dt).total_seconds() / 86400, 1) if dt and newest else None

    board_positions = {
        f"{r['node_type']}:{r['node_id']}": r
        for r in conn.execute("SELECT node_type, node_id, x, y, pinned FROM board_positions")
    }

    def pos(key):
        p = board_positions.get(key)
        return {"x": p["x"], "y": p["y"], "pinned": bool(p["pinned"])} if p else None

    # ---- narratives (hubs) ----
    for r in conn.execute(
        "SELECT id, title, thesis, status, confidence_score, created_at FROM narratives"
    ):
        add({
            "id": f"n:{r['id']}", "kind": "narrative", "ref": r["id"],
            "label": r["title"] or f"Narrative {r['id']}", "sub": _clip(r["thesis"]),
            "status": r["status"], "confidence": r["confidence_score"],
            "domains": [], "tier": 3, "mine": True,  # narratives exist only by explicit promotion
            "pos": pos(f"narrative:{r['id']}"),
        })

    # ---- threads ----
    thread_rows = conn.execute(
        """SELECT sc.id, sc.title, sc.domain, sc.synthesis, sc.narrative_id, sc.created_at,
                  COUNT(s.id) AS total,
                  SUM(CASE WHEN COALESCE(s.signal_status, 'signal') = 'signal' THEN 1 ELSE 0 END) AS sig,
                  SUM(CASE WHEN s.signal_status = 'noise' THEN 1 ELSE 0 END) AS noise,
                  SUM(CASE WHEN sci.evidence_stance = 'supporting' THEN 1 ELSE 0 END) AS sup,
                  SUM(CASE WHEN sci.evidence_stance = 'contradicting' THEN 1 ELSE 0 END) AS con,
                  MAX(s.collected_at) AS last_at, MIN(s.collected_at) AS first_at
           FROM signal_clusters sc
           LEFT JOIN signal_cluster_items sci ON sci.cluster_id = sc.id
           LEFT JOIN signals s ON s.id = sci.signal_id
           WHERE sc.status = 'active'
           GROUP BY sc.id
           HAVING total > 0"""
    ).fetchall()

    # Source mix and majority signal domain per thread (non-noise signals only)
    src_mix, sig_domains = defaultdict(Counter), defaultdict(Counter)
    for r in conn.execute(
        """SELECT sci.cluster_id, COALESCE(s.source_type, 'other') AS st, s.domain, COUNT(*) AS n
           FROM signal_cluster_items sci JOIN signals s ON s.id = sci.signal_id
           WHERE COALESCE(s.signal_status, 'signal') != 'noise'
           GROUP BY sci.cluster_id, st, s.domain"""
    ):
        src_mix[r["cluster_id"]][r["st"]] += r["n"]
        for d in _split_domains(r["domain"]):
            sig_domains[r["cluster_id"]][d] += r["n"]

    for r in thread_rows:
        domains = _split_domains(r["domain"])
        if not domains and sig_domains[r["id"]]:
            domains = [sig_domains[r["id"]].most_common(1)[0][0]]
        mix = dict(src_mix[r["id"]])
        add({
            "id": f"t:{r['id']}", "kind": "thread", "ref": r["id"],
            "label": r["title"] or f"Thread {r['id']}", "sub": _clip(r["synthesis"]),
            "domains": domains,
            "signals": r["sig"] or 0, "noise": r["noise"] or 0,
            "stance": {"supporting": r["sup"] or 0, "contradicting": r["con"] or 0},
            "last_at": r["last_at"], "first_at": r["first_at"],
            "recency": recency(r["last_at"]), "age_days": days_before_newest(r["last_at"]),
            "src_mix": mix, "src": max(mix, key=mix.get) if mix else None,
            "narrative": r["narrative_id"],
            "pred": {"open": 0, "expired": 0, "refuted": 0, "confirmed": 0},
            "mine": False, "tier": 0,
            "pos": pos(f"thread:{r['id']}"),
        })
        if r["narrative_id"] is not None:
            link(f"t:{r['id']}", f"n:{r['narrative_id']}", "part of",
                 {"supporting": r["sup"] or 0, "contradicting": r["con"] or 0})

    # ---- signal → thread membership (for predictions + entities) ----
    signal_threads = defaultdict(list)
    for r in conn.execute("SELECT signal_id, cluster_id FROM signal_cluster_items"):
        if f"t:{r['cluster_id']}" in index:
            signal_threads[r["signal_id"]].append(r["cluster_id"])

    # ---- unassigned signals (outermost band; off by default in the UI) ----
    for r in conn.execute(
        """SELECT s.id, s.title, s.domain, s.source_type, s.source_name, s.collected_at
           FROM signals s
           WHERE COALESCE(s.signal_status, 'signal') != 'noise'
             AND NOT EXISTS (SELECT 1 FROM signal_cluster_items sci WHERE sci.signal_id = s.id)"""
    ):
        add({
            "id": f"s:{r['id']}", "kind": "signal", "ref": r["id"],
            "label": r["title"] or f"Signal {r['id']}", "sub": r["source_name"] or "",
            "domains": _split_domains(r["domain"]),
            "src": r["source_type"] or "other",
            "last_at": r["collected_at"], "recency": recency(r["collected_at"]),
            "age_days": days_before_newest(r["collected_at"]),
            "tier": 0, "mine": False,
        })

    # ---- manual thread links (user-made) ----
    manually_linked = set()
    for r in conn.execute("SELECT id, thread_a_id, thread_b_id, label FROM thread_links"):
        a, b = f"t:{r['thread_a_id']}", f"t:{r['thread_b_id']}"
        if a in index and b in index:
            link(a, b, "linked", {"label": r["label"] or "", "link_id": r["id"]})
            manually_linked.update((a, b))
    for nid in manually_linked:
        nodes[index[nid]]["mine"] = True

    # ---- entities: only those that bridge two or more nodes ----
    # Keyed by value, not (type, value): the extractor tags the same thing
    # inconsistently ("Iran war" is an event in some signals and a concept in
    # others), and splitting it by type halves its reach. The node takes the most
    # specific type it was given — any strong type beats concept/publication.
    ent_threads, ent_signals = defaultdict(set), defaultdict(set)
    ent_labels, ent_types, ent_dossier = defaultdict(Counter), defaultdict(Counter), {}
    for r in conn.execute(
        """SELECT entity_type, entity_value, normalized_value, signal_id, cluster_id, dossier_id
           FROM signal_entities"""
    ):
        raw = (r["normalized_value"] or "").strip() or (r["entity_value"] or "").strip()
        if not raw:
            continue
        key = raw.lower()
        ent_types[key][_norm_entity_type(r["entity_type"])] += 1
        ent_labels[key][raw] += 1
        if r["dossier_id"]:
            ent_dossier[key] = r["dossier_id"]
        if r["cluster_id"] is not None and f"t:{r['cluster_id']}" in index:
            ent_threads[key].add(r["cluster_id"])
        sid = r["signal_id"]
        if sid is not None:
            for tid in signal_threads.get(sid, ()):
                ent_threads[key].add(tid)
            if f"s:{sid}" in index:
                ent_signals[key].add(sid)

    strong_bridged = set()
    for key in set(ent_threads) | set(ent_signals):
        th, sg = ent_threads.get(key, set()), ent_signals.get(key, set())
        if not th or len(th) + len(sg) < 2:
            continue
        low = key
        strong_types = [t for t, _ in ent_types[key].most_common() if t not in WEAK_ENTITY_TYPES]
        etype = strong_types[0] if strong_types else ent_types[key].most_common(1)[0][0]
        eid = f"e:{low}"
        weak = _is_weak_entity(etype, low)
        add({
            "id": eid, "kind": "entity", "ref": low,
            "label": ent_labels[key].most_common(1)[0][0], "sub": etype,
            "etype": etype, "weak": weak,
            "threads": len(th), "dossier": ent_dossier.get(key),
            "domains": [], "tier": 0, "mine": False,
        })
        for tid in th:
            link(eid, f"t:{tid}", "mentioned in")
            if not weak and len(th) >= 2:
                strong_bridged.add(f"t:{tid}")
        for sid in sg:
            link(eid, f"s:{sid}", "mentioned in")

    # ---- predictions ----
    def parent_node(kind, pid):
        if kind == "thread":
            return f"t:{pid}"
        if kind == "narrative":
            return f"n:{pid}"
        if kind == "signal":
            tids = signal_threads.get(pid)
            return f"t:{tids[0]}" if tids else f"s:{pid}"
        return None

    pred_evidence = defaultdict(Counter)
    ev_rows = conn.execute("SELECT prediction_id, signal_id, stance FROM prediction_evidence").fetchall()
    for r in ev_rows:
        pred_evidence[r["prediction_id"]][r["stance"]] += 1

    has_pred = set()
    for r in conn.execute(
        """SELECT id, parent_kind, parent_id, claim, expected_by,
                  confidence, status, resolution_kind, probability, series_id, outcome, created_at
           FROM predictions"""
    ):
        parent = parent_node(r["parent_kind"], r["parent_id"])
        parent_ok = parent in index
        pnode = nodes[index[parent]] if parent_ok else None
        ev = pred_evidence.get(r["id"], Counter())
        pid = f"p:{r['id']}"
        add({
            "id": pid, "kind": "prediction", "ref": r["id"],
            # Mechanism / falsifier are left to the prediction detail pane, which
            # fetches the full row: they were ~40% of the payload at 514 predictions.
            "label": _clip(r["claim"], 160),
            "status": r["status"], "expected_by": r["expected_by"],
            "confidence": r["confidence"], "probability": r["probability"],
            "forecast": r["resolution_kind"] == "series", "series": r["series_id"],
            "outcome": r["outcome"],
            "evidence": {"supports": ev.get("supports", 0), "partial": ev.get("partial", 0),
                         "refutes": ev.get("refutes", 0)},
            "parent": parent if parent_ok else None,
            "domains": list(pnode["domains"]) if pnode else [],
            "tier": 0, "mine": False,
        })
        if parent_ok:
            link(parent, pid, "spawned")
            if pnode["kind"] == "thread":
                has_pred.add(parent)
                status = r["status"] if r["status"] in pnode["pred"] else None
                if status:
                    pnode["pred"][status] += 1

    # Evidence edges, aggregated per (thread or unassigned signal, prediction)
    ev_pairs = defaultdict(Counter)
    for r in ev_rows:
        pid = f"p:{r['prediction_id']}"
        if pid not in index:
            continue
        targets = [f"t:{t}" for t in signal_threads.get(r["signal_id"], ())] or [f"s:{r['signal_id']}"]
        for src in targets:
            if src in index:
                ev_pairs[(src, pid)][r["stance"]] += 1
    for (src, pid), c in ev_pairs.items():
        link(src, pid, "evidence",
             {"supports": c.get("supports", 0), "partial": c.get("partial", 0), "refutes": c.get("refutes", 0)})

    # ---- evidence tier ----
    # One point each: in a narrative, has predictions, linked (by you or by a
    # strong bridge entity), dense (3+ signals). Tier 0 is the Untriaged coil.
    for n in nodes:
        if n["kind"] != "thread":
            continue
        n["tier_basis"] = {
            "narrative": n["narrative"] is not None and f"n:{n['narrative']}" in index,
            "predictions": n["id"] in has_pred,
            "linked": n["id"] in manually_linked or n["id"] in strong_bridged,
            "dense": n["signals"] >= 3,
        }
        n["tier"] = min(3, sum(n["tier_basis"].values()))

    # Predictions sit with their parent; entities with the strongest thread they touch
    adj = defaultdict(list)
    for a, b, rel, _ in links:
        adj[a].append((b, rel))
        adj[b].append((a, rel))
    for i, n in enumerate(nodes):
        if n["kind"] == "prediction" and n["parent"]:
            n["tier"] = nodes[index[n["parent"]]]["tier"]
        elif n["kind"] == "entity":
            n["tier"] = max((nodes[j]["tier"] for j, rel in adj[i] if nodes[j]["kind"] == "thread"), default=0)

    # ---- reach: what an entity lights when clicked ----
    # Its threads and signals, plus what those feed: narratives and predictions.
    for i, n in enumerate(nodes):
        if n["kind"] != "entity":
            continue
        reach = set()
        for j, rel in adj[i]:
            reach.add(j)
            for k, rel2 in adj[j]:
                if nodes[k]["kind"] in ("narrative", "prediction"):
                    reach.add(k)
        n["reach"] = sorted(reach)

    for i, n in enumerate(nodes):
        n["deg"] = len(adj[i])

    notes = [dict(r) for r in conn.execute("SELECT id, text, x, y, color FROM board_notes")]
    kinds = Counter(n["kind"] for n in nodes)
    return {
        "nodes": nodes,
        "links": links,
        "notes": notes,
        "meta": {
            "generated_at": datetime.now().isoformat(timespec="seconds"),
            "newest_signal_at": span[1], "oldest_signal_at": span[0],
            "counts": dict(kinds),
            "links": dict(Counter(l[2] for l in links)),
            "tiers": dict(Counter(n["tier"] for n in nodes if n["kind"] == "thread")),
            "entity_types": dict(Counter(n["etype"] for n in nodes if n["kind"] == "entity")),
        },
    }
