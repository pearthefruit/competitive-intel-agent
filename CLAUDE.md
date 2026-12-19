# SignalVault — Competitive Intelligence Agent

## What This Is

A competitive intelligence platform that scrapes, classifies, and analyzes company data to produce consulting-ready intelligence briefings. Built as a **portfolio piece** for digital transformation and AI consulting firms (EY Studio+, McKinsey Digital, Deloitte Digital, etc.).

**Value prop:** Help consulting partners identify and qualify digital transformation targets — find companies that need AI, cloud, data, or modernization consulting, score their digital maturity, and map engagement opportunities with estimated scope.

## Stack

- **Backend:** Python, Flask, SQLite (WAL mode)
- **Frontend:** Single-page app in vanilla JS (no framework), Jinja2 template (`web/templates/base.html`)
- **AI:** Multi-provider rotation (Groq, Mistral, Gemini, OpenRouter, plus local Ollama when `OLLAMA_ENABLED=1`: `qwen3.5:4b` leads FAST/CHEAP, `qwen3.5:35b-a3b` is the last REPORT/BRIEFING fallback, thinking disabled via `reasoning_effort: none`; Cerebras is 402/disabled; and last in every chain, the user's **Claude subscription** via headless Claude Code when `CLAUDE_CLI_ENABLED=1` — Haiku for FAST/CHEAP, Sonnet for REPORT, Opus for BRIEFING; see `agents/claude_cli.py`) with automatic fallback, per-model cooldowns, and a response cache (`llm_cache`; `SIGNALVAULT_DEMO=1` replays it on every chain). Free tiers shrink fast — re-audit model ids when failures spike (see memory `signalvault-llm-provider-config`). Chains: `REPORT_CHAIN` (capable models), `BRIEFING_CHAIN` (Gemini-first for structured JSON), `FAST_CHAIN` (8B-14B models for classification/extraction/query generation).
- **Scraping:** httpx + BeautifulSoup + trafilatura, SEC EDGAR, USPTO patents, Reddit RSS, HackerNews, YouTube transcripts, Google News RSS, Blind, TikTok (yt-dlp), 1Point3Acres
- **ML:** scikit-learn TF-IDF for signal classification (no external API)
- **CLI:** Click-based (`main.py`), also serves web UI via `python main.py web --port 5001`

## Interview demo

`demo_set.json` is the curated cast (17 companies across industries, all 8 lenses covered). `python demo_prep.py audit` shows coverage; `python demo_prep.py fill` generates anything missing (resumable, reuses reports of any age). Everything is pre-generated into the DB so the demo path needs no live LLM; set `SIGNALVAULT_DEMO=1` to also replay cached LLM output. Free-form chat stays live.

## Commands

```bash
python main.py web --port 5001          # Web UI (must restart for code changes — use_reloader=False)
python main.py profile --company "X"    # Full company profile (financial + competitors + sentiment + patents)
python main.py chat                     # Interactive chat REPL
python main.py ua-discover --niche "DTC skincare" --top-n 15  # Prospect discovery
```

All analysis commands: `collect`, `classify`, `analyze`, `financial`, `competitors`, `sentiment`, `patents`, `techstack`, `seo`, `pricing`, `ops-maturity`, `compare`, `landscape`, `profile`

## Architecture

### Data Flow

1. **Collect** → scrape ATS job boards → `companies` + `jobs` tables
2. **Classify** → LLM classifies jobs (department, seniority, strategic tags) → `classifications`
3. **Analyze** → analysis agents (financial, competitors, sentiment, patents, techstack, SEO, pricing, hiring, ops_maturity, executive_signals, brand_ad, profile) → reports + key facts on dossier. All agents emit structured `progress_cb` events for real-time UI.
4. **Dossier system** → analyses accumulate per company. Key facts extracted as JSON. Changes between runs detected as timeline events. Fuzzy matching (0.85 threshold) prevents duplicate dossiers.
5. **Niche Evaluation** → after discovery + validation, lightweight financial scan of all companies (Yahoo Finance, SEC EDGAR, LLM fallback). Aggregates into market sizing charts (revenue distribution, company size, growth, geography, sectors). Runs as Phase 2.5 in the pipeline with SSE streaming.
6. **Briefing** → LLM-scored Digital Maturity Score against a rubric, with the overall recomputed programmatically from the sub-scores. Anomaly detection identifies consulting opportunities.

### Key Architectural Decisions

- **DMS scoring is fully LLM-scored** (`agents/briefing.py`), against the rubric with all available evidence; the overall is recomputed in Python from the sub-scores, because LLM arithmetic is never trusted. `agents/scoring.py` still runs, but **only** to produce the algorithmic metadata behind the info-icon audit trail (signals_used, confidence) — its scores are never shown to the model. Three earlier designs were tried and abandoned: hybrid ±10 LLM adjustment (adjusted down too aggressively), fully algorithmic multi-source (too many data gaps — missing headcount, missing patent counts, generic sector labels), and algorithmic base + upward-only LLM bonus (still hamstrung by low algorithmic floors). Don't re-propose them.
- **Chat context management:** Three-pronged approach to prevent context overflow on small models: (1) tool result summarization via secondary LLM, (2) dynamic tool schema selection (31 tools round 1, 11 tools round 2+), (3) condensed system prompt on rounds 2+. Saves ~22K chars per round.
- **LLM-powered discovery queries:** `_build_queries_llm()` in `agents/discover.py` uses `FAST_CHAIN` to decompose complex niche descriptions into targeted search queries. Falls back to template-based generation if LLM fails.
- **Execution log auditability:** Discovery events include per-result metadata (title, URL, source, date) and full company details. Frontend renders as clickable links in pipeline tree mini-cards via `_richDetail` flag.
- **Lens system** (`agents/lens.py`): Configurable evaluation frameworks with custom dimensions, weights, rubrics. Replaces hardcoded CTV scoring. Default "CTV Ad Sales" lens preserved. Prospecting module uses lens scores when available (via `_getScore()` accessor), falls back to UA fit for legacy campaigns. `scoring_lens_id` on campaigns tracks which lens was used; auto-set when companies are scored via lens endpoint.
### Lens Creation — generate / review / commit

`POST /api/lenses/generate` is **preview-only**: it drafts a config with the LLM,
validates it, and returns it. Nothing is written. The user reviews and edits every
field in the builder modal (per-dimension label / weight / evidence sources / rubric,
tier labels, and the prompt-shaping keys) and then commits via `POST /api/lenses`,
which re-validates the posted config because the client can send anything. Previously
`generate` persisted before the user saw the draft, which made a bad generation
permanent — there is still no delete affordance in the UI.

- **`validate_lens_config()` in `agents/lens.py`** is the single validator, shared by
  both routes and the `create_lens` chat tool. It validates each dimension's `sources`
  against `_DISPATCH_REGISTRY` — the runtime source of truth, not the prompt's list.
  This matters because an invented source is otherwise **silent**: `_run_analysis()`
  returns None, no report reaches the scoring prompt, and the scoring prompt's
  missing-report rule pins that dimension to a flat 50 / "Analysis not available" on
  every company forever. Unknown sources are dropped and reported as warnings; a
  dimension left with no source is flagged in the review UI and behind a confirm on
  commit. Also: derives missing dimension keys, de-duplicates colliding keys (they
  would overwrite each other in `sub_scores`), normalizes weights, sorts tier labels
  descending and forces the lowest to `min_score: 0` so every score maps to a label.
- **`unique_lens_slug()`** suffixes `-2`, `-3`... `lenses.slug` is UNIQUE, so a
  same-named lens previously surfaced a raw IntegrityError.
- **Regenerate with feedback**: `build_lens_generation_prompt(name, description,
  feedback=...)` appends the rejection note as a binding constraint, so "regenerate"
  revises rather than re-rolls.
- Frontend: `_lensDraft` holds the uncommitted draft in `chat.js`. Structural edits
  (add/remove dimension or tier, normalize) re-render; text and chip edits mutate the
  draft in place so inputs never lose focus.

- **Niche evaluation** (`agents/niche_eval.py`): Bottom-up market sizing from discovered companies. Lightweight financial scan (Yahoo Finance + SEC EDGAR + LLM fallback for private companies) runs in parallel via ThreadPoolExecutor(5). Aggregates into revenue distribution, company size breakdown, growth signals, geography, and sector charts. Stored as `niche_eval_json` on campaigns. Per-company snapshots cached as `financial_snapshot_json` on dossiers for reuse in full research.
- **Three-tier signal assignment**: (1) TF-IDF keyword classifier (`agents/signals_classify.py`) — scikit-learn bigrams, thread titles weighted 3x, auto-assigns high-confidence matches, learns organically from user assignments. (2) LLM batches of 10 for remaining unassigned. (3) Review queue with suggestions, undo, searchable thread dropdown, "+ New thread".
- **Signal pruning** (`POST /api/signals/prune`): SequenceMatcher >=85% title similarity deduplication. Keeps earliest signal, marks dupes as noise (recoverable), transfers thread links to survivor.
- **Unified targeted search** (`POST /api/signals/search`): Hits 6 sources — Google News, DuckDuckGo News, HackerNews, Reddit, Gov RSS keyword-filtered, FRED keyword search.
- **Stacked board highlights**: Multiple entity/keyword highlights layer additively via `_boardHighlights` array with pill tray. "Link N" and "Brainstorm N" action buttons on multi-select.
- **Interactive brainstorm**: `[[double bracket]]` clickable concepts in brainstorm output — inline search feedback, cross-reference board highlights.
- **Timeline strip** (Level 1): `GET /api/signals/timeline` — horizontal SVG below board, thread bars with signal density dots, domain-colored. Levels 2-3 planned.
- **Multi-domain rendering**: `_parseDomains()` + `_renderDomainBadges()` handles pipe-separated domains, split-color board nodes, alias mapping (SOFTWARE_DEVELOPMENT->tech_ai). `sanitize_domain()` in db.py normalizes LLM-produced domains.
- **Native UI helpers**: `_showToast()`, `_showConfirm()`, `_showInlineInput()` — zero browser dialogs remaining (R8).
- **Resizable detail pane**: Drag handle, width persisted to localStorage, default 380px. Dynamic titles per context (Signal/Thread/Narrative/Review Queue).

### Agent Source Memory (RAG)

**Status:** BUILT (2026-05-19); source-of-record overhaul 2026-07-12 — 10-K section capture fixed (was silently broken: 5MB cap + dead anchor parsing meant zero 10-Ks ever indexed), `source_type` canonicalized (`CANONICAL_SOURCE_TYPES` in source_capture.py; publisher names → `metadata.publisher`; migration `migrate_source_types.py`), chat is retrieval-first over captured sources (answers are plain prose — inline `(source:ID)` citation links are dead, see below), and captured 10-Ks auto-bridge into the Documents module (`ensure_filing_document` in db.py, `file_type='sec_filing'`).

A source capture + embedding layer scoped to the Research module. Agents save raw source content at run time; users interrogate it via "Source Mode" chat in the right pane.

- **Files:** `agents/source_capture.py` (dedup + insert + embed), hook in `agents/financial.py` via `source_cb` param
- **Schema:** `source_documents`, `source_sections` (Item 1/1A/7/7A/8 for 10-Ks stored separately), `source_chunks` (embeddings)
- **Embeddings:** MiniLM, SQLite BLOBs, numpy flat search. Short sources (<600 words) stored as single chunk; 10-Ks section-indexed.
- **Dedup:** by source identity (10-K: company+fiscal_year; 8-K: accession_number; other: URL hash)
- **Chat:** `search_sources` tool, scoped to one company. Source Mode suppresses all other agent tools.
- **No inline citation links for stored sources — answers are plain prose.** Models routinely emitted malformed markdown for them (full-width brackets `【¹](source:4379)】`, doubled parens) that rendered as visible junk, and parsing model output was the wrong place for traceability. Instead `search_sources` emits a `sources_used` progress event with the ids it actually returned, and the Sources pane pins them under "Relevant Sources" — the real retrieval set, not a post-hoc re-rank, and unbreakable by formatting. Reference point is n8n's "chat with the docs". **This is enforced in three places that must agree:** the full system prompt, the *condensed* prompt used on rounds 2+ (`prompts/chat.py` — it contradicted the full prompt and ordered `[¹](source:ID)` citations, which is why malformed links kept appearing), and the `search_sources` tool result itself in `agents/chat.py`, which must never hand the model a pre-built markdown link — a link in the tool output reads as a template and gets copied. Tool results carry `(source #ID · URL)` as plain text. `[¹](url)` citations remain correct for live web results and inside generated reports.
- **UI:** Sources tab in Research right pane → "Chat with these sources" → Source Mode header banner
- **Capture coverage:** all seven analysis agents call `capture_and_embed` — financial, sentiment, competitors, patents, techstack, seo, pricing — plus hiring via `_capture_hiring_sources()` in `analyze.py`. (The old "Phase 2 sentiment / Phase 3 competitors TODO" note was stale; both have been wired for some time.)
- **Retrieval diversity** (`_select_diverse` in `source_capture.py`): chunk counts are wildly uneven by source type — a 10-K averages ~160 chunks, a news article or patent exactly 1. Flat top-k ranking therefore returned **2.3 documents / 1.9 source types on average, with 6.5 of 8 slots from a single document** (measured over 10 real queries across HPE/Oracle/Mastercard/DocuSign/Dave/StubHub); in 5 of 10 cases all 8 slots came from one document. `MAX_CHUNKS_PER_DOC = 3` / `MAX_CHUNKS_PER_SECTION = 2` raise that to **4.5 docs / 3.3 types** for 0.023 of mean cosine (0.493 → 0.470). Thresholding happens *before* selection, and unfilled slots backfill from capped-out chunks, so the caps reshape ranking without ever shrinking the result. Where a company's corpus is genuinely one document the caps correctly change nothing — that is a coverage problem, not a ranking one.
- **Analysis reports are captured as sources** (`analysis_report`, a *synthesis* tier). Hooked into `save_to_dossier()` in `agents/llm.py` — the single choke point every analysis agent funnels through — so all analysis types index their own report automatically with no per-agent changes. Non-fatal by design: a capture failure must never lose an analysis that already ran. `split_report_sections()` splits on `##` headings (reports average ~4.6, max 11), keeps the pre-heading title/exec-summary block as a leading `summary` section, and excludes link-list sections (`## Sources` and friends) from chunking while parsing their URLs into `metadata.cited_urls`.
  - **`analysis_report` had to be added to `CANONICAL_SOURCE_TYPES`.** That frozenset is a hard gate, not advisory — `normalize_source_type()` silently rewrites any unrecognized type to `news_article` and buries the original in `metadata.publisher`. Any new source type must be registered there or it files itself as news.
  - **Only the newest report per (dossier, analysis_type) stays indexed.** `_supersede_prior_reports()` un-indexes older ones (explicit chunk/section/doc deletes — `ON DELETE CASCADE` needs a per-connection `PRAGMA foreign_keys=ON` that isn't guaranteed). Analyses accumulate one row per run, so without this chat would arbitrate between a March and a July version of the same synthesis and cite superseded numbers confidently. Older files stay on disk and in `dossier_analyses`; they just leave the search corpus.
  - **Reports are never presented as evidence.** `SYNTHESIS_SOURCE_TYPES` drives an amber "synthesis" badge in the Sources pane (sorted last), and `search_sources` results tag each synthesis passage inline for the model plus a header note telling it to attribute claims to underlying evidence where possible.
- **Per-source-type slot caps** (`SLOT_CAPS_BY_TYPE`): `analysis_report` 2, `hiring_data` 3 of 8. The per-*document* cap cannot help when one type spreads across many documents — OpenAI has 720 job postings, i.e. 720 separate docs, so nothing else stops hiring filling every slot. Types absent from the dict are uncapped, and unfilled budget still backfills from capped-out chunks, so a company whose only captured material is its own reports still gets a full result set. Verified: HPE gives reports 2 slots while its 10-K keeps 3; Uber, which has nothing else, lets reports fill all of them.
- **Coverage gap (2026-07-30):** 232 of 508 dossiers have been analyzed; only **35 had sources**. The other 197 were analyzed before RAG shipped (~2026-05-14), so retrieval-first chat silently found nothing and fell back to web search — a failure that looks like success. Now handled going forward by the `save_to_dossier()` hook. `backfill_report_sources.py` seeds existing companies (default 5-company set spanning coverage profiles; `--all`, `--company`, `--limit`, `--dry-run`, `--skip-hiring`; idempotent). Deliberately not a mass migration.
  - Note `backfill_10k_sources.py` gates on "has `sec_xbrl`, no `sec_10k`", which structurally cannot reach the 146 sourceless dossiers that had a financial analysis. Re-target it if you want those.
- Storage estimate: ~1MB per company per full financial run

### Documents Module

**Status:** BUILT (2026-05-24, buggy). Full spec at `memory/signalvault-documents-spec.md`.

A reading and capture surface for long-form research documents. User reads → highlights passages → annotations become threads. The module stays thin — synthesis happens through existing threads/narratives/chains.

- **Supported types:** PDF (PyMuPDF), Markdown, plain text, DOCX (python-docx), EPUB (ebooklib), spreadsheets (CSV/TSV via stdlib `csv` with delimiter sniffing, XLSX/XLS via openpyxl `data_only=True` so formulas render as cached values) — each worksheet becomes labelled sections of ≤60 rows rendered as markdown tables; email (extension-extracted HTML), sec_filing (auto-bridged from captured 10-Ks — green "10-K" badge, "View on EDGAR" link, no file affordances)
- **Storage modes:** Reference (opens from original path) or Stored (vault copy at `documents/{id}_{slug}.{ext}`). Emails always stored.
- **Schema:** `documents` (title, source, year, file_type, file_path, stored_path, extracted_text_json), `document_annotations` (selected_text, note, section_index, thread_id)
- **Extraction:** all formats produce `extracted_text_json` — array of `{index, label, text}` sections
- **Annotation → Thread flow:** select text → popover → LLM generates thread title (non-blocking) → thread created with `[document]` source tag
- **Email ingestion:** extension detects Gmail (Phase 1), Substack/Outlook (Phase 2). Mode switcher in popup: Signal | Document. Extracts subject/sender/body HTML → sectioned by H1-H3 headings → `<hr>` splits → paragraph blocks.
- **API:** `POST /api/documents`, `GET /api/documents`, `GET /api/documents/<id>`, `POST /api/documents/<id>/annotations`, etc.
- **Embeddings:** MiniLM (same stack as Source RAG). `backfill_embeddings.py` for retroactive indexing.
- **Phase 2 (TODO):** "Propose narratives" button — LLM clusters document threads into narrative stubs
- **Phase 3 (TODO):** PDF.js rendering (layout-faithful, bounding-box annotations)

### SMB M&A Lens & Operations Maturity

Added to support evaluating $1M-$25M private companies as acquisition targets — a
population the rest of the system was not built for, since none of it has SEC
filings, analyst coverage, or job listings in the `jobs` table.

- **`ops_maturity` analysis type** (`agents/ops_maturity.py`, `scraper/ops_detect.py`,
  `prompts/ops_maturity.py`). Asks whether a business runs on systems or on its owner:
  lead capture, booking funnel, content recency, self-serve, hiring infrastructure,
  vertical operating software. Registered in `_DISPATCH_REGISTRY` (needs_website=True).
  - **Targeted path probing, not BFS crawling.** `probe_paths()` GETs a fixed list of
    known routes (`/pricing`, `/blog`, `/demo`, `/careers`, `/login`, …). The site
    crawler's nav-priority BFS returns whichever three links are in the header, so
    absence in its output means nothing; probing a known list makes absence a finding.
  - **Two failure modes are detected explicitly, because both otherwise produce a
    confident and wrong "this business has no funnel" verdict.** `blocked` — a WAF
    challenge is served as a real HTML body with a 403, so `is_blocked()` catches it
    and the agent aborts rather than reporting a false negative (jobber.com does this).
    `catchall` — some sites return 200 for every URL including nonsense ones, which
    would score as maximally mature; a control probe against a random path detects it
    and any page whose body matches the control is discarded (zabbs.com does this).
    When either fires, `probe_quality.absence_is_meaningful` is False and the prompt
    is told absence proves nothing.
  - Content **recency** is the signal, not existence — a blog last posted to two years
    ago is a worse sign than no blog, because a program started and died.
- **SMB M&A preset lens** (`smb-ma`): earnings quality 30%, ops maturity 25%, digital
  leverage 20%, market dynamics 15%, owner dependency 10%. Six analyses per target
  (financial, ops_maturity, techstack, brand_ad, competitors, sentiment).
  - `digital_leverage` scores **headroom, not sophistication** — an unexploited channel
    on a real business scores higher than an already-optimized paid program, because
    the acquirer's post-close lever is bigger.
- **Two new lens config keys, both defaulted so existing lenses are unchanged:**
  `scope_guidance` (the Big 4 `$500K-1M`-minimum scope bands are absurd on a $4M target —
  they quote a fee larger than the target's annual profit) and `opportunities_framing`.
  Both are in `_LENS_CONFIG_SCHEMA` too, so lenses built through the "Create New Lens"
  modal can set them — otherwise any user-generated small-company lens silently inherits
  the enterprise scope bands. `POST /api/lenses/generate` persists the config dict
  verbatim, so no per-key wiring is needed when adding further config keys.
- **Revenue estimators are now in the financial fallback chain.**
  `scraper/revenue_estimators.py` existed but was only called from `niche_eval.py`, so
  `financial_analysis()` dead-ended for private SMBs. Now runs when there is no ticker
  and no 990. New `local_services` business type covers trades/medical/personal-care —
  the largest lower-middle-market M&A population, previously classified as `other`
  (= no estimator). ⚠ Its per-vertical multipliers in `_LOCAL_SERVICE_PROFILES` are
  **unvalidated industry priors** that set the order of magnitude, not the number, and
  the 4-year review-accumulation window is an assumption stated in every
  `estimate_basis` string. Estimates are captured as the `revenue_estimate` source type,
  which is in `SYNTHESIS_SOURCE_TYPES` so they can never be mistaken for a disclosure.
- **Tech detection**: Google analytics products are now split by ID format rather than
  script name (`G-` = GA4, `UA-` = Universal Analytics, dead since Jul 2023 and a real
  negative signal, `AW-` = Ads conversion, `GTM-` = Tag Manager) — they all load from
  googletagmanager.com, so the old single "Google Analytics" bucket hid the useful
  distinction. Added ~50 SMB fingerprints across Email & SMS Marketing, Scheduling &
  Booking, Vertical Operating Software, Reviews & Social Proof, Subscriptions & Billing,
  and SMB Finance & Payments. For a sub-$25M company what the business *runs on* is a
  far better maturity signal than its frontend framework. Note Instagram has no pixel of
  its own (IG conversions fire the Meta pixel) and Meta's Conversions API is server-side
  and undetectable from page source.
  - ⚠ `FINGERPRINTS` patterns are matched with `re.IGNORECASE`, so `[A-Z0-9]` in an ID
    pattern is not case-sensitive — anchor ID patterns on surrounding context.

### Two Modules

- **Research** — three-pane layout: navigation (Reports/Dossiers/Chat) | chat with SSE streaming + tool execution | report/dossier/briefing viewer
- **Prospecting** — four-pane layout: niche input + campaign sidebar | execution engine (pipeline tree flowchart) | market summary (company selection) | company detail. Three-phase: Discover (LLM-powered search) → Niche Evaluation (bottom-up market sizing) → Research (lens-based scoring). Supports recursive "Find Similar" discovery trees (max depth 3) with bidirectional navigation (breadcrumb up, Related Explorations down).

### Pipeline Tree Component

Shared `renderPipelineTree()` renders flowchart cards with horizontal fan-out for data sources. Used by `_discoverLogToTree()` (discovery execution logs), `_structuredStepsToTree()` (chat tool progress), and `_buildToolStepsTree()` (bridge fallback). Fullscreen overlay via `.exec-overlay`.

## Code Conventions

- **NEVER hardcode API keys** — always `os.environ.get()`
- LLM calls go through `agents/llm.py` (`generate_text`, `generate_json`)
- Every analysis agent calls `save_to_dossier()` to persist results + extract key facts
- All prompts live in `prompts/` — one file per analysis type
- Chat tools defined in `prompts/chat.py`, executed in `agents/chat.py`
- Citation format: Perplexity-style clickable superscript links `[¹](url)`
- Flask server runs with `use_reloader=False` — must restart to pick up code changes
- Dark theme always — `#0a0a0a` backgrounds, blue/purple accents, 11-13px body text

## Environment Variables

```
GEMINI_API_KEYS     # Comma-separated (multi-key rotation per model)
GROQ_API_KEY
CEREBRAS_API_KEY
MISTRAL_API_KEY
OPENROUTER_API_KEY  # Free-tier models
USPTO_API_KEY       # Falls back to PATENTSVIEW_API_KEY
CLAUDE_CLI_ENABLED  # 1 = Claude subscription as last-resort provider (needs `claude` on PATH, logged in)
CLAUDE_MAX_5H       # Quota guard: stop calling Claude at this share of the 5-hour window (0.50)
CLAUDE_MAX_7D       # ...or of the 7-day window (0.70). Subscription is shared with work.
```

### Claude subscription backup (`agents/claude_cli.py`)

- Runs `claude -p` with no tools/MCP/skills/settings and an empty temp cwd (no CLAUDE.md leaks in; ~900 tokens fixed overhead per call). Prompt goes over stdin (Windows 32k arg limit). **Never add `--bare`** — it skips OAuth and only accepts an API key, i.e. cannot use the subscription. `ANTHROPIC_API_KEY` is stripped from the child env.
- **Quota guard:** `--output-format stream-json` emits a `rate_limit_event` with the account's real 5-hour / 7-day utilization. Latest snapshot is kept in `.claude_usage.json` (gitignored; OneDrive syncs it, so Mac and Windows share it — same subscription). Calls are skipped (no cooldown) once over threshold; a window past its `resetsAt` counts as 0. Snapshot is only as fresh as the last Claude call, so a batch can overshoot by one call.
- Overage is disabled on the account: hitting a limit means refusals, never charges. `cost_usd` in `llm_usage` is list-price equivalent — a quota measure only.
- List chains accept `"provider:model"` (e.g. `"claude:opus"`) to pin a model for that chain.
- Timeout floor 120s: a 10-job classify batch takes 26–34s on Haiku.
- **Measured 2026-12-13:** 50 real job classifications on Haiku moved the 5-hour window ≤1 point ($0.035 list). Re-measure with `python claude_usage_probe.py [--batches N] [--model sonnet]` (writes nothing to the DB).
- Not covered: chat (uses Gemini function calling directly, not `generate_text`).

## Legacy Notes

- `agents/ua_fit.py` / `prompts/ua_fit.py` — legacy CTV-specific ICP scoring, superseded by lens system. `validate_websites()` and `generate_vertical_insight()` still used as fallbacks. DB columns `ua_fit_json`, `ua_fit_generated_at` preserved for backward compat. Prospecting module prefers `lens_score` over `ua_fit` via `_getScore()` helper in frontend.
- Chat tools renamed from `ua_*` prefix: `discover_prospects`, `score_prospect`, `get_scored_prospects`
- CLI commands still use `ua-discover`, `ua-fit`, `ua-pipeline` names
- ICP Wizard system (`icp_profiles` table, 5-step survey modal) dormant but preserved

## Signals Module

Five-tab intelligence monitoring workspace: Signals -> Threads -> Narratives -> Board -> Execution.

### Key API Routes (Signals)
- `GET /api/signals/search` — filter existing signals by keyword
- `POST /api/signals/search` — unified targeted search (6 sources: Google News, DuckDuckGo News, HackerNews, Reddit, Gov RSS, FRED)
- `GET /api/signals/timeline?days=60` — signal density data for timeline strip
- `POST /api/signals/prune` — deduplicate signals (>=85% title similarity)
- `GET/POST /api/signals/review-queue/*` — three-tier assignment review queue

### Thread Splitting
- Minimum 6 signals required (raised from 3)
- Post-LLM validation drops sub-threads with <2 signals

### Board (canvas knowledge graph, `board-v2.js`; legacy SVG board removed 2026-12-19)
- `GET /api/board/graph` (`agents/board_graph.py`): typed nodes (`n:` narrative, `t:` thread, `e:` entity keyed by value, `p:` prediction, `s:` unassigned signal) and directed links `[src, tgt, rel, extra]` — `part of`, `mentioned in`, `spawned`, `evidence` (stance counts), `linked`. Thread **evidence tier** = min(3, in narrative + has predictions + linked + 3+ signals), computed server-side. Bulk SQL only.
- `web/static/js/board-v2.js` renders; `board.js` keeps the shared actions it calls (highlights, keyword search, context-menu actions, link/merge, notes, drop actions, narrative pane). Spiral (by tier, Untriaged outermost) or Manual (saved `board_positions`, compressed by a display-only scale `MS` — stored coordinates stay raw).
- Interactions: hover lights neighbours · click opens the detail pane + Connections card · shift-click multi-select · right-click menu · middle-click connects two threads · double-click centres (Manual: on empty space adds a note) · Find box filters names, Enter stacks a signal-text highlight (R10) · drag signals from a thread's detail pane onto a thread to move them, or onto empty space to name a new thread · Full screen (Esc exits) · Timeline docks below.
- Highlights from other tabs ("Highlight on board" in Threads/Chains/Execution, narrative pane) go through `_addBoardHighlight`; pills render into the rail tray `#bv2-hl`.
- `GET /api/board` and `GET /api/signals/graph` have no frontend caller since the legacy removal (kept server-side).
- Design + lessons: memory `knowledge/signals-module/board-v2-design.md`.

### SQLite Threading
- DB connections created inside worker threads for resynthesize (avoids cross-thread errors)

## Planned Improvements

- **Predictions System** (WORKING as of 2026-07-19): Falsifiable second-order effects generated from signals/threads/narratives — "if X, then Y observable via Z by date D." Backend `agents/predictions.py`, frontend `web/static/js/predictions.js`, schema `predictions` + `prediction_evidence`. Predictions tab revived 2026-07-19 (`d10bae2`) with detail in the shared right pane — the earlier "rebuild as ribbon, not tab" note is obsolete. Lifecycle engine (`3c05aae`): date-anchored prompts, 14d-grace expiry sweep, overdue state, auto-resolution suggestions. Evidence matching uses `semantic_candidates()` — MiniLM cosine at `MIN_MATCH_SIMILARITY = 0.50` over `predictions.claim_embedding`, top-5 cap. Raised from 0.45 after an A/B showed the judge calls nearly every 0.45–0.50 pair 'unrelated' (cost with no evidence yield). **Do not revert this to keyword/IDF overlap: measured at 120 signals × 136 predictions, lexical ranking is uncorrelated with topic and no threshold fixes it — IDF is meaningless at this corpus size.** Backfill embeddings with `backfill_prediction_embeddings.py`. Scan/feed fan-out is wired (`/api/signals/scan` drains the `signals.predictions_matched_at` queue via `match_pending_signals_async`); retro-matching is built (Phase 2c, `retro_match_prediction`, called from both generators via `_retro_match_new`). Remaining: narrative scorecards. (Board ghost nodes: done — predictions are nodes on the canvas board.)

  **The qualitative path is not calibration-scoreable — by construction.** `expected_by` is `today + horizon_days` where the LLM picks `horizon_days` freely (prompt guidance is just "30-180 days realistically"), so deadlines have no external referent — the 14d grace window exists to absorb that. And `confidence` is an ordinal `1-5`, not a probability, so no proper scoring rule applies. The ~174 existing predictions are retroactively unscoreable. This is fine — that path is for linking and narrative evidence, not for a track record. Full spec at `memory/signalvault-predictions-spec.md`.

- **Binary Forecasts** (BUILT 2026-07-19, needs `FRED_API_KEY`): the Brier-scoreable prediction path. `agents/forecasts.py` + `prompts/forecasts.py`, CLI `python main.py forecast [--signal-id N] [--resolve] [--score]`. Shares the `predictions` table, discriminated by `resolution_kind`: `NULL`/`'llm_judge'` = existing qualitative rows, `'series'` = binary forecasts. A forecast is a yes/no statement about a FRED series ("UNRATE above 4.3% in the 2026-10-01 observation") with a real `probability` 0-1; resolution is a number fetch, and `brier_score` is stored per row.
  - **The date comes from the release calendar, not the model** — that is the whole point. `target_period` is the observation date; `expected_by` is only an estimate of when it publishes.
  - **Series are picked from a fixed catalog** (`scraper/fred_api.KEY_INDICATORS`, 15 series) and the prompt is shown each series' *current value*. Both constraints are load-bearing: free-form IDs hallucinate, and a model that cannot see the current level picks thresholds that are already settled — those score perfectly and mean nothing. `build_catalog()` drops any series it cannot get a live value for; no key → empty catalog → generation no-ops rather than forecasting blind.
  - **`basis` — level vs. percent change.** A per-series property in `_BASIS`, never the model's choice. `'level'` for mean-reverting rates/ratios/spreads (UNRATE, FEDFUNDS, DGS10, VIXCLS, ICSA, HOUST, UMCSENT, DEXUSEU, T10YIE, BAMLH0A0HYM2); `'change_pct'` for trending index levels and cumulative counts (CPIAUCSL, PAYEMS, GDP, RSXFS, INDPRO). **Why this exists:** the first CPI forecast the system produced was "CPI below 333.0" against a 332.568 baseline at 75% — two months of ordinary inflation breaks that on drift alone, so it was a near-certain miss dressed as a considered call. On a trending series a level threshold near the current value is decided by drift, not by the signal. Forecasting the period-over-period change is also what real forecasters do; nobody predicts the CPI index level. The prompt renders the catalog in two clearly separated groups and shows change-basis series their recent period-over-period moves (not just the level) so thresholds anchor on the change distribution. Resolution computes the change from the prior observation; `resolved_value` holds the compared quantity, with `resolved_level` and `prior_value` kept for audit.
  - **Rows with `basis` NULL predate this split and resolve as level forecasts.** Do not backfill them to a change basis — reinterpreting a forecast after the fact is how a calibration record stops meaning anything. Same reason a forecast you have come to doubt gets left in place to resolve (#175 is exactly this).
  - `_validate()` rejects bad forecasts (unknown series, probability out of range, past target period) rather than repairing them — a repaired forecast is one nothing actually predicted.
  - **Returning zero forecasts is a normal outcome** — most signals bear on no macro series. But an empty list from the model and an LLM outage must never collapse into the same result: `generate_json` returns `None` when every provider fails, so the naive `(result or {}).get("forecasts", [])` reports a total outage as "the model considered this and declined." That drills holes in the calibration record that look like conservatism rather than downtime. Provider failure now raises `ForecastUnavailable`; only a real `{"forecasts": []}` counts as a decline. This bit during first testing — every signal appeared to decline while the providers were simply down.
  - Two integration points: series rows leave `claim_embedding` NULL so `semantic_candidates()` already excludes them from the evidence judge (no change needed); `sweep_expired_predictions()` was changed to skip `resolution_kind='series'` — expiring a forecast because a release ran late would bias the Brier score toward whatever publishes on time.
  - Not yet wired: no auto-generation on capture (cost + most signals don't qualify), no API route, no UI surface, no resolver cron. Generation is untested end-to-end pending a FRED key; schema/resolution/scoring/sweep-isolation are tested.
- **Thread naming and dedup**: titles too generic (e.g. "Labor Market Trends" duplicated); fuzzy dedup misses same-domain near-dupes
- **Keyboard nav — `e` key**: edit signal body in Global Signals module (all other keys built)
- **Documents module bug fixes**: module is functional but buggy (2026-05-24)
- **Temporal analysis smarts**: Skip same-day comparisons, compare against oldest analysis for long-term trends, minimum 24h gap before flagging changes
- **Multi-source job collection**: Multiple ATS boards per company
- **Briefing diff view**: Side-by-side comparison between analysis runs
- **Timeline Levels 2-3**: Thread lifecycle bars with range selector (L2), causal timeline with predictions (L3) — see `knowledge/signals-module/timeline-plan.md`
