"""One-shot: strip null-ish STRING values from stored key facts.

Models answer "no value" with the string "null"/"N/A"/"TBD" rather than JSON
null. Stored verbatim those read downstream as real values — a briefing handed
{"ceo": "null"} states the CEO is unknown while citing the report that names
them. Extraction now drops them (drop_null_values in agents/llm.py); this
repairs rows written before that.

Idempotent. Re-running finds nothing.

    python repair_null_key_facts.py --dry-run
    python repair_null_key_facts.py
"""

import argparse
import json
import sqlite3
import sys
from collections import Counter

from dotenv import load_dotenv

load_dotenv()  # agents.llm reads keys at import — see the standalone-script trap

from agents.llm import drop_null_values  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", default="intel.db")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--limit", type=int, default=None)
    args = ap.parse_args()

    conn = sqlite3.connect(args.db)
    conn.row_factory = sqlite3.Row

    rows = conn.execute(
        """SELECT da.id, da.analysis_type, da.key_facts_json, d.company_name
           FROM dossier_analyses da JOIN dossiers d ON d.id = da.dossier_id
           WHERE da.key_facts_json IS NOT NULL AND da.key_facts_json != ''
           ORDER BY da.id"""
    ).fetchall()

    changed, field_counts, examples = [], Counter(), []

    for r in rows:
        try:
            facts = json.loads(r["key_facts_json"])
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(facts, dict):
            continue

        cleaned = drop_null_values(facts)
        if cleaned == facts:
            continue

        dropped = sorted(set(facts) - set(cleaned))
        field_counts.update(dropped)
        changed.append((r["id"], json.dumps(cleaned)))
        if len(examples) < 15:
            examples.append(
                f"  #{r['id']:>5} {r['company_name'][:28]:<28} {r['analysis_type']:<20} "
                f"dropped: {', '.join(f'{f}={facts[f]!r}' for f in dropped)[:90]}"
            )
        if args.limit and len(changed) >= args.limit:
            break

    print(f"Scanned {len(rows)} key-fact rows; {len(changed)} need repair.\n")
    if examples:
        print("Sample:")
        print("\n".join(examples))
    if field_counts:
        print("\nFields dropped, by frequency:")
        for field, n in field_counts.most_common(20):
            print(f"  {n:>4}  {field}")

    if not changed:
        print("\nNothing to do.")
        return 0

    if args.dry_run:
        print("\n[dry-run] No writes. Re-run without --dry-run to apply.")
        return 0

    conn.executemany(
        "UPDATE dossier_analyses SET key_facts_json = ? WHERE id = ?",
        [(payload, rid) for rid, payload in changed],
    )
    conn.commit()
    print(f"\nRepaired {len(changed)} rows.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
