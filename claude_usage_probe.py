"""Measure how much Claude subscription quota real SignalVault work consumes.

Runs N real job-classification batches (10 jobs each, the production prompt) on a
Claude model, writes NOTHING to the DB, and reports list-price cost plus how far the
account's 5-hour / 7-day usage windows moved — then extrapolates to a 100-job batch.

    python claude_usage_probe.py                 # 5 batches on haiku
    python claude_usage_probe.py --batches 3 --model sonnet

Usage windows are reported in whole percent, so a small probe may show +0%; the
list-cost figure is the finer-grained measure. Other Claude use (e.g. work) during the
probe also moves the windows — run it while idle for a clean number.
"""

import argparse
import sqlite3

from dotenv import load_dotenv

load_dotenv()  # before agents imports — see memory: standalone-script .env trap

from agents import claude_cli  # noqa: E402
from agents.classify import BATCH_SIZE  # noqa: E402
from prompts.classify import build_batch_classify_prompt  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--batches", type=int, default=5)
    ap.add_argument("--model", default="haiku")
    ap.add_argument("--db", default="intel.db")
    args = ap.parse_args()

    conn = sqlite3.connect(args.db)
    conn.row_factory = sqlite3.Row
    jobs = [dict(r) for r in conn.execute(
        "SELECT id, title, description, department FROM jobs "
        "WHERE description IS NOT NULL AND length(description) > 200 "
        "ORDER BY RANDOM() LIMIT ?", (args.batches * BATCH_SIZE,))]
    conn.close()
    if not jobs:
        raise SystemExit("no jobs with descriptions in the DB")

    before = claude_cli.usage_status()
    print(f"Before: 5h {before['five_hour']}, 7d {before['seven_day']} "
          f"(as of last Claude call; first probe call refreshes it)")

    total_cost = total_in = total_out = 0
    first_snapshot = None
    n_jobs = 0
    for i in range(0, len(jobs), BATCH_SIZE):
        batch = [{"id": j["id"], "title": j["title"] or "Untitled",
                  "description": j["description"], "department": j["department"] or ""}
                 for j in jobs[i:i + BATCH_SIZE]]
        prompt = build_batch_classify_prompt(batch)
        text, info = claude_cli.call(prompt, model=args.model, timeout=120, json_mode=True)
        if first_snapshot is None:
            first_snapshot = claude_cli.usage_status()  # reading taken during call 1
        n_jobs += len(batch)
        total_cost += info["cost_usd"] or 0
        total_in += info["input_tokens"] or 0
        total_out += info["output_tokens"] or 0
        print(f"  batch {i // BATCH_SIZE + 1}: {len(batch)} jobs, {info['input_tokens']}→"
              f"{info['output_tokens']} tok, ${info['cost_usd']:.4f} list, {info['duration_ms']}ms")

    after = claude_cli.usage_status()
    d5 = (after["five_hour"] or 0) - (first_snapshot["five_hour"] or 0)
    d7 = (after["seven_day"] or 0) - (first_snapshot["seven_day"] or 0)
    per100 = 100 / n_jobs
    print(f"\n{n_jobs} jobs on {info['model']}: ${total_cost:.4f} list, {total_in}→{total_out} tok")
    print(f"Window movement (after first call → end, whole % only): 5h {d5:+.0%}, 7d {d7:+.0%}")
    print(f"Per 100 jobs ≈ ${total_cost * per100:.3f} list, 5h window ≈ {d5 * per100:+.0%}"
          + ("  (<1% resolution — probe more batches for a finer number)" if d5 == 0 else ""))
    print(f"Now: 5h {after['five_hour']:.0%} / limit {after['max_5h']:.0%}, "
          f"7d {after['seven_day']:.0%} / limit {after['max_7d']:.0%}")


if __name__ == "__main__":
    main()
