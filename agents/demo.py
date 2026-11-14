"""Demo-mode replay for the chat tools.

With SIGNALVAULT_DEMO=1, a chat tool call for a company in demo_set.json returns the
analysis that was already generated and stored, instead of re-scraping and re-running
the LLM. That removes the live-provider dependency from a rehearsed path.

Deliberately honest about what it is: results carry the real generation date, and the
progress line lists the sources the stored analysis was actually built from (counts and
types come from `analysis_sources`). Nothing here simulates scraping or fetching.
Anything not in the cast, or with no stored result, returns None and runs live.
"""

import json
import re
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

from db import get_connection

_CAST_FILE = Path(__file__).resolve().parent.parent / "demo_set.json"
_REPORT_EXCERPT_CHARS = 6000

# Spoken names that should resolve to a cast entry (normalized form -> cast company)
_ALIASES = {
    "pepsi": "PepsiCo", "nestle": "Nestlé", "ge": "GE Aerospace", "general electric": "GE Aerospace",
    "ge aerospace": "GE Aerospace", "ernst young": "EY", "ernst and young": "EY",
    "amazon com": "Amazon", "perplexity": "Perplexity AI", "tidalwave": "Tidalwave",
}
_SUFFIXES = re.compile(r"\b(inc|incorporated|corp|corporation|co|company|ltd|plc|sa|ag|group|holdings|the)\b")

_TOOL_ANALYSIS = {
    "financial_analysis": ("financial", "Financial"),
    "patent_analysis": ("patents", "Patent"),
    "competitor_analysis": ("competitors", "Competitor"),
    "sentiment_analysis": ("sentiment", "Sentiment"),
    "executive_signals_analysis": ("executive_signals", "Executive signals"),
    "techstack_analysis": ("techstack", "Tech stack"),
    "seo_audit": ("seo", "SEO"),
    "pricing_analysis": ("pricing", "Pricing"),
    "full_analysis": ("profile", "Full"),
    "hiring_pipeline": ("hiring", "Hiring"),
    "analyze": ("hiring", "Hiring"),
}


def _norm(name):
    s = unicodedata.normalize("NFKD", name or "").encode("ascii", "ignore").decode().lower()
    s = re.sub(r"[^a-z0-9 ]+", " ", s)
    s = _SUFFIXES.sub(" ", s)
    return re.sub(r"\s+", " ", s).strip()


def _cast_ids(conn):
    """normalized name -> dossier id, for every cast company that has a dossier."""
    try:
        cast = json.loads(_CAST_FILE.read_text(encoding="utf-8"))["companies"]
    except Exception:
        return {}
    out = {}
    for e in cast:
        if e.get("dossier_id"):
            row = conn.execute("SELECT id, company_name FROM dossiers WHERE id = ?", (e["dossier_id"],)).fetchone()
        else:
            row = conn.execute("SELECT id, company_name FROM dossiers WHERE company_name = ? COLLATE NOCASE",
                               (e["company"],)).fetchone()
        if row:
            for n in (e["company"], row["company_name"]):
                out[_norm(n)] = row["id"]
    for alias, target in _ALIASES.items():
        if _norm(target) in out:
            out[alias] = out[_norm(target)]
    return out


def cast_dossier_id(conn, company):
    return _cast_ids(conn).get(_norm(company))


def _age(created_at):
    try:
        dt = datetime.fromisoformat(created_at.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        days = (datetime.now(timezone.utc) - dt).days
        return created_at[:10], ("today" if days <= 0 else f"{days} day{'s' if days != 1 else ''} ago")
    except Exception:
        return (created_at or "?")[:10], "earlier"


_TYPE_LABELS = {
    "sec_10k": "SEC 10-K sections", "sec_xbrl": "SEC XBRL filings", "sec_8k": "SEC 8-K filings",
    "news_article": "news articles", "hiring_data": "job postings", "patent": "patents",
    "analysis_report": "prior reports",
}


def _provenance(conn, analysis_id):
    rows = conn.execute(
        "SELECT sd.source_type, COUNT(*) n FROM analysis_sources a JOIN source_documents sd ON sd.id = a.source_id "
        "WHERE a.analysis_id = ? GROUP BY sd.source_type ORDER BY n DESC", (analysis_id,)).fetchall()
    return ", ".join(f"{r['n']} {_TYPE_LABELS.get(r['source_type'], r['source_type'].replace('_', ' '))}" for r in rows)


def _read_report(path):
    try:
        p = Path(path)
        if not p.exists():
            p = Path(__file__).resolve().parent.parent / path
        return p.read_text(encoding="utf-8")
    except Exception:
        return None


def replay(name, args, db_path, progress_cb=None):
    """Stored result for this tool call, or None to run live."""
    company = args.get("company") or args.get("company_name") or ""
    if not company or name not in ({"generate_briefing", "score_lens", "collect", "classify", "reclassify"} | set(_TOOL_ANALYSIS)):
        return None
    conn = get_connection(db_path)
    try:
        dossier_id = cast_dossier_id(conn, company)
        if not dossier_id:
            return None
        d = conn.execute("SELECT * FROM dossiers WHERE id = ?", (dossier_id,)).fetchone()

        if name in _TOOL_ANALYSIS:
            atype, label = _TOOL_ANALYSIS[name]
            row = conn.execute(
                "SELECT id, report_file, created_at FROM dossier_analyses WHERE dossier_id = ? AND analysis_type = ? "
                "AND report_file IS NOT NULL ORDER BY created_at DESC LIMIT 1", (dossier_id, atype)).fetchone()
            text = _read_report(row["report_file"]) if row else None
            if not text:
                return None
            date, ago = _age(row["created_at"])
            prov = _provenance(conn, row["id"])
            if progress_cb:
                progress_cb(f"Loaded stored {label.lower()} analysis for {d['company_name']} (generated {date})"
                            + (f" — built from {prov}" if prov else ""))
            body = text if len(text) <= _REPORT_EXCERPT_CHARS else text[:_REPORT_EXCERPT_CHARS] + "\n\n... (truncated)"
            return (f"{label} analysis saved to: {row['report_file']}\n"
                    f"(Stored analysis, generated {date} — {ago}" + (f"; built from {prov}" if prov else "") + ")\n\n" + body)

        if name in ("collect", "classify", "reclassify"):
            n = conn.execute("SELECT COUNT(*) FROM jobs j JOIN companies c ON c.id = j.company_id "
                             "WHERE c.name = ? COLLATE NOCASE", (d["company_name"],)).fetchone()[0]
            if not n:
                return None
            if progress_cb:
                progress_cb(f"Job postings for {d['company_name']} already on file ({n})")
            return f"Job postings for {d['company_name']} are already collected and classified ({n} on file)."

        if name == "generate_briefing":
            stored_lens = d["briefing_lens_id"] or conn.execute(
                "SELECT id FROM lenses WHERE slug = 'digital-transformation'").fetchone()[0]
            if args.get("lens_id") and args.get("lens_id") != stored_lens:
                return None
            if not d["briefing_json"]:
                return None
            from agents.chat import _format_briefing_summary
            date, _ = _age(d["briefing_generated_at"] or "")
            if progress_cb:
                progress_cb(f"Loaded stored intelligence briefing for {d['company_name']} (generated {date})")
            summary = _format_briefing_summary(d["company_name"], json.loads(d["briefing_json"]))
            return summary.replace("Intelligence briefing generated for",
                                   f"Intelligence briefing (generated {date}) for", 1)

        if name == "score_lens":
            ref = (args.get("lens") or "").strip()
            lens = conn.execute("SELECT * FROM lenses WHERE slug = ? OR slug = ? OR lower(name) = lower(?)",
                                (ref, ref.lower().replace(" ", "-"), ref)).fetchone()
            if not lens:
                return None
            row = conn.execute("SELECT score_json, scored_at FROM lens_scores WHERE dossier_id = ? AND lens_id = ? "
                               "ORDER BY scored_at DESC LIMIT 1", (dossier_id, lens["id"])).fetchone()
            if not row:
                return None
            from agents.chat import _format_lens_result
            score_data = json.loads(row["score_json"])
            date, _ = _age(row["scored_at"])
            if progress_cb:
                progress_cb(f"Loaded stored {lens['name']} score for {d['company_name']} (scored {date})")
            lens_d = dict(lens)
            return _format_lens_result(d["company_name"], lens_d, score_data) + f"\n\n(Stored score, generated {date})"
    except Exception as e:
        print(f"[demo] replay failed ({name}): {e}")
    finally:
        conn.close()
    return None


# ---------------------------------------------------------------------------
# Scripted fast path: rehearsed prompts answered with NO model call at demo time
# ---------------------------------------------------------------------------
_ANALYZE_RE = re.compile(
    r"^\s*(?:please\s+)?(?:analy[sz]e|profile|research|run (?:a |an )?(?:full )?analysis (?:on|of)|"
    r"give me (?:a |an )?(?:full )?analysis (?:on|of)|tell me about)\s+(?P<company>.+?)\s*[.?!]*\s*$", re.I)
_LENS_RE = re.compile(
    r"^\s*(?:please\s+)?(?:score|evaluate|assess|run|rate)\s+(?P<company>.+?)\s+(?:through|with|using|via|against|on|under)\s+"
    r"(?:the\s+)?(?P<lens>.+?)\s*(?:lens)?\s*[.?!]*\s*$", re.I)


def _ensure_scripts_table(conn):
    conn.execute("CREATE TABLE IF NOT EXISTS demo_scripts (key TEXT PRIMARY KEY, narrative TEXT NOT NULL, "
                 "created_at TEXT DEFAULT CURRENT_TIMESTAMP)")


def _lens_row(conn, ref):
    n = _norm(re.sub(r"\blens\b", "", ref, flags=re.I))
    if not n:
        return None
    best = None
    for r in conn.execute("SELECT * FROM lenses"):
        ln, ls = _norm(r["name"]), _norm(r["slug"].replace("-", " "))
        if n in (ln, ls):
            return r
        if len(n) >= 5 and (n in ln or ln in n or n in ls):
            best = best or r
    return best


def _script_key(kind, dossier_id, lens_id=None):
    return f"{kind}|{dossier_id}|{lens_id or ''}"


def _template_narrative(parts):
    return "\n\n".join(p for p in parts if p).strip()


def _narrative(conn, key, request_text, results, build):
    """Stored narrative for this script, generating it once at warm time when `build`."""
    _ensure_scripts_table(conn)
    row = conn.execute("SELECT narrative FROM demo_scripts WHERE key = ?", (key,)).fetchone()
    if row:
        return row["narrative"]
    if not build:
        return None
    text = None
    try:
        from agents.llm import generate_text, BRIEFING_CHAIN
        prompt = ("You are the SignalVault analyst. Answer the user's request using ONLY the stored results below. "
                  "Be concise (under 220 words), use markdown, lead with the single most important finding, cite the "
                  f"numbers given, and do not invent facts.\n\nUser request: {request_text}\n\nStored results:\n{results[:9000]}")
        text, _ = generate_text(prompt, timeout=90, chain=BRIEFING_CHAIN)
    except Exception as e:
        print(f"[demo] narrative generation failed ({e}); using template")
    if not text or len(text.strip()) < 40:
        return None
    conn.execute("INSERT OR REPLACE INTO demo_scripts (key, narrative) VALUES (?, ?)", (key, text.strip()))
    conn.commit()
    return text.strip()


def scripted_events(text, db_path, build=False):
    """SSE-ready events for a rehearsed prompt about a cast company, or None to run the normal chat.

    Nothing here calls a model unless build=True (used by `demo_prep.py warm` to pre-write
    the narrative once). Tool cards carry the stored results with their true dates.
    """
    m_lens = _LENS_RE.match(text or "")
    m_an = None if m_lens else _ANALYZE_RE.match(text or "")
    if not (m_lens or m_an):
        return None
    conn = get_connection(db_path)
    try:
        company = (m_lens or m_an).group("company").strip().strip("\"'")
        dossier_id = cast_dossier_id(conn, company)
        if not dossier_id:
            return None
        d = conn.execute("SELECT * FROM dossiers WHERE id = ?", (dossier_id,)).fetchone()
        name = d["company_name"]
        events, collected = [], []

        def tool(tname, targs, result, progress=None):
            events.append({"type": "tool_call", "name": tname, "args": targs})
            if progress:
                events.append({"type": "tool_progress", "name": tname, "text": progress})
            events.append({"type": "tool_result", "name": tname, "result": result})
            collected.append(f"## {tname}\n{result}")

        if m_lens:
            lens = _lens_row(conn, m_lens.group("lens"))
            if not lens:
                return None
            res = replay("score_lens", {"company": name, "lens": lens["slug"]}, db_path)
            if not res:
                return None
            date_row = conn.execute("SELECT scored_at FROM lens_scores WHERE dossier_id=? AND lens_id=?",
                                    (dossier_id, lens["id"])).fetchone()
            tool("score_lens", {"company": name, "lens": lens["slug"]}, res,
                 f"Loaded stored {lens['name']} score for {name} (scored {_age(date_row['scored_at'])[0] if date_row else '?'})")
            key = _script_key("lens", dossier_id, lens["id"])
        else:
            from agents.chat import _get_dossier_summary
            tool("get_dossier", {"company": name}, _get_dossier_summary(name, db_path))
            res = replay("full_analysis", {"company": name}, db_path)
            if res:
                tool("full_analysis", {"company": name}, res, f"Loaded stored full analysis for {name}")
            scores = conn.execute(
                "SELECT l.name, s.overall_score, s.overall_label, s.scored_at FROM lens_scores s "
                "JOIN lenses l ON l.id = s.lens_id WHERE s.dossier_id = ? ORDER BY s.overall_score DESC", (dossier_id,)).fetchall()
            if scores:
                table = "\n".join(["## Lens Scores for " + name, "", "| Lens | Score | Label | Scored |", "|------|-------|-------|--------|"]
                                  + [f"| {r['name']} | {r['overall_score']}/100 | {r['overall_label']} | {(r['scored_at'] or '?')[:10]} |" for r in scores])
                tool("get_lens_scores", {"company": name}, table)
            key = _script_key("analyze", dossier_id)

        narrative = _narrative(conn, key, text, "\n\n".join(collected), build)
        if not narrative:
            narrative = _template_narrative([collected[-1].split("\n", 1)[1]] if collected else [])
        events.append({"type": "message", "text": narrative})
        return events
    except Exception as e:
        print(f"[demo] scripted path failed ({e}); falling back to normal chat")
        return None
    finally:
        conn.close()
