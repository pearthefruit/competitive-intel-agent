"""Prepare the interview-demo cast defined in demo_set.json.

    python demo_prep.py audit                  # coverage table, no side effects
    python demo_prep.py fill                   # generate everything missing (resumable)
    python demo_prep.py fill --only PepsiCo    # one company
    python demo_prep.py fill --dry-run         # print the plan only
    python demo_prep.py warm [--only X]        # rehearse the chat prompts once so demo mode can replay them

Everything is generated ahead of time and stored in the DB, so the live demo is
just reading. `fill` is idempotent: a (company, lens) pair that already has a score
is skipped, and existing analysis reports are reused at ANY age (the normal 7-day
freshness window would re-scrape the whole cast). Run it with the providers healthy;
LLM responses it produces are also recorded in `llm_cache`, so a re-run is cheap.
"""

import argparse
import json
import os
import sys
import time
from pathlib import Path

from dotenv import load_dotenv

HERE = Path(__file__).resolve().parent
os.chdir(HERE)
sys.path.insert(0, str(HERE))
load_dotenv(HERE / ".env")  # must precede agents.llm import-time key reads

from db import get_connection, get_lens_by_slug  # noqa: E402

DB = "intel.db"
ANY_AGE_DAYS = 36500


def load_cast():
    return json.loads((HERE / "demo_set.json").read_text(encoding="utf-8"))["companies"]


def find_dossier(conn, entry):
    if entry.get("dossier_id"):
        return conn.execute("SELECT * FROM dossiers WHERE id = ?", (entry["dossier_id"],)).fetchone()
    return conn.execute("SELECT * FROM dossiers WHERE company_name = ? COLLATE NOCASE",
                        (entry["company"],)).fetchone()


def status(conn, entry):
    d = find_dossier(conn, entry)
    out = {"company": entry["company"], "industry": entry["industry"], "dossier": d["id"] if d else None,
           "name": d["company_name"] if d else entry["company"]}
    if not d:
        out.update(analyses=0, briefing=False, scored=[], missing=list(entry.get("lenses", [])))
        return out
    out["analyses"] = conn.execute(
        "SELECT COUNT(DISTINCT analysis_type) FROM dossier_analyses WHERE dossier_id = ? AND analysis_type NOT LIKE 'lens_%'",
        (d["id"],)).fetchone()[0]
    out["briefing"] = bool(d["briefing_json"])
    scored = [r[0] for r in conn.execute(
        "SELECT l.slug FROM lens_scores s JOIN lenses l ON l.id = s.lens_id WHERE s.dossier_id = ?", (d["id"],))]
    out["scored"] = scored
    out["missing"] = [s for s in entry.get("lenses", []) if s not in scored]
    out["website"] = d["website_url"]
    return out


def cmd_audit(cast):
    conn = get_connection(DB)
    print(f"{'company':28} {'industry':26} {'dossier':>7} {'analyses':>8} {'brief':>5}  lenses (scored / still needed)")
    todo = 0
    for e in cast:
        s = status(conn, e)
        todo += len(s["missing"]) + (0 if s["dossier"] else 1) + (0 if s["briefing"] else 1)
        print(f"{s['name'][:27]:28} {e['industry'][:25]:26} {str(s['dossier'] or '-'):>7} {s['analyses']:>8} "
              f"{'yes' if s['briefing'] else 'NO':>5}  {','.join(s['scored']) or '-'}  /  {','.join(s['missing']) or 'done'}")
    print(f"\n{todo} item(s) to generate.")
    conn.close()


def patch_freshness():
    """Make lens scoring reuse existing reports regardless of age."""
    import agents.lens as L
    orig = L._find_recent_report
    L._find_recent_report = lambda c, a, max_age_days=None, db_path=DB: orig(c, a, max_age_days=ANY_AGE_DAYS, db_path=db_path)


def ensure_website(conn, entry, dossier):
    url = entry.get("website")
    if url and dossier and not dossier["website_url"]:
        conn.execute("UPDATE dossiers SET website_url = ? WHERE id = ?", (url, dossier["id"]))
        conn.commit()
        print(f"  set website_url = {url}")


def cmd_fill(cast, only=None, dry=False):
    patch_freshness()
    from agents.lens import score_with_lens

    for e in cast:
        if only and only.lower() not in e["company"].lower():
            continue
        conn = get_connection(DB)
        s = status(conn, e)
        print(f"\n=== {e['company']} ({e['industry']}) ===")
        plan = []
        if not s["dossier"]:
            plan.append("create dossier via company_profile")
        plan += [f"score lens {m}" for m in s["missing"]]
        if not s["briefing"]:
            plan.append("generate briefing")
        if not plan:
            print("  complete")
            conn.close()
            continue
        print("  plan:", "; ".join(plan))
        if dry:
            conn.close()
            continue

        t0 = time.time()
        if not s["dossier"]:
            from agents.profile import company_profile
            try:
                company_profile(e["company"], e.get("website"), DB)
            except Exception as ex:
                print(f"  profile failed: {ex}")
            s = status(conn, e)
        d = find_dossier(conn, e)
        if not d:
            print("  no dossier after profile — skipping")
            conn.close()
            continue
        ensure_website(conn, e, d)
        d = find_dossier(conn, e)
        name, url = d["company_name"], d["website_url"] or e.get("website")

        for slug in s["missing"]:
            lens = get_lens_by_slug(conn, slug)
            if not lens:
                print(f"  lens {slug} not found")
                continue
            try:
                r = score_with_lens(name, lens["id"], DB, website_url=url)
                print(f"  -> {slug}: {r['overall_score'] if r else 'FAILED'}")
            except Exception as ex:
                print(f"  {slug} failed: {ex}")

        if not status(conn, e)["briefing"]:
            from agents.briefing import generate_briefing
            try:
                generate_briefing(name, DB)
                print("  -> briefing done")
            except Exception as ex:
                print(f"  briefing failed: {ex}")
        print(f"  ({round(time.time() - t0)}s)")
        conn.close()


def _sse(resp):
    """Yield decoded SSE events from a Flask test-client streaming response."""
    buf = b""
    for chunk in resp.response:
        buf += chunk if isinstance(chunk, bytes) else chunk.encode()
        while b"\n\n" in buf:
            raw, buf = buf.split(b"\n\n", 1)
            for line in raw.decode("utf-8", "ignore").splitlines():
                if line.startswith("data: "):
                    try:
                        yield json.loads(line[6:])
                    except Exception:
                        pass


def cmd_warm(cast, only=None):
    """Pre-write the scripted-path narratives (one LLM call per prompt, stored in demo_scripts).

    At demo time the scripted path reads these from the DB and calls no model. Re-running is
    cheap: prompts that already have a stored narrative are served instantly.
    """
    os.environ["SIGNALVAULT_DEMO"] = "1"
    from agents.demo import scripted_events
    conn = get_connection(DB)
    lens_names = {r["slug"]: r["name"] for r in conn.execute("SELECT slug, name FROM lenses")}
    conn.close()
    for e in cast:
        if only and only.lower() not in e["company"].lower():
            continue
        prompts = [f"Analyze {e['company']}"]
        for slug in (e.get("lenses", []) + e.get("existing_lenses", [])):
            prompts.append(f"Score {e['company']} through the {lens_names.get(slug, slug)} lens")
        for text in prompts:
            t0 = time.time()
            events = scripted_events(text, DB, build=True)
            if events is None:
                print(f"[{round(time.time() - t0, 1):>5}s] {text!r}: NOT MATCHED (no stored result?)")
                continue
            tools = [ev["name"] for ev in events if ev.get("type") == "tool_call"]
            final = next((ev["text"] for ev in events if ev.get("type") == "message"), "")
            print(f"[{round(time.time() - t0, 1):>5}s] {text!r}: tools={tools} answer={len(final)} chars")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("command", choices=["audit", "fill", "warm"])
    ap.add_argument("--only")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    cast = load_cast()
    if a.command == "audit":
        cmd_audit(cast)
    elif a.command == "warm":
        cmd_warm(cast, a.only)
    else:
        cmd_fill(cast, a.only, a.dry_run)
