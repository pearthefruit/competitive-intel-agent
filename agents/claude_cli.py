"""Claude via the user's Claude subscription, through headless Claude Code (`claude -p`).

A last-resort backup provider for agents/llm.py. Opt-in: CLAUDE_CLI_ENABLED=1.

Why the CLI and not the API: there is no API key — the subscription is the account.
`claude -p` authenticates with the logged-in subscription. Do NOT add `--bare`: it
skips OAuth and only accepts ANTHROPIC_API_KEY, i.e. it cannot use the subscription.
ANTHROPIC_API_KEY is stripped from the child env so a stray key can never redirect
billing to an API account.

Quota guard: the same subscription is used for work. Every streamed call reports the
account's real utilization of the 5-hour and 7-day windows (`rate_limit_event`), so
we keep the latest snapshot and refuse to call once either crosses its threshold
(CLAUDE_MAX_5H, default 0.50; CLAUDE_MAX_7D, default 0.70). The snapshot is only as
fresh as our last call — work usage between calls is picked up on the next one, so a
batch can overshoot by at most one call.

Overage ("extra usage") is disabled on this account, so hitting a limit means
refusals, never charges. `total_cost_usd` in the result is a list-price equivalent,
logged as a quota-consumption measure only.
"""

import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

_SNAPSHOT_PATH = Path(__file__).resolve().parent.parent / ".claude_usage.json"
_lock = threading.Lock()
_snapshot = None  # {"five_hour": {"utilization", "resetsAt"}, "seven_day": {...}, "checked_at": epoch}

# Callers size timeouts for fast free models (4-30s). Claude only runs once every
# other provider failed, so a slow answer beats none: a 10-job classify batch takes
# 26-34s on Haiku (~7k output tokens; measured 2026-12-13) against classify.py's 30s.
# The floor only bites on long generations — short prompts still return in 2-3s.
_MIN_TIMEOUT_S = 120

_SYSTEM_PROMPT = (
    "You are a text-generation backend for an analytics application. "
    "Respond directly to the request in the user message and follow its output "
    "format instructions exactly. Do not add preamble or commentary."
)
_JSON_SUFFIX = " Output only valid JSON — no markdown code fences, no prose."


class QuotaGuardBlocked(RuntimeError):
    """Raised when subscription usage is over the configured threshold."""


def enabled():
    return os.environ.get("CLAUDE_CLI_ENABLED", "").strip() not in ("", "0", "false")


def _thresholds():
    def f(name, default):
        try:
            return float(os.environ.get(name, default))
        except ValueError:
            return default
    return f("CLAUDE_MAX_5H", 0.50), f("CLAUDE_MAX_7D", 0.70)


def _load_snapshot():
    global _snapshot
    if _snapshot is None and _SNAPSHOT_PATH.exists():
        try:
            _snapshot = json.loads(_SNAPSHOT_PATH.read_text(encoding="utf-8"))
        except Exception:
            _snapshot = {}
    return _snapshot or {}


def _save_snapshot(windows):
    global _snapshot
    snap = {k: windows[k] for k in ("five_hour", "seven_day") if k in windows}
    snap["checked_at"] = time.time()
    with _lock:
        _snapshot = snap
        try:
            _SNAPSHOT_PATH.write_text(json.dumps(snap, indent=1), encoding="utf-8")
        except Exception as e:
            print(f"[claude] could not persist usage snapshot: {e}")


def usage_status():
    """Current known utilization + whether the guard allows a call.

    A window whose resetsAt has passed counts as 0 — it has rolled over since we
    last looked. Unknown (never called) is allowed: the first call fetches it.
    """
    snap = _load_snapshot()
    max_5h, max_7d = _thresholds()
    now = time.time()

    def util(name):
        w = snap.get(name) or {}
        if not w:
            return None
        if w.get("resetsAt") and now >= w["resetsAt"]:
            return 0.0
        return w.get("utilization")

    u5, u7 = util("five_hour"), util("seven_day")
    reasons = []
    if u5 is not None and u5 >= max_5h:
        reasons.append(f"5-hour usage {u5:.0%} ≥ {max_5h:.0%}")
    if u7 is not None and u7 >= max_7d:
        reasons.append(f"7-day usage {u7:.0%} ≥ {max_7d:.0%}")
    return {
        "enabled": enabled(),
        "available": bool(shutil.which("claude")),
        "five_hour": u5, "seven_day": u7,
        "five_hour_resets_at": (snap.get("five_hour") or {}).get("resetsAt"),
        "seven_day_resets_at": (snap.get("seven_day") or {}).get("resetsAt"),
        "max_5h": max_5h, "max_7d": max_7d,
        "checked_at": snap.get("checked_at"),
        "allowed": not reasons,
        "blocked_reason": "; ".join(reasons) or None,
    }


def call(prompt, model="haiku", timeout=60, json_mode=False):
    """Run one headless Claude call. Returns (text, info).

    info: model (resolved id), input/output/cache tokens, cost_usd, duration_ms.
    Raises QuotaGuardBlocked if over threshold, RuntimeError on any failure
    (with "rate limit" in the message for subscription limits, "timed out" for
    timeouts, so llm.py's existing classifiers handle them).
    """
    status = usage_status()
    if not status["allowed"]:
        raise QuotaGuardBlocked(f"quota guard: {status['blocked_reason']}")

    exe = shutil.which("claude")
    if not exe:
        raise RuntimeError("claude CLI not found on PATH")

    cmd = [
        exe, "-p",
        "--model", model,
        "--output-format", "stream-json", "--verbose",  # stream-json carries rate_limit_event
        "--tools", "",                 # pure text generation, no agent loop
        "--strict-mcp-config",         # don't start the user's MCP servers
        "--disable-slash-commands",    # no skills
        "--setting-sources", "",       # ignore user/project settings and hooks
        "--no-session-persistence",    # don't litter the session history
        "--system-prompt", _SYSTEM_PROMPT + (_JSON_SUFFIX if json_mode else ""),
    ]
    env = {k: v for k, v in os.environ.items() if k != "ANTHROPIC_API_KEY"}

    t0 = time.time()
    try:
        # Prompt goes over stdin: analysis prompts exceed Windows' 32k command-line
        # limit. cwd is an empty temp dir so no project CLAUDE.md is discovered.
        with tempfile.TemporaryDirectory(prefix="sv-claude-") as cwd:
            proc = subprocess.run(
                cmd, input=prompt, capture_output=True, text=True, encoding="utf-8",
                errors="replace", env=env, cwd=cwd, timeout=max(timeout, _MIN_TIMEOUT_S),
            )
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"claude CLI timed out after {max(timeout, _MIN_TIMEOUT_S)}s")

    result = None
    for line in proc.stdout.splitlines():
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if ev.get("type") == "rate_limit_event":
            info = ev.get("rate_limit_info") or {}
            windows = info.get("unifiedWindows") or {}
            if windows:
                _save_snapshot(windows)
            if info.get("status") not in (None, "allowed", "allowed_warning"):
                raise RuntimeError(f"claude subscription rate limit: {info.get('status')} "
                                   f"({info.get('rateLimitType')})")
        elif ev.get("type") == "result":
            result = ev

    if result is None:
        err = (proc.stderr or proc.stdout or "").strip()[-300:]
        raise RuntimeError(f"claude CLI exit {proc.returncode}: {err or 'no result event'}")
    if result.get("is_error") or result.get("subtype") != "success":
        msg = str(result.get("result") or result.get("subtype"))[:300]
        if result.get("api_error_status") == 429 or "limit" in msg.lower():
            raise RuntimeError(f"claude subscription rate limit: {msg}")
        raise RuntimeError(f"claude error ({result.get('api_error_status')}): {msg}")

    text = result.get("result") or ""
    usage = result.get("usage") or {}
    # modelUsage can include a small auxiliary call on another model (seen: a Haiku
    # entry listed first on a Sonnet request), so match the requested alias rather
    # than taking the first key; fall back to whichever model cost the most.
    mu = result.get("modelUsage") or {}
    resolved = next((m for m in mu if model in m), None) or \
        max(mu, key=lambda m: mu[m].get("costUSD") or 0, default=model)
    return text, {
        "model": resolved,
        "input_tokens": (usage.get("input_tokens") or 0)
                        + (usage.get("cache_creation_input_tokens") or 0),
        "cached_tokens": usage.get("cache_read_input_tokens"),
        "output_tokens": usage.get("output_tokens"),
        "thinking_tokens": (usage.get("output_tokens_details") or {}).get("thinking_tokens"),
        "cost_usd": result.get("total_cost_usd"),
        "duration_ms": int((time.time() - t0) * 1000),
    }
