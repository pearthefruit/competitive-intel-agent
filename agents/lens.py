"""Agent: Lens Scoring — evaluate a company through a configurable evaluation framework.

Generalizes the ua_fit.py scoring pattern with dynamic dimensions from lens config.
Analyses run sequentially per company (ddgs deadlock prevention), leveraging 7-day cache.
"""

import json
import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

from agents.llm import generate_json, save_to_dossier, unique_report_path, BRIEFING_CHAIN
from prompts.lens import build_lens_scoring_prompt
from db import (
    get_connection, get_or_create_dossier, get_lens, get_lens_by_slug,
    save_lens_score,
)

REPORT_FRESHNESS_DAYS = 7


# ---- Analysis dispatch ----
# Lazy imports to avoid circular dependencies — each entry is
# (module_path, function_name, human_label, needs_website)

_DISPATCH_REGISTRY = {
    "techstack":   ("agents.techstack",   "techstack_analysis",   "Tech Stack",       True),
    "financial":   ("agents.financial",    "financial_analysis",   "Financial",         False),
    "brand_ad":    ("agents.brand_ad",     "brand_ad_intelligence","Brand & Ad Intel",  False),
    "sentiment":   ("agents.sentiment",    "sentiment_analysis",   "Sentiment",         False),
    "competitors": ("agents.competitors",  "competitor_analysis",  "Competitors",       False),
    "hiring":      ("agents.analyze",      "analyze",              "Hiring Analysis",   False),
    "patents":     ("agents.patents",      "patent_analysis",      "Patents",           False),
    "seo":         ("agents.seo",          "seo_audit",            "SEO Audit",         True),
    "pricing":     ("agents.pricing",      "pricing_analysis",     "Pricing",           True),
    "ops_maturity": ("agents.ops_maturity", "ops_maturity_analysis", "Ops Maturity",    True),
}


def _get_analysis_fn(analysis_type):
    """Lazy-import and return the analysis function."""
    entry = _DISPATCH_REGISTRY.get(analysis_type)
    if not entry:
        return None, None, False
    module_path, fn_name, label, needs_website = entry
    import importlib
    mod = importlib.import_module(module_path)
    return getattr(mod, fn_name), label, needs_website


def _run_analysis(analysis_type, company_name, website_url=None, db_path="intel.db", progress_cb=None):
    """Run a single analysis, handling the different function signatures."""
    fn, label, needs_website = _get_analysis_fn(analysis_type)
    if fn is None:
        print(f"[lens] Unknown analysis type: {analysis_type}")
        return None

    if needs_website and not website_url:
        print(f"[lens] Skipping {analysis_type} — no website URL")
        return None

    if analysis_type == "techstack":
        return fn(website_url, max_pages=3, company_name=company_name, db_path=db_path, progress_cb=progress_cb)
    elif analysis_type == "ops_maturity":
        return fn(website_url, company_name=company_name, db_path=db_path, progress_cb=progress_cb)
    elif analysis_type == "seo":
        return fn(website_url, max_pages=5, company_name=company_name, progress_cb=progress_cb)
    elif analysis_type == "pricing":
        return fn(website_url, company_name=company_name, progress_cb=progress_cb)
    elif analysis_type == "hiring":
        return fn(company_name, db_path=db_path)
    elif analysis_type in ("financial", "sentiment"):
        return fn(company_name, progress_cb=progress_cb)
    elif analysis_type in ("competitors", "patents"):
        return fn(company_name, progress_cb=progress_cb)
    else:
        # brand_ad — no progress_cb
        return fn(company_name)


# ---- Lens config validation ----

# The dispatch registry is the runtime source of truth for what a dimension can
# actually draw evidence from. The prompt lists the same names, but an LLM can
# invent one — and an invented source is silent: _run_analysis() returns None,
# no report reaches the scoring prompt, and the scoring prompt's "missing report"
# rule pins that dimension to 50/"Analysis not available" on every company
# forever. Validating here turns that into a visible error at creation time.
AVAILABLE_ANALYSES = sorted(_DISPATCH_REGISTRY.keys())

_REQUIRED_CONFIG_KEYS = ("dimensions", "labels")


def slugify_lens_name(name):
    """Derive a URL-safe slug from a lens name."""
    slug = (name or "").lower().replace(" ", "-").replace("_", "-")
    slug = "".join(c for c in slug if c.isalnum() or c == "-").strip("-")
    return slug[:50] or "lens"


def unique_lens_slug(conn, slug):
    """Return `slug`, or `slug-2`, `slug-3`... if it is already taken.

    `lenses.slug` is UNIQUE, so without this a second lens named the same thing
    surfaces a raw IntegrityError to the user.
    """
    base = slug[:50] or "lens"
    taken = {
        r["slug"]
        for r in conn.execute("SELECT slug FROM lenses").fetchall()
    }
    if base not in taken:
        return base
    for n in range(2, 100):
        suffix = f"-{n}"
        candidate = base[: 50 - len(suffix)] + suffix
        if candidate not in taken:
            return candidate
    raise ValueError(f"Could not derive a unique slug from '{slug}'")


def validate_lens_config(config):
    """Validate and repair a lens config in place-ish. Returns (config, warnings).

    Raises ValueError if the config is unusable. Anything recoverable is fixed
    and reported as a warning so the review step can show it.
    """
    warnings = []

    if not isinstance(config, dict):
        raise ValueError("Lens config must be a JSON object")

    for key in _REQUIRED_CONFIG_KEYS:
        if not config.get(key):
            raise ValueError(f"Lens config is missing '{key}'")

    config = dict(config)

    # -- dimensions --
    dims = []
    for i, dim in enumerate(config.get("dimensions") or [], 1):
        if not isinstance(dim, dict):
            warnings.append(f"Dimension {i} was not an object and was dropped")
            continue
        label = (dim.get("label") or "").strip()
        if not label:
            warnings.append(f"Dimension {i} had no label and was dropped")
            continue
        dim = dict(dim)
        dim["label"] = label
        dim["key"] = (dim.get("key") or "").strip() or re.sub(
            r"[^a-z0-9]+", "_", label.lower()
        ).strip("_")

        try:
            dim["weight"] = max(0.0, float(dim.get("weight") or 0))
        except (TypeError, ValueError):
            dim["weight"] = 0.0
            warnings.append(f"'{label}' had a non-numeric weight, set to 0")

        sources, bad = [], []
        for s in dim.get("sources") or []:
            s = str(s).strip()
            if s in _DISPATCH_REGISTRY:
                if s not in sources:
                    sources.append(s)
            elif s:
                bad.append(s)
        if bad:
            warnings.append(
                f"'{label}' referenced unknown analysis type(s) {', '.join(bad)} — dropped"
            )
        if not sources:
            warnings.append(
                f"'{label}' has no valid evidence source — it will always score 50 until you add one"
            )
        dim["sources"] = sources
        dim["rubric"] = (dim.get("rubric") or "").strip()
        if not dim["rubric"]:
            warnings.append(f"'{label}' has no rubric — scoring will be unguided")
        dims.append(dim)

    if not dims:
        raise ValueError("Lens config has no usable dimensions")

    # Duplicate keys would collide in sub_scores and silently overwrite.
    seen = {}
    for dim in dims:
        base_key = dim["key"]
        if base_key in seen:
            seen[base_key] += 1
            dim["key"] = f"{base_key}_{seen[base_key]}"
            warnings.append(f"Duplicate dimension key '{base_key}' renamed to '{dim['key']}'")
        else:
            seen[base_key] = 1

    total = sum(d["weight"] for d in dims)
    if total <= 0:
        even = round(1.0 / len(dims), 4)
        for d in dims:
            d["weight"] = even
        warnings.append("All weights were zero — distributed evenly")
    elif abs(total - 1.0) > 0.005:
        for d in dims:
            d["weight"] = round(d["weight"] / total, 4)
        warnings.append(f"Weights summed to {total:.2f} — normalized to 1.0")
    config["dimensions"] = dims

    # -- tier labels --
    labels = []
    for lab in config.get("labels") or []:
        if not isinstance(lab, dict):
            continue
        text = (lab.get("label") or "").strip()
        if not text:
            continue
        try:
            min_score = int(lab.get("min_score", 0))
        except (TypeError, ValueError):
            min_score = 0
        labels.append({"min_score": max(0, min(100, min_score)), "label": text})
    if not labels:
        raise ValueError("Lens config has no usable tier labels")
    labels.sort(key=lambda l: l["min_score"], reverse=True)
    if labels[-1]["min_score"] != 0:
        warnings.append(
            f"Lowest tier started at {labels[-1]['min_score']} — lowered to 0 so every score maps to a label"
        )
        labels[-1]["min_score"] = 0
    config["labels"] = labels

    for key in ("score_label", "opportunities_label", "scoring_context",
                "angle_guidance", "risk_focus", "opportunities_framing",
                "scope_guidance"):
        if config.get(key) is not None:
            config[key] = str(config[key]).strip()
        if config.get(key) == "":
            config.pop(key, None)

    return config, warnings


# ---- Report caching (reused from ua_fit pattern) ----

def _find_recent_report(company, analysis_type, max_age_days=REPORT_FRESHNESS_DAYS, db_path="intel.db"):
    """Check dossier_analyses for a recent report of this type. Returns file path or None."""
    try:
        conn = get_connection(db_path)
        row = conn.execute(
            """SELECT da.report_file, da.created_at FROM dossier_analyses da
               JOIN dossiers d ON da.dossier_id = d.id
               WHERE d.company_name = ? COLLATE NOCASE
                 AND da.analysis_type = ?
                 AND da.report_file IS NOT NULL
               ORDER BY da.created_at DESC LIMIT 1""",
            (company, analysis_type),
        ).fetchone()
        conn.close()

        if not row:
            return None

        created = datetime.fromisoformat(row["created_at"].replace("Z", "+00:00"))
        age_days = (datetime.now(timezone.utc) - created).days
        if age_days > max_age_days:
            return None

        path = Path(row["report_file"])
        if path.exists():
            return str(path)
    except Exception as e:
        print(f"[lens] Could not check for recent {analysis_type} report for {company}: {e}")
    return None


def _read_and_truncate_reports(report_paths, max_chars_per_report=2500):
    """Read report files and truncate to fit LLM context window."""
    reports = {}
    for analysis_type, path in report_paths.items():
        if not path:
            continue
        try:
            text = Path(path).read_text(encoding="utf-8")
            if len(text) > max_chars_per_report:
                text = text[:max_chars_per_report] + "\n\n[... report truncated for context ...]"
            reports[analysis_type] = text
        except Exception as e:
            print(f"[lens] Could not read {analysis_type} report at {path}: {e}")
    return reports


def _summarize_report(report_path, max_chars=120):
    """Extract a one-line summary from a report for progress events."""
    try:
        text = Path(report_path).read_text(encoding="utf-8")
        for line in text.split("\n"):
            line = line.strip()
            if line and not line.startswith("#") and len(line) > 20:
                return line[:max_chars]
    except Exception:
        pass
    return "Analysis complete"


# ---- Scoring ----

def _get_label(score, labels):
    """Get the tier label for a score using the lens label config."""
    for tier in labels:
        if score >= tier["min_score"]:
            return tier["label"]
    return labels[-1]["label"] if labels else "Unknown"


def score_with_lens(company_name, lens_id, db_path="intel.db", website_url=None, progress_cb=None):
    """Score a company through a specific lens.

    1. Load lens config from DB
    2. Determine required analyses from dimensions' sources
    3. Run analyses sequentially (reusing 7-day cache)
    4. Read + truncate reports
    5. Build dynamic prompt from lens rubric
    6. LLM score → recompute weighted overall in Python
    7. Save to lens_scores table + generate markdown report

    Returns score_data dict or None.
    """
    conn = get_connection(db_path)
    lens = get_lens(conn, lens_id)
    conn.close()

    if not lens:
        print(f"[lens] Lens id={lens_id} not found")
        return None

    config = lens["config"]
    dimensions = config.get("dimensions", [])
    labels = config.get("labels", [])
    lens_name = lens["name"]

    print(f"\n[lens] Scoring {company_name} through '{lens_name}' lens...")

    if progress_cb:
        progress_cb("analyzing", {
            "company": company_name,
            "lens": lens_name,
            "analyses": list(_get_required_analyses(dimensions, website_url)),
        })

    # Collect required analyses from all dimensions
    required = _get_required_analyses(dimensions, website_url)

    # Run analyses sequentially
    report_paths = {}
    for analysis_type in required:
        _, label, _ = _get_analysis_fn(analysis_type)
        if not label:
            continue

        if progress_cb:
            progress_cb("analysis_start", {
                "company": company_name,
                "analysis_type": analysis_type,
                "label": f"Running {label.lower()} analysis...",
            })

        # Check 7-day cache
        recent = _find_recent_report(company_name, analysis_type, db_path=db_path)
        if recent:
            print(f"[lens] {company_name}/{analysis_type}: reusing cached report")
            report_paths[analysis_type] = recent
            if progress_cb:
                progress_cb("analysis_done", {
                    "company": company_name,
                    "analysis_type": analysis_type,
                    "report_path": recent,
                    "reused": True,
                })
            continue

        try:
            print(f"[lens] {company_name}/{analysis_type}: running fresh...")
            path = _run_analysis(analysis_type, company_name, website_url, db_path, progress_cb=progress_cb)
            if path:
                report_paths[analysis_type] = path
                print(f"[lens] {company_name}/{analysis_type}: done → {path}")
            if progress_cb:
                progress_cb("analysis_done", {
                    "company": company_name,
                    "analysis_type": analysis_type,
                    "report_path": path,
                    "reused": False,
                })
        except Exception as e:
            print(f"[lens] {company_name}/{analysis_type} failed: {e}")
            if progress_cb:
                progress_cb("analysis_done", {
                    "company": company_name,
                    "analysis_type": analysis_type,
                    "report_path": None,
                    "reused": False,
                })

    if not report_paths:
        print(f"[lens] No analyses completed for {company_name} — cannot score")
        return None

    # Read and truncate reports
    reports = _read_and_truncate_reports(report_paths)

    # Score with LLM
    if progress_cb:
        progress_cb("scoring", {"company": company_name, "lens": lens_name})

    prompt = build_lens_scoring_prompt(company_name, config, reports, website_url)

    print(f"[lens] Generating {lens_name} score for {company_name}...")
    score_data = generate_json(prompt, timeout=90, chain=BRIEFING_CHAIN, expect="object", required_keys=["sub_scores"])

    if not isinstance(score_data, dict) or "sub_scores" not in score_data:
        print(f"[lens] Invalid LLM response. Retrying...")
        score_data = generate_json(prompt, timeout=90, chain=BRIEFING_CHAIN, expect="object", required_keys=["sub_scores"])
        if not isinstance(score_data, dict) or "sub_scores" not in score_data:
            print(f"[lens] Failed to generate score for {company_name}")
            return None

    # Recompute overall score — never trust LLM arithmetic
    sub_scores = score_data.get("sub_scores", {})
    computed_overall = 0.0
    for dim in dimensions:
        dim_data = sub_scores.get(dim["key"], {})
        score = dim_data.get("score", 50)
        try:
            score = int(score)
        except (ValueError, TypeError):
            score = 50
        score = max(0, min(100, score))
        computed_overall += score * dim["weight"]

    score_data["overall_score"] = round(computed_overall)
    score_data["overall_label"] = _get_label(score_data["overall_score"], labels)

    # Soft-validate extended sections (backward compat — don't fail if absent)
    score_data.setdefault("engagement_opportunities", [])
    score_data.setdefault("risk_profile", [])
    score_data.setdefault("strategic_assessment", "")

    # Signal coverage
    n_analyses = len(report_paths)
    n_required = len(required)
    confidence = "high" if n_analyses >= max(2, n_required - 1) else ("moderate" if n_analyses >= 1 else "low")
    score_data["signal_coverage"] = {
        "categories_with_data": n_analyses,
        "categories_total": n_required,
        "confidence": confidence,
    }

    # Dimension metadata + analysis provenance
    score_data["_dimensions"] = [
        {"key": d["key"], "label": d["label"], "weight": d["weight"]}
        for d in dimensions
    ]
    score_data["_analyses_used"] = {atype: path for atype, path in report_paths.items()}
    score_data["_lens"] = {"id": lens["id"], "name": lens_name, "slug": lens["slug"], "score_label": config.get("score_label", "Lens Score"), "opportunities_label": config.get("opportunities_label", "Consulting Opportunities"), "description": lens.get("description") or ""}
    score_data["_lens_labels"] = labels

    print(f"[lens] {company_name} [{lens_name}]: {score_data['overall_score']}/100 — {score_data['overall_label']}")

    # Save to lens_scores table
    conn = get_connection(db_path)
    dossier_id = get_or_create_dossier(conn, company_name)
    save_lens_score(
        conn, dossier_id, lens["id"],
        score_data["overall_score"], score_data["overall_label"],
        score_data, score_data["_analyses_used"],
    )
    conn.close()

    # Save markdown report
    report_md = _build_lens_report(company_name, lens, score_data, website_url)
    reports_dir = Path("reports")
    reports_dir.mkdir(exist_ok=True)
    today = datetime.now().strftime("%Y-%m-%d")
    safe_name = company_name.lower().replace(" ", "_").replace(".", "_")[:40]
    safe_lens = lens["slug"].replace("-", "_")
    filename = unique_report_path(reports_dir, f"{safe_name}_{safe_lens}_{today}.md")
    filename.write_text(report_md, encoding="utf-8")
    print(f"[lens] Report saved to {filename}")

    save_to_dossier(company_name, f"lens_{lens['slug']}",
                    report_file=str(filename), report_text=report_md,
                    model_used="llm-scored", db_path=db_path)

    score_data["_report_file"] = str(filename)
    return score_data


def _get_required_analyses(dimensions, website_url=None):
    """Collect unique required analysis types from lens dimensions."""
    required = []
    seen = set()
    for dim in dimensions:
        for source in dim.get("sources", []):
            if source not in seen:
                # Skip website-dependent analyses if no URL
                entry = _DISPATCH_REGISTRY.get(source)
                if entry and entry[3] and not website_url:
                    continue
                seen.add(source)
                required.append(source)
    return required


def _build_lens_report(company_name, lens, score_data, website_url=None):
    """Build a markdown report from lens score data."""
    config = lens["config"]
    dimensions = config.get("dimensions", [])
    today = datetime.now().strftime("%Y-%m-%d")
    overall = score_data.get("overall_score", "?")
    label = score_data.get("overall_label", "?")
    angle = score_data.get("recommended_angle", "N/A")
    sub_scores = score_data.get("sub_scores", {})
    risks = score_data.get("key_risks", [])
    coverage = score_data.get("signal_coverage", {})
    analyses_used = score_data.get("_analyses_used", {})

    score_label = config.get("score_label", "Lens Score")

    lines = [
        f"# {score_label}: {company_name}",
        f"",
        f"**Lens:** {lens['name']}",
        f"**Date:** {today}",
        f"**Overall Score:** {overall}/100 — **{label}**",
        f"**Confidence:** {coverage.get('confidence', '?')} "
        f"({coverage.get('categories_with_data', '?')}/{coverage.get('categories_total', '?')} analyses)",
        f"**Analyses used:** {', '.join(analyses_used.keys()) or 'none'}",
        f"",
        f"---",
        f"",
        f"## Recommended Approach",
        f"",
        f"{angle}",
        f"",
        f"## Score Breakdown",
        f"",
        f"| Dimension | Score | Weight |",
        f"|-----------|-------|--------|",
    ]

    for dim in dimensions:
        dim_data = sub_scores.get(dim["key"], {})
        score = dim_data.get("score", "?")
        weight_pct = f"{int(dim['weight'] * 100)}%"
        lines.append(f"| {dim['label']} | {score}/100 | {weight_pct} |")

    lines.extend(["", "## Detailed Analysis", ""])

    for dim in dimensions:
        dim_data = sub_scores.get(dim["key"], {})
        rationale = dim_data.get("rationale", "No data")
        signals = dim_data.get("signals", [])
        lines.append(f"### {dim['label']} — {dim_data.get('score', '?')}/100")
        lines.append(f"")
        lines.append(rationale)
        if signals:
            lines.append(f"")
            lines.append("**Key signals:**")
            for s in signals:
                lines.append(f"- {s}")
        lines.append("")

    if risks:
        lines.extend(["## Key Risks", ""])
        for r in risks:
            lines.append(f"- {r}")
        lines.append("")

    # Engagement opportunities
    opps = score_data.get("engagement_opportunities", [])
    opp_label = config.get("opportunities_label") or "Consulting Opportunities"
    if opps:
        lines.extend([f"## {opp_label}", ""])
        for opp in opps:
            svc = opp.get("service", "Unknown")
            priority = opp.get("priority", "medium")
            evidence = opp.get("evidence", "")
            detail = opp.get("detail", "")
            scope = opp.get("estimated_scope", "")
            lines.append(f"### {svc} ({priority.upper()})")
            lines.append(f"")
            if evidence:
                lines.append(f"**Evidence:** {evidence}")
            if detail:
                lines.append(f"{detail}")
            if scope:
                lines.append(f"**Estimated scope:** {scope}")
            lines.append("")

    # Risk profile
    risk_profile = score_data.get("risk_profile", [])
    if risk_profile:
        lines.extend(["## Risk Profile", ""])
        for rp in risk_profile:
            cat = rp.get("category", "Unknown")
            desc = rp.get("description", "")
            sev = rp.get("severity", "medium")
            lines.append(f"- **{cat}** ({sev}): {desc}")
        lines.append("")

    # Strategic assessment
    strat = score_data.get("strategic_assessment", "")
    if strat:
        lines.extend(["## Strategic Assessment", "", strat, ""])

    snapshot = score_data.get("company_snapshot", {})
    if snapshot:
        lines.extend(["## Company Snapshot", ""])
        for k, v in snapshot.items():
            if v:
                label_k = k.replace("_", " ").title()
                if isinstance(v, list):
                    v = ", ".join(str(x) for x in v)
                lines.append(f"- **{label_k}:** {v}")
        lines.append("")

    return "\n".join(lines)


# ---- Batch scoring ----

def batch_score_lens(companies, lens_id, db_path="intel.db", max_workers=3, progress_cb=None):
    """Score multiple companies through a lens in parallel.

    Sequential analyses within each company, parallel across companies.
    Returns list of (name, score_data_or_None) in original order.
    """
    results = {}

    def _score_one(company):
        name = company.get("name", "?")
        website = company.get("website")
        try:
            score_data = score_with_lens(
                name, lens_id, db_path=db_path,
                website_url=website, progress_cb=progress_cb,
            )
            return name, score_data
        except Exception as e:
            print(f"[lens] Error scoring {name}: {e}")
            return name, None

    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        futures = {pool.submit(_score_one, c): c.get("name", "?") for c in companies}
        for future in as_completed(futures):
            name, score_data = future.result()
            results[name] = score_data

    # Return in original order
    return [(c.get("name", "?"), results.get(c.get("name", "?"))) for c in companies]


# ---- Lens-Aware Vertical Insight ----

def generate_lens_vertical_insight(campaign_id, db_path="intel.db"):
    """Generate a vertical insight for a campaign using lens scores (not UA fit).

    Reads all prospects with lens_score data, builds a summary, calls LLM,
    saves to campaigns.insight_json. Returns the insight dict or None.
    """
    from db import get_campaign_detail, get_connection

    conn = get_connection(db_path)
    campaign = get_campaign_detail(conn, campaign_id)
    conn.close()

    if not campaign:
        print(f"[lens-insight] Campaign {campaign_id} not found")
        return None

    niche = campaign.get("niche", "unknown")
    prospects = campaign.get("prospects", [])

    # Build summaries from lens-scored prospects, falling back to ua_fit
    summaries = []
    lens_name = None
    dims_labels = []
    for p in prospects:
        fit = p.get("lens_score") or p.get("ua_fit")
        if not fit:
            continue
        if not lens_name and fit.get("_lens"):
            lens_name = fit["_lens"].get("name", "")
        if not dims_labels and fit.get("_dimensions"):
            dims_labels = [d.get("label", d.get("key", "")) for d in fit["_dimensions"]]
        summaries.append({
            "company_name": p.get("company_name", "?"),
            "overall_score": fit.get("overall_score", 0),
            "overall_label": fit.get("overall_label", "?"),
            "sub_scores": fit.get("sub_scores", {}),
            "engagement_opportunities": fit.get("engagement_opportunities", []),
            "strategic_assessment": fit.get("strategic_assessment", ""),
            "key_risks": fit.get("key_risks", []),
            "company_snapshot": fit.get("company_snapshot", {}),
        })

    if not summaries:
        print(f"[lens-insight] No scored prospects in campaign {campaign_id}")
        return None

    # Build lens-aware prompt
    lens_context = f"Lens: {lens_name}\nDimensions: {', '.join(dims_labels)}" if lens_name else ""
    prompt = f"""You are a strategy consultant analyzing a batch of prospects in the "{niche}" vertical.
{lens_context}

Below are {len(summaries)} scored companies. Synthesize patterns across them.

{json.dumps(summaries, indent=2, default=str)[:12000]}

Return JSON:
{{
  "vertical_summary": "2-3 sentence overview of this niche as a consulting opportunity — focus on the {lens_name or 'evaluated'} dimensions, not generic observations",
  "insight_paragraphs": ["3-5 paragraphs covering: market dynamics across scored companies, patterns in the scoring dimensions, financial capacity range, recommended engagement approach"],
  "top_3_priorities": [
    {{"title": "short title", "description": "1-2 sentence action item grounded in the data"}}
  ],
  "common_objections": [
    {{"objection": "what prospect might say", "counter": "response grounded in prospect data"}}
  ]
}}

Rules:
- Ground every claim in the actual score data — cite company names and scores
- Focus insights on the {lens_name or 'evaluation'} dimensions, not generic business advice
- Priorities should be actionable next steps for the consulting team
- Return ONLY the JSON object"""

    print(f"[lens-insight] Generating insight for '{niche}' ({len(summaries)} prospects, lens={lens_name})...")
    insight = generate_json(prompt, timeout=90, chain=BRIEFING_CHAIN)

    if not insight:
        print("[lens-insight] LLM returned no insight")
        return None

    # Save to DB
    conn = get_connection(db_path)
    conn.execute(
        "UPDATE campaigns SET insight_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        (json.dumps(insight), campaign_id),
    )
    conn.commit()
    conn.close()

    print(f"[lens-insight] Insight saved for campaign {campaign_id}")
    return insight
