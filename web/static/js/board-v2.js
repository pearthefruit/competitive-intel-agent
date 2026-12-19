// ===================== BOARD V2 — evidence knowledge graph (canvas) =====================
// Design + rationale: memory knowledge/signals-module/board-v2-design.md
// Data: GET /api/board/graph (agents/board_graph.py) — typed nodes, directed named links.
//
// One question: where is the weight of evidence, how is it connected, and what
// hasn't been worked yet? Two arrangements:
//   Spiral — one arm from Core (evidence tier 3) out to the Untriaged coil (tier 0),
//            then unassigned signals. Position means something.
//   Manual — your saved positions + notes (the old board's canvas), unplaced
//            threads parked on a small spiral beside them.
// One meaning per channel: size = signals, colour = switchable, solid = evidence /
// see-through = claim (predictions), ring = made by you (manual link, narrative).
//
// Cross-module globals (var, per the refactor extraction rule):
var _bv2Active = false;  // read by board.js highlight hooks and loadBoard()

(function () {
    'use strict';
    const $ = (id) => document.getElementById(id);
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const REDUCED = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    // ---------- vocabulary ----------
    const TIER = {
        3: { word: 'Core', note: 'At least 3 of: in a narrative, has predictions, linked, 3+ signals' },
        2: { word: 'Worked', note: '2 of: in a narrative, has predictions, linked, 3+ signals' },
        1: { word: 'Started', note: '1 of: in a narrative, has predictions, linked, 3+ signals' },
        0: { word: 'Untriaged', note: 'None yet. Merge it, link it, or dismiss it.' },
    };
    const BAND_LABEL = { 3: 'CORE', 2: 'WORKED', 1: 'STARTED', 0: 'UNTRIAGED', '-1': 'UNASSIGNED SIGNALS' };
    const BASIS_WORD = { narrative: 'In a narrative', predictions: 'Has predictions', linked: 'Linked (by you or a bridge entity)', dense: '3+ signals' };
    const LAYERS = [
        ['thread', 'Threads'], ['narrative', 'Narratives'], ['entity', 'Bridge entities'],
        ['concept', 'Concepts & outlets'], ['pred_open', 'Open predictions'],
        ['pred_closed', 'Expired / resolved predictions'], ['signal', 'Unassigned signals'],
    ];
    const LAYER_DEFAULT = { thread: true, narrative: true, entity: true, concept: false, pred_open: true, pred_closed: false, signal: false };
    const KIND_WORD = { thread: 'Thread', narrative: 'Narrative', entity: 'Entity', prediction: 'Prediction', signal: 'Unassigned signal' };
    const REL_OUT = { 'mentioned in': 'Mentioned in', 'part of': 'Part of narrative', spawned: 'Predictions it spawned', evidence: 'Evidence for', linked: 'Linked to' };
    const REL_IN = { 'mentioned in': 'Entities it mentions', 'part of': 'Threads in it', spawned: 'Spawned by', evidence: 'Evidence from', linked: 'Linked to' };
    const DIRECTED = { 'mentioned in': true, 'part of': true, spawned: true, evidence: true, linked: false };
    const SRC = { news: ['News', '#3b82f6'], social: ['Social', '#f97316'], government: ['Government', '#14b8a6'], instagram_feed: ['Instagram', '#ec4899'], other: ['Other', '#a1a1aa'] };
    const PRED = { open: ['Open', '#06b6d4'], confirmed: ['Confirmed', '#22c55e'], refuted: ['Refuted', '#ef4444'], expired: ['Expired', '#71717a'] };
    const RECENCY = [['r4', 'Newest quarter', '#67e8f9'], ['r3', 'Second quarter', '#22b8d4'], ['r2', 'Third quarter', '#0e7490'], ['r1', 'Oldest quarter', '#164e63']];
    const STANCE = { supports: '#22c55e', partial: '#eab308', refutes: '#ef4444' };
    const NARR_COLOR = '#a855f7', ENTITY_COLOR = '#d4d4d8', WEAK_COLOR = '#71717a', NONE_COLOR = '#52525b';
    const TIER_RAMP = { 3: '#e4e4e7', 2: '#a1a1aa', 1: '#52525b', 0: '#27272a' };

    const domainKeys = () => Object.keys(typeof _DOMAIN_COLORS !== 'undefined' ? _DOMAIN_COLORS : {});
    function mapDomain(raw) {
        const k = String(raw || '').toLowerCase().trim();
        if (typeof _DOMAIN_COLORS !== 'undefined' && _DOMAIN_COLORS[k]) return k;
        if (typeof _DOMAIN_ALIASES !== 'undefined' && _DOMAIN_ALIASES[k]) return _DOMAIN_ALIASES[k];
        return null;
    }
    function allDoms(d) {
        if (d._doms) return d._doms;
        const out = [];
        (d.domains || []).forEach((x) => { const m = mapDomain(x); if (m && !out.includes(m)) out.push(m); });
        return (d._doms = out);
    }
    const domKey = (d) => allDoms(d)[0] || 'none';
    const recKey = (d) => (d.recency == null ? 'none' : d.recency >= 0.75 ? 'r4' : d.recency >= 0.5 ? 'r3' : d.recency >= 0.25 ? 'r2' : 'r1');
    function predKey(d) {
        if (d.kind === 'prediction') return PRED[d.status] ? d.status : 'expired';
        const p = d.pred || {};
        return p.open ? 'open' : p.refuted ? 'refuted' : p.confirmed ? 'confirmed' : p.expired ? 'expired' : 'none';
    }

    // Colour modes. `applies` = which kinds carry this dimension; the rest keep
    // their fixed colour and pass its filters (a narrative has no source type).
    const MODES = {
        domain: {
            label: 'Domain', applies: (k) => k === 'thread' || k === 'signal' || k === 'prediction',
            key: domKey, has: (d, c) => (c === 'none' ? !allDoms(d).length : allDoms(d).includes(c)),
            cats: () => domainKeys().map((k) => [k, (typeof _DOMAIN_LABELS !== 'undefined' && _DOMAIN_LABELS[k]) || k, _DOMAIN_COLORS[k]]).concat([['none', 'No domain', NONE_COLOR]]),
        },
        recency: {
            label: 'Recency', applies: (k) => k === 'thread' || k === 'signal',
            key: recKey, has: (d, c) => recKey(d) === c,
            cats: () => RECENCY.concat([['none', 'Unknown', NONE_COLOR]]),
            hint: 'Relative to the newest signal collected, not to today.',
        },
        source: {
            label: 'Source', applies: (k) => k === 'thread' || k === 'signal',
            key: (d) => (d.src ? (SRC[d.src] ? d.src : 'other') : 'none'),
            has: (d, c) => MODES.source.key(d) === c,
            cats: () => Object.entries(SRC).map(([k, v]) => [k, v[0], v[1]]).concat([['none', 'No signals', NONE_COLOR]]),
            hint: 'Threads take their most common source type.',
        },
        pred: {
            label: 'Predictions', applies: (k) => k === 'thread' || k === 'prediction',
            key: predKey, has: (d, c) => predKey(d) === c,
            cats: () => Object.entries(PRED).map(([k, v]) => [k, v[0], v[1]]).concat([['none', 'No predictions', NONE_COLOR]]),
            hint: 'Threads: open beats refuted beats expired.',
        },
    };
    function catColor(mode, k) {
        const hit = MODES[mode].cats().find((c) => c[0] === k);
        return hit ? hit[2] : NONE_COLOR;
    }
    function colorOf(d) {
        if (d.kind === 'narrative') return NARR_COLOR;
        if (d.kind === 'entity') return d.weak ? WEAK_COLOR : ENTITY_COLOR;
        const m = MODES[S.mode];
        return m.applies(d.kind) ? catColor(S.mode, m.key(d)) : NONE_COLOR;
    }
    const layerOf = (d) => (d.kind === 'entity' ? (d.weak ? 'concept' : 'entity')
        : d.kind === 'prediction' ? (d.status === 'open' ? 'pred_open' : 'pred_closed') : d.kind);
    function radiusOf(d) {
        switch (d.kind) {
            case 'narrative': return 12;
            case 'thread': return Math.min(20, 3.6 + Math.sqrt(d.signals || 0) * 2.1);
            case 'entity': return d.weak ? 2.8 : Math.min(8, 3 + (d.threads || 0) * 0.9);
            case 'prediction': return 2.4;
            default: return 2.2;
        }
    }

    // ---------- state ----------
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem('bv2_state') || '{}'); } catch (e) { saved = {}; }
    const S = {
        nodes: [], links: [], adj: [], index: new Map(), meta: {}, notes: [],
        arrange: saved.arrange || 'spiral', mode: MODES[saved.mode] ? saved.mode : 'domain',
        layers: Object.assign({}, LAYER_DEFAULT, saved.layers || {}),
        f: { cat: { domain: new Set(), recency: new Set(), source: new Set(), pred: new Set() }, tier: new Set() },
        q: '', sel: -1, hover: -1, trace: false,
        motion: !REDUCED && saved.motion !== false,
        hl: null, hlMatch: null, connectFrom: -1, dropTarget: -1,
        px: -1e4, py: -1e4, mx: 0, my: 0, wx: 0, wy: 0, mouseIn: false,
    };
    const persist = () => localStorage.setItem('bv2_state', JSON.stringify({ arrange: S.arrange, mode: S.mode, layers: S.layers, motion: S.motion }));

    // ---------- colours from the theme ----------
    let C = {};
    function readColors() {
        const cs = getComputedStyle(document.documentElement), v = (k, f) => cs.getPropertyValue(k).trim() || f;
        C = {
            ink: v('--text-primary', '#f4f4f5'), ink2: v('--text-secondary', '#c4c4cc'), muted: v('--text-muted', '#71717a'),
            bg: v('--bg-primary', '#09090b'), accent: v('--accent', '#06b6d4'), purple: v('--purple', '#a855f7'),
            edge: '#52525b', guide: 'rgba(244,244,245,0.035)',
        };
        C.font = getComputedStyle(document.body).fontFamily || 'Inter, sans-serif';
    }
    function rgba(hex, a) {
        const h = String(hex).trim().replace('#', '');
        if (!/^([0-9a-f]{3}|[0-9a-f]{6})$/i.test(h)) return hex;
        const f = h.length === 3 ? h.split('').map((c) => c + c).join('') : h, n = parseInt(f, 16);
        return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
    }

    // ---------- DOM ----------
    let built = false, cv, ctx, stage, tip, rail, notesLayer;
    function buildDom() {
        const host = $('board-subtab-graph');
        if (!host) return false;
        const root = document.createElement('div');
        root.id = 'bv2';
        root.className = 'bv2';
        root.innerHTML = `
          <aside class="bv2-rail" id="bv2-rail" aria-label="Board controls">
            <div class="bv2-seg" id="bv2-arrange" role="radiogroup" aria-label="Arrangement">
              <button type="button" data-arrange="spiral">Spiral</button><button type="button" data-arrange="manual">Manual</button>
            </div>
            <label class="bv2-lbl" for="bv2-q">Find</label>
            <input id="bv2-q" type="search" placeholder="Filter by name · Enter searches all signals" autocomplete="off">
            <div id="bv2-hl" class="bv2-hl" hidden></div>
            <div class="bv2-lbl">Colour by</div>
            <div class="bv2-pills" id="bv2-mode" role="radiogroup" aria-label="Colour by"></div>
            <div id="bv2-legend" class="bv2-legend"></div>
            <div class="bv2-lbl">Evidence tier <span class="bv2-lbl-note">(spiral position)</span></div>
            <div id="bv2-tiers" class="bv2-legend"></div>
            <div class="bv2-lbl">Show</div>
            <div id="bv2-layers" class="bv2-layers"></div>
            <div id="bv2-active" class="bv2-active" hidden></div>
            <div id="bv2-multi" class="bv2-multi" hidden></div>
            <div id="bv2-conn" class="bv2-conn" hidden></div>
            <div class="bv2-btns">
              <button type="button" class="bv2-btn" id="bv2-fit">Fit</button>
              <button type="button" class="bv2-btn" id="bv2-motion"></button>
              <button type="button" class="bv2-btn" id="bv2-timeline">Timeline</button>
              <button type="button" class="bv2-btn" id="bv2-full">Full screen</button>
            </div>
          </aside>
          <div class="bv2-main">
            <div class="bv2-kpis" id="bv2-kpis"></div>
            <div class="bv2-stage" id="bv2-stage">
              <canvas id="bv2-canvas" role="img" aria-label="Evidence graph of threads, narratives, entities and predictions"></canvas>
              <div class="bv2-notes" id="bv2-notes"></div>
              <div class="bv2-tip" id="bv2-tip" hidden></div>
              <div class="bv2-zoom"><button type="button" id="bv2-in" aria-label="Zoom in">+</button><button type="button" id="bv2-out" aria-label="Zoom out">−</button></div>
              <div class="bv2-help" id="bv2-help"></div>
              <div class="bv2-empty" id="bv2-empty" hidden>No threads yet. Run a scan to collect signals.</div>
            </div>
          </div>`;
        host.insertBefore(root, host.firstChild);
        cv = $('bv2-canvas'); ctx = cv.getContext('2d'); stage = $('bv2-stage'); tip = $('bv2-tip'); rail = $('bv2-rail'); notesLayer = $('bv2-notes');
        wireDom();
        built = true;
        return true;
    }


    // ---------- loading ----------
    let loadSeq = 0, userView = false, first = true;
    function loadBoardV2() {
        if (!built && !buildDom()) return;
        _bv2Active = true;
        readColors();
        const detailPane = $('signals-detail');
        const activeT = typeof _activeThreadId !== 'undefined' && _activeThreadId;
        const activeN = typeof _activeNarrativeId !== 'undefined' && _activeNarrativeId;
        if (detailPane && !activeT && !activeN) detailPane.style.display = 'none';
        const seq = ++loadSeq;
        setHelp('Loading…');
        fetch('/api/board/graph')
            .then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })
            .then((g) => { if (seq === loadSeq) ingest(g); })
            .catch((e) => { console.error('[board v2] load failed', e); setHelp('Board failed to load. Is the server up to date? Restart it after pulling.'); });
    }

    function ingest(g) {
        const prev = new Map(S.nodes.map((d) => [d.id, d]));
        const selId = S.sel >= 0 && S.nodes[S.sel] ? S.nodes[S.sel].id : null;
        S.nodes = g.nodes || []; S.links = g.links || []; S.meta = g.meta || {}; S.notes = g.notes || [];
        S.index = new Map(S.nodes.map((d, i) => [d.id, i]));
        S.adj = S.nodes.map(() => []);
        S.links.forEach(([a, b, rel], li) => { S.adj[a].push([b, rel, 1, li]); S.adj[b].push([a, rel, -1, li]); });
        S.nodes.forEach((d, i) => {
            d.layer = layerOf(d); d.r = radiusOf(d); d.cr = 1;
            d.ph = (i * 2.399) % (Math.PI * 2); d.ph2 = (i * 1.618) % (Math.PI * 2);
            d.w = 0.00045 + (((i * 37) % 17) / 17) * 0.00045;
            const p = prev.get(d.id);
            d.ca = p ? p.ca : 0; d.x = p ? p.x : null; d.y = p ? p.y : null;
            d.vx = d.vy = 0; d.fx = null; d.appear = 0;
        });
        S.sel = selId && S.index.has(selId) ? S.index.get(selId) : -1;
        S.hover = -1;

        // Compatibility shims: legacy helpers (create narrative, brainstorm titles)
        // read thread lists from _boardData / _graphData.
        const compat = S.nodes.filter((d) => d.kind === 'thread').map((d) => ({ id: d.ref, type: 'thread', title: d.label, domain: (d.domains || []).join('|'), signal_count: d.signals }));
        try { _boardData = { nodes: compat, edges: [], notes: S.notes }; } catch (e) { /* board.js not loaded */ }
        try { _graphData = { nodes: compat, edges: [] }; } catch (e) { /* ignore */ }

        $('bv2-empty').hidden = S.nodes.some((d) => d.kind === 'thread');
        layout();
        if (first) { bloom(); first = false; }
        S.nodes.forEach((d) => { if (d.x == null) { d.x = d.hx; d.y = d.hy; } });
        syncHighlights();
        buildRail();
        renderNotes();
        if (!userView) fit(true);
        setHelp();
        wake();
    }

    // ---------- visibility + filters ----------
    function shown(d) {
        if (!S.layers[d.layer]) return false;
        if (d.kind === 'prediction') {
            if (!d.parent || !S.index.has(d.parent)) return false;
            return shown(S.nodes[S.index.get(d.parent)]);
        }
        return true;
    }
    function domainFilterOk(d) {
        if (d.kind !== 'thread' && d.kind !== 'signal') return true;
        if (typeof _activeDomains === 'undefined' || typeof _ALL_DOMAINS === 'undefined') return true;
        if (_activeDomains.size >= _ALL_DOMAINS.length) return true;
        const ds = allDoms(d);
        return !ds.length || ds.some((x) => _activeDomains.has(x));
    }
    function passes(d) {
        for (const m of Object.keys(MODES)) {
            const F = S.f.cat[m];
            if (F.size && MODES[m].applies(d.kind) && ![...F].some((c) => MODES[m].has(d, c))) return false;
        }
        if (S.f.tier.size && d.kind === 'thread' && !S.f.tier.has(String(d.tier))) return false;
        return domainFilterOk(d);
    }
    const matchesQ = (d) => !S.q || (d.label + ' ' + (d.sub || '')).toLowerCase().includes(S.q);
    const anyFilter = () => S.f.tier.size > 0 || Object.values(S.f.cat).some((F) => F.size > 0);

    // ---------- layout ----------
    const SP = { a: 40, coil: 58, marks: [], end: 0, phi: 0, spin: 0 };
    const band = (d) => (d.kind === 'signal' ? -1 : d.tier || 0);
    const KIND_RANK = { narrative: 0, thread: 1, entity: 2, signal: 3 };
    function armSort(list) {
        const dk = domainKeys();
        const domRank = (d) => { const i = dk.indexOf(domKey(d)); return i < 0 ? 99 : i; };
        return list.sort((p, q) => band(q) - band(p) || KIND_RANK[p.kind] - KIND_RANK[q.kind] || domRank(p) - domRank(q)
            || ((q.signals || q.threads || 0) - (p.signals || p.threads || 0)) || ((S.adj[S.index.get(q.id)] || []).length - (S.adj[S.index.get(p.id)] || []).length));
    }
    // Predictions orbit their parent instead of lengthening the arm; the parent
    // reserves room for its orbit so satellites don't land on the neighbours.
    function planSatellites() {
        S.nodes.forEach((d) => { d.foot = d.r; d.sat = null; d.gap = (d.kind === 'narrative' || (d.kind === 'thread' && d.tier >= 2)) ? 9 : 0; });
        const byParent = new Map();
        S.nodes.forEach((d, i) => {
            if (d.kind !== 'prediction' || !d.vis) return;
            const pi = S.index.get(d.parent);
            if (!byParent.has(pi)) byParent.set(pi, []);
            byParent.get(pi).push(i);
        });
        byParent.forEach((kids, pi) => {
            const p = S.nodes[pi];
            kids.sort((a, b) => (S.nodes[a].status === 'open' ? 0 : 1) - (S.nodes[b].status === 'open' ? 0 : 1));
            let ring = 0, slot = 0, start = 0, dist = p.r + 6, cap = Math.max(6, Math.floor((2 * Math.PI * dist) / 6.5));
            kids.forEach((ci, k) => {
                if (slot >= cap) { ring++; slot = 0; start = k; dist = p.r + 6 + ring * 6; cap = Math.max(6, Math.floor((2 * Math.PI * dist) / 6.5)); }
                const inRing = Math.min(cap, kids.length - start);
                S.nodes[ci].sat = { p: pi, ang: (slot / inRing) * Math.PI * 2 + ring * 0.37, dist };
                slot++;
            });
            p.foot = dist + 3;
        });
    }
    function spiralPlace(list, cx, cy, marks) {
        const b = SP.coil / (2 * Math.PI);
        let th = 0.35, prev = null;
        list.forEach((d, k) => {
            // Inner bands get air: their labels are always on, so they need room
            let ds = prev ? (prev.foot + d.foot) * 0.62 + 2.5 + (band(d) >= 2 ? 16 : 0) : 0;
            if (prev && band(prev) !== band(d)) ds += 34;
            for (let rem = ds; rem > 0; rem -= 4) { const r = SP.a + b * th; th += Math.min(rem, 4) / Math.sqrt(r * r + b * b); }
            if (marks && (!prev || band(prev) !== band(d))) marks.push({ band: band(d), th });
            const j = ((k * 0.6180339887) % 1) * 2 - 1;
            const rr = SP.a + b * th + j * Math.max(0, SP.coil * 0.34 - d.foot);
            d.bx = cx + Math.cos(th) * rr; d.by = cy + Math.sin(th) * rr; d.ord = k;
            prev = d;
        });
        return th;
    }
    function relax(list, iters) {
        const tx = list.map((d) => d.bx), ty = list.map((d) => d.by), n = list.length;
        for (let it = 0; it < iters; it++) {
            for (let i = 0; i < n; i++) {
                const a = list[i];
                for (let j = i + 1; j < n; j++) {
                    const c = list[j], dx = c.bx - a.bx, dy = c.by - a.by, min = a.foot + c.foot + (a.gap || 2.5) + (c.gap || 0);
                    if (Math.abs(dx) > min || Math.abs(dy) > min) continue;
                    const dd = Math.sqrt(dx * dx + dy * dy) || 0.01;
                    if (dd < min) { const p = ((min - dd) / dd) * 0.5; a.bx -= dx * p; a.by -= dy * p; c.bx += dx * p; c.by += dy * p; }
                }
            }
            for (let i = 0; i < n; i++) { list[i].bx += (tx[i] - list[i].bx) * 0.08; list[i].by += (ty[i] - list[i].by) * 0.08; }
        }
    }
    let CX = 0, CY = 0, RO = 300; // curve centre + outer radius (edge bundling)
    function layout() {
        S.nodes.forEach((d) => { d.vis = shown(d); });
        planSatellites();
        const arm = S.nodes.filter((d) => d.vis && d.kind !== 'prediction');
        SP.marks = [];
        if (S.arrange === 'spiral') {
            armSort(arm);
            SP.end = spiralPlace(arm, 0, 0, SP.marks);
            relax(arm, 60);
            CX = 0; CY = 0; RO = SP.a + (SP.coil / (2 * Math.PI)) * SP.end;
        } else {
            manualLayout(arm);
        }
        homes();
    }
    function manualLayout(arm) {
        const placed = arm.filter((d) => (d.kind === 'thread' || d.kind === 'narrative') && d.pos);
        // Saved coordinates come from the old force layout, which spread nodes
        // ~190 units apart against radii of 4-20: fitted to screen they became
        // specks. Compress uniformly (shape unchanged) so neighbours sit ~48
        // apart; MS converts at the boundary — saves divide it back out.
        if (placed.length > 2) {
            const nn = placed.map((a) => { let m = Infinity; for (const b of placed) if (b !== a) m = Math.min(m, Math.hypot(a.pos.x - b.pos.x, a.pos.y - b.pos.y)); return m; }).sort((p, q) => p - q);
            const med = nn[nn.length >> 1] || 48;
            MS = Math.round(Math.min(1, Math.max(0.1, 48 / med)) * 20) / 20;
        } else MS = 1;
        placed.forEach((d) => { d.bx = d.pos.x * MS; d.by = d.pos.y * MS; });
        let x0 = 0, x1 = 0, y0 = 0, y1 = 0;
        if (placed.length) {
            x0 = Math.min(...placed.map((d) => d.bx)); x1 = Math.max(...placed.map((d) => d.bx));
            y0 = Math.min(...placed.map((d) => d.by)); y1 = Math.max(...placed.map((d) => d.by));
        }
        // Not yet placed: park them on a small spiral to the right, in tier order
        const parked = armSort(arm.filter((d) => d.kind !== 'entity' && !placed.includes(d)));
        if (parked.length) {
            const end = spiralPlace(parked, 0, 0, null);
            const R = SP.a + (SP.coil / (2 * Math.PI)) * end;
            const ox = placed.length ? x1 + R + 160 : 0, oy = placed.length ? (y0 + y1) / 2 : 0;
            parked.forEach((d) => { d.bx += ox; d.by += oy; });
            relax(parked, 30);
            SP.parked = { x: ox, y: oy - R - 26, n: parked.length };
        } else SP.parked = null;
        // Entities sit at the centroid of the threads they mention
        arm.filter((d) => d.kind === 'entity').forEach((d, k) => {
            const i = S.index.get(d.id);
            const ts = S.adj[i].map(([j]) => S.nodes[j]).filter((t) => t.vis && t.bx != null && t.kind !== 'entity');
            const a = k * 2.399, off = 16 + (k % 5) * 4;
            if (ts.length) {
                d.bx = ts.reduce((s, t) => s + t.bx, 0) / ts.length + Math.cos(a) * off;
                d.by = ts.reduce((s, t) => s + t.by, 0) / ts.length + Math.sin(a) * off;
            } else { d.bx = Math.cos(a) * off; d.by = Math.sin(a) * off; }
        });
        const xs = arm.map((d) => d.bx), ys = arm.map((d) => d.by);
        if (xs.length) {
            const mx0 = Math.min(...xs), mx1 = Math.max(...xs), my0 = Math.min(...ys), my1 = Math.max(...ys);
            CX = (mx0 + mx1) / 2; CY = (my0 + my1) / 2; RO = Math.max(200, Math.hypot(mx1 - mx0, my1 - my0) / 2);
        }
    }
    // The spiral turns slowly; satellites follow their parent
    function homes() {
        const spin = S.arrange === 'spiral', c = Math.cos(SP.phi), s = Math.sin(SP.phi);
        for (const d of S.nodes) {
            if (d.kind === 'prediction') continue;
            if (d.bx == null) { d.hx = d.hy = 0; continue; }
            if (spin) { d.hx = d.bx * c - d.by * s; d.hy = d.bx * s + d.by * c; } else { d.hx = d.bx; d.hy = d.by; }
        }
        for (const d of S.nodes) {
            if (d.kind !== 'prediction') continue;
            if (!d.sat) { d.hx = d.hy = 0; continue; }
            const p = S.nodes[d.sat.p], a = d.sat.ang + (spin ? SP.phi : 0);
            d.hx = p.hx + Math.cos(a) * d.sat.dist; d.hy = p.hy + Math.sin(a) * d.sat.dist;
        }
    }
    const spiralPt = (th, off) => { const r = SP.a + (SP.coil / (2 * Math.PI)) * th + (off || 0), a = th + SP.phi; return [Math.cos(a) * r, Math.sin(a) * r]; };

    // ---------- view ----------
    let W = 0, H = 0, dpr = 1, VT = null, MS = 1;
    const view = { k: 1, x: 0, y: 0 };
    function resize() {
        const r = stage.getBoundingClientRect();
        W = r.width; H = r.height; dpr = window.devicePixelRatio || 1;
        cv.width = Math.max(1, Math.round(W * dpr)); cv.height = Math.max(1, Math.round(H * dpr));
        cv.style.width = W + 'px'; cv.style.height = H + 'px';
        wake();
    }
    function viewTo(k, x, y, now) {
        if (now || REDUCED) { view.k = k; view.x = x; view.y = y; VT = null; } else VT = { k, x, y };
        renderNotes(); wake();
    }
    function fit(now) {
        if (!W) return;
        const vis = S.nodes.filter((d) => d.vis);
        if (!vis.length) return;
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        vis.forEach((d) => { x0 = Math.min(x0, d.hx - d.r); x1 = Math.max(x1, d.hx + d.r); y0 = Math.min(y0, d.hy - d.r); y1 = Math.max(y1, d.hy + d.r); });
        const pad = 30, k = Math.min((W - pad * 2) / Math.max(1, x1 - x0), (H - pad * 2) / Math.max(1, y1 - y0), 2.5);
        viewTo(k, W / 2 - ((x0 + x1) / 2) * k, H / 2 - ((y0 + y1) / 2) * k, now === true);
    }
    const sx = (d) => d.x * view.k + view.x, sy = (d) => d.y * view.k + view.y;
    const rad = (d) => d.r * Math.max(0.6, Math.min(1.8, Math.sqrt(view.k)));
    function zoomAt(px, py, f, now) {
        userView = true;
        const from = VT || view, k = Math.min(8, Math.max(0.15, from.k * f));
        viewTo(k, px - ((px - from.x) / from.k) * k, py - ((py - from.y) / from.k) * k, now);
    }
    function centerOn(i) {
        userView = true;
        const d = S.nodes[i], k = Math.max((VT || view).k, 1.4);
        viewTo(k, W / 2 - d.hx * k, H / 2 - d.hy * k);
    }

    // ---------- what is lit ----------
    let lit = null, litHover = null;
    function computeLit() {
        lit = null; litHover = null;
        if (S.hover >= 0) { litHover = new Set([S.hover]); S.adj[S.hover].forEach(([j]) => litHover.add(j)); }
        const c = S.sel >= 0 ? S.sel : S.hover;
        if (c < 0) return;
        lit = new Set([c]);
        S.adj[c].forEach(([j]) => lit.add(j));
        if (S.sel >= 0 && S.nodes[c].kind === 'entity') (S.nodes[c].reach || []).forEach((j) => lit.add(j));
        if (S.sel >= 0 && S.trace) [...lit].forEach((i) => S.adj[i].forEach(([j]) => lit.add(j)));
    }
    function targetAlpha(i, now) {
        const d = S.nodes[i];
        if (!d.vis || now < d.appear) return 0;
        let a = 1;
        if (lit) a = lit.has(i) ? 1 : 0.1;
        if (S.hl) a = Math.min(a, S.hl.has(i) ? 1 : 0.12);
        if (!passes(d)) a = Math.min(a, 0.07);
        if (S.q && !matchesQ(d)) a = Math.min(a, 0.1);
        return a;
    }
    let easing = false;
    function ease(now) {
        const fa = REDUCED ? 1 : 0.14, fr = REDUCED ? 1 : 0.2, focus = S.sel >= 0 ? S.sel : S.hover;
        const lens = S.motion && S.mouseIn && !drag;
        easing = false;
        S.nodes.forEach((d, i) => {
            let tr = 1;
            if (i === focus) tr = 1.4;
            else if (lens) { const p = Math.max(0, 1 - Math.hypot(sx(d) - S.px, sy(d) - S.py) / 70); tr = 1 + 0.45 * p * p; }
            const ta = targetAlpha(i, now);
            d.ca += (ta - d.ca) * fa; d.cr += (tr - d.cr) * fr;
            if (Math.abs(ta - d.ca) > 0.004 || Math.abs(tr - d.cr) > 0.004 || now < d.appear) easing = true;
        });
        if (VT) {
            view.k += (VT.k - view.k) * 0.16; view.x += (VT.x - view.x) * 0.16; view.y += (VT.y - view.y) * 0.16;
            if (Math.abs(VT.k - view.k) < 0.0005 && Math.abs(VT.x - view.x) < 0.3 && Math.abs(VT.y - view.y) < 0.3) { view.k = VT.k; view.x = VT.x; view.y = VT.y; VT = null; }
            renderNotes();
        }
    }

    // ---------- motion: points sit on a soft tether to their home ----------
    let moving = 0, last = 0;
    function step(now) {
        const dt = last ? Math.min(50, now - last) : 16; last = now;
        const spiral = S.arrange === 'spiral';
        const free = S.motion && spiral && S.hover < 0 && S.sel < 0 && !drag;
        SP.spin += ((free ? (2 * Math.PI) / 600000 : 0) - SP.spin) * 0.04;
        if (S.motion && spiral) SP.phi += SP.spin * dt;
        homes();
        const hv = S.hover >= 0 && !drag ? S.nodes[S.hover] : null, live = S.motion;
        const R = 110 / view.k;
        let wx = S.wx, wy = S.wy;
        const wm = Math.hypot(wx, wy), cap = 30 / view.k;
        if (wm > cap) { wx *= cap / wm; wy *= cap / wm; }
        S.wx = S.wy = 0;
        moving = 0;
        for (let i = 0; i < S.nodes.length; i++) {
            const d = S.nodes[i];
            if (!d.vis) { d.x = d.hx; d.y = d.hy; continue; }
            if (d.fx !== null) { d.x = d.fx; d.y = d.fy; d.vx = d.vy = 0; continue; }
            d.vx += (d.hx - d.x) * 0.02; d.vy += (d.hy - d.y) * 0.02;
            if (live) {
                const amp = 0.08 * (1.2 - Math.min(1, d.r / 10));
                d.vx += Math.sin(now * d.w + d.ph) * amp; d.vy += Math.cos(now * d.w * 0.83 + d.ph2) * amp;
                if (S.mouseIn && d !== hv) {
                    if (wx || wy) {
                        const dx = d.x - S.mx, dy = d.y - S.my, dist = Math.sqrt(dx * dx + dy * dy);
                        if (dist < R) { const f = (1 - dist / R) ** 2 * 0.09; d.vx += wx * f; d.vy += wy * f; }
                    }
                    if (hv && litHover && litHover.has(i)) {
                        const dx = hv.x - d.x, dy = hv.y - d.y, dist = Math.sqrt(dx * dx + dy * dy) || 1, f = Math.min(dist * 0.0015, 0.16) / dist;
                        d.vx += dx * f; d.vy += dy * f;
                    }
                }
            }
            if (d === hv) { d.vx *= 0.4; d.vy *= 0.4; }
            d.vx *= 0.82; d.vy *= 0.82; d.x += d.vx; d.y += d.vy;
            moving = Math.max(moving, Math.abs(d.vx) + Math.abs(d.vy));
        }
    }
    // Entrance: the arm unrolls from the core outward
    function bloom() {
        const t0 = performance.now();
        S.nodes.forEach((d) => {
            d.ca = 0;
            if (REDUCED) { d.appear = 0; d.x = d.hx; d.y = d.hy; return; }
            d.x = d.hx * 0.6; d.y = d.hy * 0.6; d.vx = d.vy = 0;
            const ord = d.kind === 'prediction' && d.sat ? (S.nodes[d.sat.p].ord || 0) : (d.ord || 0);
            d.appear = t0 + 120 + ord * 3;
        });
    }

    // ---------- drawing ----------
    const q20 = (v) => Math.round(v * 20) / 20;
    function drawGuide(now) {
        if (S.arrange !== 'spiral' || !SP.end) return;
        ctx.beginPath();
        for (let th = 0.2, f = true; th <= SP.end + 0.25; th += 0.04, f = false) {
            const [x, y] = spiralPt(th);
            if (f) ctx.moveTo(x * view.k + view.x, y * view.k + view.y); else ctx.lineTo(x * view.k + view.x, y * view.k + view.y);
        }
        ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        ctx.globalAlpha = 1; ctx.strokeStyle = C.guide; ctx.lineWidth = SP.coil * 0.72 * view.k; ctx.stroke();
        ctx.globalAlpha = 0.3; ctx.strokeStyle = C.edge; ctx.lineWidth = 1; ctx.setLineDash([1, 7]);
        ctx.lineDashOffset = S.motion ? -now * 0.01 : 0; ctx.stroke(); ctx.setLineDash([]);
        ctx.font = `700 10px ${C.font}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        SP.marks.forEach((m) => {
            if (m.band !== 3 && view.k < 0.45) return;
            const [x, y] = m.band === 3 ? [0, 0] : spiralPt(m.th, -SP.coil * 0.5);
            const t = BAND_LABEL[m.band], X = x * view.k + view.x, Y = y * view.k + view.y;
            ctx.globalAlpha = 0.9; ctx.lineWidth = 3; ctx.strokeStyle = C.bg; ctx.strokeText(t, X, Y); ctx.fillStyle = C.muted; ctx.fillText(t, X, Y);
        });
        ctx.globalAlpha = 1;
    }
    function drawParkedLabel() {
        if (S.arrange !== 'manual' || !SP.parked) return;
        const X = SP.parked.x * view.k + view.x, Y = SP.parked.y * view.k + view.y;
        ctx.font = `700 10px ${C.font}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.globalAlpha = 0.9; ctx.fillStyle = C.muted;
        const t = `NOT YET PLACED (${SP.parked.n}) · DRAG ONTO YOUR BOARD`, w = ctx.measureText(t).width;
        ctx.fillText(t, Math.max(w / 2 + 6, Math.min(W - w / 2 - 6, X)), Y);
        ctx.globalAlpha = 1;
    }
    function edgeColor(rel, ex, hot) {
        if (rel === 'evidence' && ex) return ex.refutes > ex.supports ? STANCE.refutes : ex.supports > 0 ? STANCE.supports : STANCE.partial;
        if (rel === 'linked') return C.accent;
        if (rel === 'part of') return NARR_COLOR;
        return hot ? C.ink : C.edge;
    }
    const REST_ALPHA = { linked: 0.5, 'part of': 0.28, evidence: 0.1, spawned: 0.16, 'mentioned in': 0.13 };
    function draw(now) {
        if (!W) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, W, H);
        drawGuide(now);
        drawParkedLabel();
        const focus = S.sel >= 0 ? S.sel : S.hover;
        const hub = S.sel >= 0 && S.nodes[S.sel].kind === 'entity';
        const B = new Map();
        const put = (key, style, seg) => { let b = B.get(key); if (!b) B.set(key, (b = Object.assign({ segs: [] }, style))); b.segs.push(seg); };
        const curve = (da, db) => {
            const dist = Math.hypot(db.x - da.x, db.y - da.y), pull = 1 - 0.7 * Math.min(1, dist / (1.3 * RO));
            const mx = CX + (((da.x + db.x) / 2) - CX) * pull, my = CY + (((da.y + db.y) / 2) - CY) * pull;
            return [sx(da), sy(da), mx * view.k + view.x, my * view.k + view.y, sx(db), sy(db)];
        };
        const linkLabels = [];
        for (let li = 0; li < S.links.length; li++) {
            const [a, b, rel, ex] = S.links[li];
            const da = S.nodes[a], db = S.nodes[b];
            if (!da.vis || !db.vis) continue;
            const base = Math.min(da.ca, db.ca);
            if (base < 0.02) continue;
            const seg = curve(da, db);
            const hot = focus >= 0 && (a === focus || b === focus
                || (S.sel >= 0 && lit && lit.has(a) && lit.has(b) && (S.trace || hub)));
            const col = edgeColor(rel, ex, hot);
            if (hot) {
                if (DIRECTED[rel]) {
                    put('hb' + col + q20(base * 0.35), { rank: 1, color: col, al: q20(base * 0.35), w: 0.9 }, seg);
                    put('hd' + col + q20(base * 0.9), { rank: 3, color: col, al: q20(base * 0.9), w: rel === 'evidence' ? 2.8 : 2.4, dash: 'hot' }, seg);
                } else put('hl' + col + q20(base * 0.9), { rank: 2, color: col, al: q20(base * 0.9), w: 2 }, seg);
                if (rel === 'linked' && ex && ex.label) linkLabels.push([seg, ex.label, true]);
            } else {
                const al = q20(base * (REST_ALPHA[rel] || 0.12) * (lit ? 0.5 : 1));
                put('r' + rel + col + al, { rank: 0, color: col, al, w: rel === 'linked' ? 1.3 : 0.7, dash: rel === 'linked' ? 'static' : null }, seg);
                if (rel === 'linked' && ex && ex.label && view.k > 1.3 && !lit) linkLabels.push([seg, ex.label]);
            }
        }
        [...B.values()].sort((p, q) => p.rank - q.rank).forEach((b) => {
            if (b.al <= 0) return;
            ctx.globalAlpha = b.al; ctx.strokeStyle = b.color; ctx.lineWidth = b.w; ctx.lineCap = 'round';
            if (b.dash === 'hot') { ctx.setLineDash([0.1, 6]); ctx.lineDashOffset = S.motion ? -now * 0.03 : 0; }
            else if (b.dash === 'static') { ctx.setLineDash([4, 4]); ctx.lineDashOffset = 0; }
            else ctx.setLineDash([]);
            ctx.beginPath();
            b.segs.forEach((s) => { ctx.moveTo(s[0], s[1]); ctx.quadraticCurveTo(s[2], s[3], s[4], s[5]); });
            ctx.stroke();
        });
        ctx.setLineDash([]);
        // In-progress connection (middle-click)
        if (S.connectFrom >= 0) {
            const d = S.nodes[S.connectFrom];
            ctx.globalAlpha = 0.9; ctx.strokeStyle = C.accent; ctx.lineWidth = 1.5; ctx.setLineDash([5, 4]);
            ctx.beginPath(); ctx.moveTo(sx(d), sy(d)); ctx.lineTo(S.px, S.py); ctx.stroke(); ctx.setLineDash([]);
        }

        // Points
        const idx = [];
        for (let i = 0; i < S.nodes.length; i++) if (S.nodes[i].ca > 0.01) idx.push(i);
        idx.sort((p, q) => S.nodes[p].ca - S.nodes[q].ca || S.nodes[p].r - S.nodes[q].r);
        const multi = (typeof _boardSelectedIds !== 'undefined') ? _boardSelectedIds : new Set();
        idx.forEach((i) => {
            const d = S.nodes[i], x = sx(d), y = sy(d);
            if (x < -40 || y < -40 || x > W + 40 || y > H + 40) return;
            const r = rad(d) * d.cr, col = colorOf(d), a = d.ca;
            if (i === focus) {
                const gr = r * 2.4, g = ctx.createRadialGradient(x, y, r * 0.5, x, y, gr);
                g.addColorStop(0, rgba(col, 0.32 * a)); g.addColorStop(1, rgba(col, 0));
                ctx.globalAlpha = 1; ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, gr, 0, Math.PI * 2); ctx.fill();
            }
            ctx.beginPath();
            if (d.kind === 'narrative') {
                const s = r * 1.05, rr = 3;
                ctx.moveTo(x - s + rr, y - s); ctx.arcTo(x + s, y - s, x + s, y + s, rr); ctx.arcTo(x + s, y + s, x - s, y + s, rr);
                ctx.arcTo(x - s, y + s, x - s, y - s, rr); ctx.arcTo(x - s, y - s, x + s, y - s, rr); ctx.closePath();
            } else if (d.kind === 'entity') {
                const s = r * 1.25;
                ctx.moveTo(x, y - s); ctx.lineTo(x + s, y); ctx.lineTo(x, y + s); ctx.lineTo(x - s, y); ctx.closePath();
            } else ctx.arc(x, y, r, 0, Math.PI * 2);
            if (d.kind === 'prediction' || (d.kind === 'entity' && d.weak)) {
                // See-through: a claim, not evidence
                ctx.globalAlpha = a * 0.18; ctx.fillStyle = col; ctx.fill();
                ctx.globalAlpha = a * 0.95; ctx.lineWidth = 1.1; ctx.strokeStyle = col; ctx.stroke();
            } else {
                ctx.globalAlpha = a; ctx.lineWidth = 1.5; ctx.strokeStyle = C.bg; ctx.stroke();
                ctx.globalAlpha = a * (d.kind === 'signal' ? 0.6 : 0.95); ctx.fillStyle = col; ctx.fill();
            }
            const ring = (rr, color, w, dash, alpha) => {
                ctx.globalAlpha = alpha; ctx.lineWidth = w; ctx.strokeStyle = color;
                if (dash) { ctx.setLineDash(dash); ctx.lineDashOffset = S.motion ? -now / 55 : 0; }
                ctx.beginPath(); ctx.arc(x, y, rr, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
            };
            if (d.mine && d.kind !== 'narrative') ring(r + 2.6, C.ink, 1.1, null, a * 0.8);
            if (S.hl && S.hl.has(i)) {
                const m = S.hlMatch ? S.hlMatch.get(i) || 1 : 1, total = S.hlTotal || 1;
                ring(r + 4, m >= 2 || total === 1 ? '#06b6d4' : '#a855f7', 2, null, a);
            }
            if (d.kind === 'thread' && multi.has(d.ref)) ring(r + 5.5, C.accent, 2.2, null, 1);
            if (i === S.connectFrom) ring(r + 5.5, C.accent, 2, [3, 3], 1);
            if (i === S.sel) ring(r + 5, C.ink, 1.6, [2, 3.5], 1);
            if (i === S.dropTarget) { ring(r + 6, C.accent, 2.6, null, 1); ring(r + 11, C.accent, 1, [3, 3], 0.6); }
        });

        // Labels: most important first, skipping any that would overlap
        ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.lineJoin = 'round';
        const k = view.k;
        const rankOf = (i) => {
            const d = S.nodes[i];
            if (i === S.sel || i === S.hover || i === S.dropTarget) return 0;
            if (lit && lit.has(i)) return 1;
            if (d.kind === 'narrative') return 2;
            if (d.kind === 'thread') return 6 - d.tier;
            if (d.kind === 'entity') return d.weak ? 9 : 4.5;
            return d.kind === 'prediction' ? 8 : 10;
        };
        // Big nodes are obstacles: a neighbour's label must not cover them.
        // Each entry is [x0, y0, x1, y1, owner] — a label may sit on its own node.
        const placed = [];
        idx.forEach((i) => {
            const d = S.nodes[i];
            if (d.ca < 0.5 || !(d.kind === 'narrative' || (d.kind === 'thread' && d.r >= 7))) return;
            const x = sx(d), y = sy(d), r = rad(d) * d.cr * (d.kind === 'narrative' ? 1.05 : 0.85);
            placed.push([x - r, y - r, x + r, y + r, i]);
        });
        const clash = (box, own) => placed.some((b) => b[4] !== own && box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]);
        idx.sort((p, q) => rankOf(p) - rankOf(q) || (S.nodes[q].signals || 0) - (S.nodes[p].signals || 0)).forEach((i) => {
            const d = S.nodes[i];
            if (d.ca < 0.5) return;
            const t3 = d.kind === 'thread' ? d.tier : -1;
            const show = i === S.hover || i === S.sel || i === S.dropTarget
                || (lit && lit.has(i) && (d.kind !== 'prediction' || S.nodes[S.sel >= 0 ? S.sel : S.hover].kind !== 'thread' || k > 1.6))
                || (S.hl && S.hl.has(i))
                || (d.kind === 'narrative' && k > 0.35) || (t3 === 3 && k > 0.5) || (t3 === 2 && k > 0.9)
                || (d.kind === 'entity' && !d.weak && k > 1.1) || (t3 === 1 && k > 1.5)
                || (t3 === 0 && k > 2.4) || (d.kind === 'entity' && k > 2.4) || (d.kind === 'prediction' && k > 3.2) || k > 3.6
                || (S.q && matchesQ(d) && k > 0.4);
            if (!show) return;
            const y = sy(d) + rad(d) * d.cr + 3;
            let t = d.label || '';
            const max = d.kind === 'prediction' ? 48 : 40;
            if (t.length > max) t = t.slice(0, max - 2) + '…';
            const strong = i === S.sel || d.kind === 'narrative' || t3 === 3;
            ctx.font = `${strong ? 600 : 400} ${d.kind === 'entity' ? 10 : 11}px ${C.font}`;
            const w = ctx.measureText(t).width;
            const x = Math.max(w / 2 + 4, Math.min(W - w / 2 - 4, sx(d)));   // never clipped by the canvas edge
            const box = [x - w / 2 - 2, y - 1, x + w / 2 + 2, y + 13];
            if (rankOf(i) > 0 && clash(box, i)) return;
            box.push(-1); placed.push(box);
            ctx.globalAlpha = Math.min(1, (d.ca - 0.5) * 2.5);
            ctx.lineWidth = 3; ctx.strokeStyle = C.bg; ctx.strokeText(t, x, y);
            ctx.fillStyle = d.kind === 'thread' || d.kind === 'narrative' ? C.ink : d.kind === 'entity' ? C.ink2 : C.muted;
            ctx.fillText(t, x, y);
        });
        // User labels on manual links
        ctx.font = `500 10px ${C.font}`; ctx.textBaseline = 'middle';
        linkLabels.forEach(([s, label, hot]) => {
            const t = label.length > 34 ? label.slice(0, 32) + '…' : label;
            const x = 0.25 * s[0] + 0.5 * s[2] + 0.25 * s[4], y = 0.25 * s[1] + 0.5 * s[3] + 0.25 * s[5];
            const w = ctx.measureText(t).width, box = [x - w / 2 - 2, y - 7, x + w / 2 + 2, y + 7, -1];
            if (!hot && clash(box, -2)) return;
            placed.push(box);
            ctx.globalAlpha = 0.95; ctx.lineWidth = 3; ctx.strokeStyle = C.bg; ctx.strokeText(t, x, y);
            ctx.fillStyle = C.accent; ctx.fillText(t, x, y);
        });
        ctx.globalAlpha = 1;
    }

    // ---------- loop ----------
    let raf = 0, onScreen = true;
    function frame(now) { computeLit(); step(now); ease(now); draw(now); }
    function loop(now) {
        raf = 0;
        if (!_bv2Active) return;
        frame(now);
        const spinning = S.motion && S.arrange === 'spiral';
        if (onScreen && (spinning || S.motion || easing || VT || drag || moving > 0.02 || S.connectFrom >= 0)) raf = requestAnimationFrame(loop);
        else last = 0;
    }
    function wake() { if (!raf && _bv2Active) raf = requestAnimationFrame(loop); }

    // ---------- pointer ----------
    function hit(px, py) {
        let best = -1, bd = Infinity;
        S.nodes.forEach((d, i) => {
            if (!d.vis || d.ca < 0.05) return;
            const dx = sx(d) - px, dy = sy(d) - py, dist = Math.sqrt(dx * dx + dy * dy), r = Math.max(rad(d) * d.cr + 3, 7);
            if (dist < r && dist < bd) { bd = dist; best = i; }
        });
        return best;
    }
    let drag = null;
    const pos = (e) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };

    function onPointerDown(e) {
        const [px, py] = pos(e), i = hit(px, py);
        if (e.button === 1) { // middle-click: start a connection from a thread
            e.preventDefault();
            if (i >= 0 && S.nodes[i].kind === 'thread') { S.connectFrom = i; setHelp('Click the thread to connect to · Esc cancels'); wake(); }
            return;
        }
        if (e.button !== 0) return;
        cv.setPointerCapture(e.pointerId);
        drag = { i, px, py, vx: view.x, vy: view.y, moved: false, shift: e.shiftKey };
        VT = null;
        cv.classList.add('dragging');
        wake();
    }
    function onPointerMove(e) {
        const [px, py] = pos(e);
        S.px = px; S.py = py;
        if (drag) {
            const dx = px - drag.px, dy = py - drag.py;
            if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
            if (!drag.moved) return;
            tip.hidden = true;
            if (drag.i >= 0) { const d = S.nodes[drag.i]; d.fx = (px - view.x) / view.k; d.fy = (py - view.y) / view.k; }
            else { view.x = drag.vx + dx; view.y = drag.vy + dy; userView = true; renderNotes(); }
            S.mx = (px - view.x) / view.k; S.my = (py - view.y) / view.k;
            wake();
            return;
        }
        const mx = (px - view.x) / view.k, my = (py - view.y) / view.k;
        if (S.mouseIn) { S.wx += mx - S.mx; S.wy += my - S.my; }
        S.mx = mx; S.my = my; S.mouseIn = true;
        const i = hit(px, py);
        cv.classList.toggle('on-node', i >= 0);
        S.hover = i;
        showTip(i, px, py);
        wake();
    }
    function onPointerUp(e) {
        if (!drag) return;
        cv.classList.remove('dragging');
        const d = drag.i >= 0 ? S.nodes[drag.i] : null;
        if (d && drag.moved) {
            // Manual: a dragged thread or narrative stays where you put it. Spiral:
            // it springs back — position there is computed, not chosen.
            if (S.arrange === 'manual' && (d.kind === 'thread' || d.kind === 'narrative')) {
                d.bx = d.fx; d.by = d.fy; d.pos = { x: d.fx / MS, y: d.fy / MS, pinned: true };
                savePosition(d);
                homes();
            }
            d.fx = null;
        }
        if (!drag.moved) click(drag.i, e, drag.shift);
        drag = null;
        wake();
    }
    function click(i, e, shift) {
        if (S.connectFrom >= 0) { finishConnect(i, e); return; }
        if (i < 0) {
            if (S.sel >= 0) select(-1);
            if (!shift && typeof _boardSelectedIds !== 'undefined' && _boardSelectedIds.size) { _boardSelectedIds.clear(); renderMulti(); }
            const hasDetail = (typeof _activeThreadId !== 'undefined' && _activeThreadId) || (typeof _activeSignalId !== 'undefined' && _activeSignalId)
                || (typeof _activeNarrativeId !== 'undefined' && _activeNarrativeId);
            if (hasDetail && typeof closeSignalDetail === 'function') closeSignalDetail();
            return;
        }
        const d = S.nodes[i];
        if (shift && d.kind === 'thread' && typeof _boardSelectedIds !== 'undefined') {
            _boardSelectedIds.has(d.ref) ? _boardSelectedIds.delete(d.ref) : _boardSelectedIds.add(d.ref);
            renderMulti(); wake();
            return;
        }
        select(i);
        openDetail(d);
    }
    function openDetail(d) {
        if (d.kind === 'thread' && typeof openThreadDetail === 'function') openThreadDetail(d.ref);
        else if (d.kind === 'narrative' && typeof _showNarrativeInBoardPane === 'function') _showNarrativeInBoardPane(d.ref);
        else if (d.kind === 'prediction' && typeof openPredictionDetail === 'function') openPredictionDetail(d.ref);
        else if (d.kind === 'signal' && typeof _showSignalNodeDetail === 'function') {
            fetch('/api/signals/' + d.ref).then((r) => r.json()).then((j) => { if (j.signal) _showSignalNodeDetail(j.signal); }).catch(() => {});
        }
        // Entities have no pane of their own: their reach lights up and the
        // Connections card lists what they touch.
    }
    function onDblClick(e) {
        const [px, py] = pos(e), i = hit(px, py);
        if (i >= 0) { centerOn(i); return; }
        if (S.arrange === 'manual') {
            const x = (px - view.x) / view.k / MS, y = (py - view.y) / view.k / MS;
            if (typeof _showInlineInput !== 'function') return;
            _showInlineInput(e.clientX, e.clientY, 'Add a note...', '', (text) => {
                if (!text) return;
                fetch('/api/board/notes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, x, y }) })
                    .then(() => loadBoard());
            });
        } else { userView = false; fit(); }
    }
    function onContextMenu(e) {
        e.preventDefault();
        if (S.connectFrom >= 0) { cancelConnect(); return; }
        const [px, py] = pos(e), i = hit(px, py);
        if (i < 0 || typeof _showContextMenu !== 'function') return;
        const d = S.nodes[i];
        if (d.kind !== 'thread') return;
        const sel = typeof _boardSelectedIds !== 'undefined' ? _boardSelectedIds : new Set();
        if (sel.size > 1 && sel.has(d.ref)) {
            const ids = [...sel], n = ids.length;
            _showContextMenu([
                { label: `Link ${n} threads`, icon: '🔗', action: `_boardLinkSelected([${ids}])` },
                { label: `Merge ${n} threads`, icon: '🔀', action: `_boardMergeSelected([${ids}])` },
                { label: `Create chain from ${n}`, icon: '⛓️', action: `_createChainFromThreads([${ids}])` },
                { label: 'Brainstorm connections', icon: '🧠', action: '_boardBrainstorm()' },
                'separator',
                { label: `Delete ${n} threads`, icon: '🗑️', action: `_boardBulkDelete([${ids}])`, color: '#ef4444' },
            ], e.clientX, e.clientY, `${n} threads selected`);
            return;
        }
        const items = [{ label: 'Rename', icon: '✏️', action: `_renameThread(${d.ref})` }];
        if ((d.signals || 0) >= 6) items.push({ label: 'Split thread', icon: '✂️', action: `_splitThreadFromMenu(${d.ref})` });
        items.push(
            { label: 'Add to chain', icon: '⛓️', action: `_addThreadToChainFromMenu(${d.ref})` },
            { label: 'Connect to… (or middle-click)', icon: '🔗', action: `_bv2StartConnect(${d.ref})` },
            { label: 'Find similar', icon: '🔍', submenu: [
                { label: 'By shared entities', icon: '🏢', action: `_findSimilarByEntities(${d.ref})` },
                { label: 'By domain', icon: '🎯', action: `_findSimilarByDomain(${d.ref})` },
                { label: 'By signal count', icon: '📊', action: `_findSimilarBySize(${d.ref})` },
            ] },
            'separator',
            { label: 'Delete', icon: '🗑️', action: `_deleteThread(${d.ref})`, color: '#ef4444' },
        );
        _showContextMenu(items, e.clientX, e.clientY, d.label.substring(0, 40));
    }

    // ---------- connect two threads (middle-click or menu) ----------
    function cancelConnect() { S.connectFrom = -1; setHelp(); wake(); }
    function finishConnect(i, e) {
        const from = S.connectFrom;
        cancelConnect();
        if (i < 0 || i === from || S.nodes[i].kind !== 'thread') return;
        const a = S.nodes[from].ref, b = S.nodes[i].ref;
        if (typeof _showInlineInput !== 'function') return;
        _showInlineInput(e.clientX, e.clientY, 'Label (optional — AI will suggest)', '', (label) => {
            setHelp('Connecting + AI analyzing…');
            fetch('/api/board/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: a, target: b, label }) })
                .then((r) => r.json())
                .then((res) => {
                    loadBoard();
                    if (res.assessment && typeof _showToast === 'function') {
                        const ok = res.assessment.makes_sense;
                        _showToast(`${ok ? '✓' : '✗'} "${res.label}" — ${res.assessment.reasoning || ''}`, ok ? 'success' : 'warn', 8000);
                    }
                });
        });
    }
    window._bv2StartConnect = function (threadRef) {
        const i = S.index.get('t:' + threadRef);
        if (i == null) return;
        S.connectFrom = i; setHelp('Click the thread to connect to · Esc cancels'); wake();
    };

    function savePosition(d) {
        fetch('/api/board/positions', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ positions: [{ node_type: d.kind, node_id: d.ref, x: d.pos.x, y: d.pos.y, pinned: true }] }),
        }).catch(() => { if (typeof _showToast === 'function') _showToast('Could not save position', 'error'); });
    }

    // ---------- tooltip ----------
    function fmtDate(s) { return s ? String(s).slice(0, 10) : ''; }
    function metaLine(d) {
        const bits = [];
        const doms = allDoms(d).map((x) => (typeof _DOMAIN_LABELS !== 'undefined' && _DOMAIN_LABELS[x]) || x);
        if (doms.length) bits.push(doms.join(' · '));
        if (d.kind === 'thread') {
            // The detail pane counts noise too; say so, or the two numbers disagree
            bits.push(`${d.signals} signal${d.signals === 1 ? '' : 's'}${d.noise ? ` (+${d.noise} noise)` : ''}`);
            const p = d.pred || {};
            if (p.open) bits.push(`${p.open} open prediction${p.open === 1 ? '' : 's'}`);
            if (d.last_at) bits.push('last ' + fmtDate(d.last_at));
        } else if (d.kind === 'entity') {
            bits.push(`${d.etype} · in ${d.threads} thread${d.threads === 1 ? '' : 's'}`);
        } else if (d.kind === 'prediction') {
            bits.push((PRED[d.status] || ['?'])[0]);
            if (d.expected_by) bits.push('by ' + fmtDate(d.expected_by));
            const ev = d.evidence || {};
            if (ev.supports || ev.refutes || ev.partial) bits.push(`evidence +${ev.supports} ~${ev.partial} −${ev.refutes}`);
        } else if (d.kind === 'signal') {
            if (d.sub) bits.push(d.sub);
            if (d.last_at) bits.push(fmtDate(d.last_at));
        }
        return bits.join(' · ');
    }
    function showTip(i, px, py) {
        if (i < 0) { tip.hidden = true; return; }
        const d = S.nodes[i];
        const tierWord = d.kind === 'thread' ? ` · ${TIER[d.tier].word}` : '';
        const sub = d.kind === 'thread' || d.kind === 'narrative' ? d.sub : '';
        tip.innerHTML = `<div class="t">${esc(KIND_WORD[d.kind])}${esc(tierWord)}${d.mine ? ' · <span class="mine">yours</span>' : ''}</div>
            <b>${esc(d.label)}</b>${sub ? `<div>${esc(sub.length > 150 ? sub.slice(0, 148) + '…' : sub)}</div>` : ''}
            <div class="u">${esc(metaLine(d))}</div>`;
        tip.hidden = false;
        const tw = tip.offsetWidth, th = tip.offsetHeight;
        tip.style.left = Math.max(8, Math.min(W - tw - 8, px + 14)) + 'px';
        tip.style.top = (py + th + 20 > H ? py - th - 12 : py + 14) + 'px';
    }

    // ---------- selection + connections card ----------
    function select(i) {
        S.sel = i;
        if (i >= 0 && tip) tip.hidden = true;   // the pane + Connections card say it now
        renderConnections();
        wake();
    }
    function goTo(j) {
        const d = S.nodes[j];
        if (!d.vis) { S.layers[d.layer] = true; persist(); layout(); buildLayers(); }
        select(j); centerOn(j); openDetail(d);
    }
    const swatch = (d) => {
        const col = colorOf(d), see = d.kind === 'prediction' || (d.kind === 'entity' && d.weak);
        const shape = d.kind === 'narrative' ? 'sq' : d.kind === 'entity' ? 'dia' : '';
        return `<span class="bv2-sw ${shape}" style="background:${see ? rgba(col, 0.2) : col};border-color:${col}"></span>`;
    };
    function renderConnections() {
        const box = $('bv2-conn');
        if (!box) return;
        if (S.sel < 0) { box.hidden = true; box.innerHTML = ''; return; }
        const i = S.sel, d = S.nodes[i];
        const groups = {};
        S.adj[i].forEach(([j, rel, dir, li]) => {
            const key = (dir > 0 ? REL_OUT : REL_IN)[rel] || rel;
            (groups[key] = groups[key] || []).push([j, S.links[li][3]]);
        });
        let facts = '';
        if (d.kind === 'thread') {
            facts = `<div class="bv2-tier">${Object.entries(d.tier_basis || {}).map(([k, v]) => `<span class="${v ? 'on' : ''}">${v ? '✓' : '·'} ${esc(BASIS_WORD[k])}</span>`).join('')}</div>`;
        } else if (d.kind === 'entity') {
            facts = `<p class="bv2-small">Reaches ${(d.reach || []).length} points: the threads that mention it and what those feed.</p>`;
        }
        const linkBtn = ([j, ex]) => {
            const n = S.nodes[j];
            let extra = '';
            if (ex && (ex.supports || ex.refutes || ex.partial)) extra = ` <i class="st">+${ex.supports} ~${ex.partial} −${ex.refutes}</i>`;
            if (ex && ex.label) extra = ` <i class="lb">${esc(ex.label.slice(0, 30))}</i>`;
            const t = n.label.length > 44 ? n.label.slice(0, 42) + '…' : n.label;
            return `<button type="button" data-go="${j}" title="${esc(n.label)}" class="${n.vis ? '' : 'hid'}">${swatch(n)}<span>${esc(t)}</span>${extra}</button>`;
        };
        const lists = Object.entries(groups).map(([k, js]) => {
            js.sort((p, q) => (S.nodes[q[0]].tier || 0) - (S.nodes[p[0]].tier || 0) || (S.nodes[q[0]].signals || 0) - (S.nodes[p[0]].signals || 0));
            return `<h4>${esc(k)} <span>${js.length}</span></h4><div class="bv2-links">${js.slice(0, 24).map(linkBtn).join('')}${js.length > 24 ? `<span class="bv2-more">and ${js.length - 24} more</span>` : ''}</div>`;
        }).join('');
        box.innerHTML = `<div class="bv2-chip">${swatch(d)} ${esc(KIND_WORD[d.kind])}${d.kind === 'thread' ? ' · ' + esc(TIER[d.tier].word) : ''}</div>
            <div class="bv2-conn-title">${esc(d.label)}</div>
            ${facts}
            <label class="bv2-trace"><input type="checkbox" id="bv2-trace" ${S.trace ? 'checked' : ''}> Trace two steps out</label>
            ${lists || '<p class="bv2-small">No connections yet.</p>'}
            <button type="button" class="bv2-btn bv2-clearsel" data-clearsel="1">Clear selection</button>`;
        box.hidden = false;
    }

    // ---------- rail ----------
    function buildRail() {
        $('bv2-arrange').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.arrange === S.arrange)));
        $('bv2-mode').innerHTML = Object.entries(MODES).map(([k, m]) => `<button type="button" data-mode="${k}" aria-pressed="${k === S.mode}">${m.label}</button>`).join('');
        $('bv2-motion').textContent = S.motion ? 'Pause motion' : 'Resume motion';
        buildLegend(); buildTiers(); buildLayers(); buildActive(); renderMulti(); renderConnections(); updateKpis();
    }
    function countBy(fn, kinds) {
        const c = {};
        S.nodes.forEach((d) => { if (d.vis && (!kinds || kinds.includes(d.kind))) { const k = fn(d); c[k] = (c[k] || 0) + 1; } });
        return c;
    }
    function buildLegend() {
        const m = MODES[S.mode], F = S.f.cat[S.mode];
        const counts = countBy((d) => m.key(d), ['thread', 'signal', 'prediction'].filter((k) => m.applies(k)));
        $('bv2-legend').innerHTML = m.cats().filter(([k]) => counts[k]).map(([k, label, col]) =>
            `<div class="bv2-row${F.size && !F.has(k) ? ' off' : ''}"><button type="button" class="bv2-cat" data-cat="${k}" aria-pressed="${F.has(k)}"><span class="bv2-sw" style="background:${col};border-color:${col}"></span><span>${esc(label)}</span><span class="n">${counts[k]}</span></button></div>`
        ).join('') + `<p class="bv2-hint">${m.hint ? esc(m.hint) + ' ' : ''}Click rows to filter; several work together.</p>`;
    }
    function buildTiers() {
        const counts = countBy((d) => d.tier, ['thread']), F = S.f.tier;
        $('bv2-tiers').innerHTML = [3, 2, 1, 0].map((t) =>
            `<div class="bv2-row${F.size && !F.has(String(t)) ? ' off' : ''}"><button type="button" class="bv2-cat" data-tier="${t}" aria-pressed="${F.has(String(t))}" title="${esc(TIER[t].note)}"><span class="bv2-sw" style="background:${TIER_RAMP[t]};border-color:${t ? TIER_RAMP[t] : '#52525b'}"></span><span>${TIER[t].word}</span><span class="n">${counts[t] || 0}</span></button></div>`
        ).join('') + '<p class="bv2-hint">Tier = how many of: in a narrative, has predictions, linked, 3+ signals. Size = signal count.</p>';
    }
    function buildLayers() {
        const counts = {};
        S.nodes.forEach((d) => { counts[d.layer] = (counts[d.layer] || 0) + 1; });
        $('bv2-layers').innerHTML = LAYERS.map(([k, label]) =>
            `<label><input type="checkbox" data-layer="${k}" ${S.layers[k] ? 'checked' : ''}>${label}<span class="n">${counts[k] || 0}</span></label>`).join('');
    }
    function buildActive() {
        const parts = [];
        Object.entries(S.f.cat).forEach(([m, F]) => {
            if (!F.size) return;
            const names = Object.fromEntries(MODES[m].cats().map((c) => [c[0], c[1]]));
            parts.push([...F].map((k) => names[k] || k).join(' or '));
        });
        if (S.f.tier.size) parts.push([...S.f.tier].map((t) => TIER[t].word).join(' or '));
        const box = $('bv2-active');
        box.hidden = !parts.length;
        box.innerHTML = parts.length ? `<b>Filtered:</b> ${parts.map(esc).join(' · and · ')} <button type="button" class="bv2-btn" data-clearf="1">Clear filters</button>` : '';
    }
    function renderMulti() {
        const box = $('bv2-multi');
        if (!box) return;
        const sel = typeof _boardSelectedIds !== 'undefined' ? _boardSelectedIds : new Set();
        const n = sel.size;
        box.hidden = n === 0;
        if (!n) { box.innerHTML = ''; return; }
        box.innerHTML = `<b>${n} thread${n === 1 ? '' : 's'} selected</b> <span class="bv2-small">shift-click to add or remove</span>
            <div class="bv2-btns">${n >= 2 ? `<button type="button" class="bv2-btn pri" data-act="brainstorm">🧠 Brainstorm</button>
            <button type="button" class="bv2-btn" data-act="narrative">📖 Narrative</button>
            ${n <= 5 ? '<button type="button" class="bv2-btn" data-act="link">🔗 Link</button>' : ''}
            <button type="button" class="bv2-btn" data-act="merge">🔀 Merge</button>
            <button type="button" class="bv2-btn" data-act="chain">⛓️ Chain</button>` : ''}
            <button type="button" class="bv2-btn" data-act="clear">Clear</button></div>`;
    }
    const KPI_TIER = ['Core', 'Worked', 'Started', 'Untriaged'];
    function updateKpis() {
        const on = anyFilter() || S.q;
        const ok = (d) => passes(d) && matchesQ(d);
        const T = S.nodes.filter((d) => d.kind === 'thread'), Ts = T.filter(ok);
        const tc = [3, 2, 1, 0].map((t) => Ts.filter((d) => d.tier === t).length);
        const assigned = Ts.reduce((s, d) => s + (d.signals || 0), 0);
        const un = S.nodes.filter((d) => d.kind === 'signal' && ok(d)).length;
        const E = S.nodes.filter((d) => d.kind === 'entity' && !d.weak && ok(d));
        const P = S.nodes.filter((d) => d.kind === 'prediction' && ok(d));
        const pc = (s) => P.filter((p) => p.status === s).length;
        const evS = P.reduce((s, p) => s + ((p.evidence || {}).supports || 0), 0), evR = P.reduce((s, p) => s + ((p.evidence || {}).refutes || 0), 0);
        const bar = (parts) => `<div class="bv2-bar">${parts.filter((p) => p[0]).map(([n, col, t]) => `<span style="flex:${n};background:${col}" title="${esc(t)}"></span>`).join('')}</div>`;
        const v = (n, all) => (on ? `${n} <small>of ${all}</small>` : String(n));
        let stale = '';
        const nw = S.meta.newest_signal_at ? new Date(String(S.meta.newest_signal_at).replace(' ', 'T')) : null;
        if (nw && !isNaN(nw)) {
            const days = Math.floor((Date.now() - nw.getTime()) / 86400000);
            if (days > 14) stale = `<div class="bv2-stale">Newest signal ${esc(fmtDate(S.meta.newest_signal_at))} · ${days} days ago. Run a scan to refresh.</div>`;
        }
        $('bv2-kpis').innerHTML = `
          <div class="bv2-kpi"><div class="l">Threads</div><div class="v">${v(Ts.length, T.length)}</div>
            ${bar(tc.map((n, k) => [n, TIER_RAMP[3 - k], `${n} ${KPI_TIER[k]}`]))}
            <div class="s">${tc.map((n, k) => `${n} ${KPI_TIER[k].toLowerCase()}`).join(' · ')}</div></div>
          <div class="bv2-kpi"><div class="l">Signals</div><div class="v">${assigned + un}</div>
            ${bar([[assigned, '#a1a1aa', `${assigned} in threads`], [un, '#3f3f46', `${un} unassigned`]])}
            <div class="s">${assigned} in threads · ${un} unassigned</div></div>
          <div class="bv2-kpi"><div class="l">Bridge entities</div><div class="v">${E.length}</div>
            <div class="s">${E.reduce((s, e) => s + (e.threads || 0), 0)} thread mentions · concepts hidden by default</div></div>
          <div class="bv2-kpi"><div class="l">Predictions</div><div class="v">${pc('open')} <small>open</small></div>
            ${bar([[pc('open'), PRED.open[1], 'open'], [pc('confirmed'), PRED.confirmed[1], 'confirmed'], [pc('refuted'), PRED.refuted[1], 'refuted'], [pc('expired'), PRED.expired[1], 'expired']])}
            <div class="s">${pc('expired')} expired · ${pc('refuted')} refuted · evidence +${evS} / −${evR}</div></div>
          ${stale}`;
    }
    function filtersChanged() { buildLegend(); buildTiers(); buildActive(); updateKpis(); wake(); }
    function layersChanged() {
        persist(); layout(); buildLayers(); buildLegend(); buildTiers(); updateKpis();
        if (S.sel >= 0 && !S.nodes[S.sel].vis) select(-1); else renderConnections();
        wake();
    }
    function setHelp(msg) {
        const el = $('bv2-help');
        if (!el) return;
        el.textContent = msg || (S.arrange === 'spiral'
            ? 'Scroll to zoom · drag to pan · click for detail · shift-click to select · right-click for actions · middle-click to connect'
            : 'Drag threads to place them · double-click empty space for a note · shift-click to select · middle-click to connect');
    }

    // ---------- notes (manual arrangement) ----------
    function renderNotes() {
        if (!notesLayer) return;
        if (S.arrange !== 'manual') { notesLayer.innerHTML = ''; return; }
        if (notesLayer.childElementCount !== S.notes.length || notesLayer.dataset.sig !== S.notes.map((n) => n.id + ':' + n.text).join('|')) {
            notesLayer.innerHTML = S.notes.map((n) => `<div class="board-note bv2-note" data-id="${n.id}" style="background:${esc(n.color || '#eab308')}">${esc(n.text)}<button class="board-note-delete" data-del="${n.id}">×</button></div>`).join('');
            notesLayer.dataset.sig = S.notes.map((n) => n.id + ':' + n.text).join('|');
        }
        const t = view;
        notesLayer.querySelectorAll('.bv2-note').forEach((el) => {
            const n = S.notes.find((x) => String(x.id) === el.dataset.id);
            if (!n) return;
            el.style.left = (t.x + n.x * MS * t.k) + 'px'; el.style.top = (t.y + n.y * MS * t.k) + 'px';
            el.style.transform = `scale(${Math.max(0.55, Math.min(1.3, t.k))})`; el.style.transformOrigin = '0 0';
        });
    }
    function wireNotes() {
        notesLayer.addEventListener('click', (e) => {
            const del = e.target.closest('[data-del]');
            if (del && typeof _deleteBoardNote === 'function') { e.stopPropagation(); _deleteBoardNote(+del.dataset.del); }
        });
        notesLayer.addEventListener('dblclick', (e) => {
            const el = e.target.closest('.bv2-note'); if (!el) return;
            e.stopPropagation();
            const n = S.notes.find((x) => String(x.id) === el.dataset.id);
            if (!n || typeof _showInlineInput !== 'function') return;
            _showInlineInput(e.clientX, e.clientY, 'Edit note', n.text, (text) => {
                if (!text) return;
                fetch(`/api/board/notes/${n.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) }).then(() => loadBoard());
            });
        });
        notesLayer.addEventListener('mousedown', (e) => {
            const el = e.target.closest('.bv2-note');
            if (!el || e.target.closest('[data-del]')) return;
            e.stopPropagation(); e.preventDefault();
            const n = S.notes.find((x) => String(x.id) === el.dataset.id);
            if (!n) return;
            const sx0 = e.clientX, sy0 = e.clientY, nx = n.x, ny = n.y;
            const move = (me) => { n.x = nx + (me.clientX - sx0) / view.k / MS; n.y = ny + (me.clientY - sy0) / view.k / MS; renderNotes(); };
            const up = () => {
                document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up);
                if (n.x !== nx || n.y !== ny) fetch(`/api/board/notes/${n.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ x: n.x, y: n.y }) });
            };
            document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
        });
    }

    // ---------- highlights (shared with board.js: entity/keyword pills, R10 stacked) ----------
    function syncHighlights() {
        const hls = typeof _boardHighlights !== 'undefined' ? _boardHighlights : [];
        if (!hls.length) { S.hl = null; S.hlMatch = null; S.hlTotal = 0; mirrorPills(); return; }
        S.hl = new Set(); S.hlMatch = new Map(); S.hlTotal = hls.length;
        hls.forEach((h) => (h.threadIds || new Set()).forEach((tid) => {
            const i = S.index.get('t:' + tid);
            if (i == null) return;
            S.hl.add(i); S.hlMatch.set(i, (S.hlMatch.get(i) || 0) + 1);
        }));
        mirrorPills();
    }
    function mirrorPills() { if (typeof _renderHighlightPills === 'function') _renderHighlightPills(); }
    window._bv2OnHighlights = function () { if (!_bv2Active) return; syncHighlights(); updateKpis(); wake(); };

    // ---------- drop signals dragged from the detail pane (board.js owns the drag) ----------
    const draggingSignals = () => typeof _dragSelectedSignals !== 'undefined' && _dragSelectedSignals.size > 0;
    function dropTargetAt(px, py) {
        // Generous radius: small threads must still be easy to hit
        let best = -1, bd = Infinity;
        const from = typeof _dragFromThreadId !== 'undefined' ? _dragFromThreadId : null;
        S.nodes.forEach((d, i) => {
            if (d.kind !== 'thread' || !d.vis || d.ca < 0.3 || d.ref === from) return;
            const dist = Math.hypot(sx(d) - px, sy(d) - py), r = Math.max(rad(d) * d.cr + 10, 16);
            if (dist < r && dist < bd) { bd = dist; best = i; }
        });
        return best;
    }
    function setDropTarget(i) {
        if (i === S.dropTarget) return;
        S.dropTarget = i;
        const n = typeof _dragSelectedSignals !== 'undefined' ? _dragSelectedSignals.size : 0, what = `${n} signal${n === 1 ? '' : 's'}`;
        setHelp(i >= 0 ? `Drop to move ${what} into “${S.nodes[i].label.slice(0, 48)}”` : `Drop on a thread to move ${what} · on empty space to start a new thread`);
        wake();
    }
    function wireDrop() {
        stage.addEventListener('dragover', (e) => {
            if (!draggingSignals()) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const [px, py] = pos(e);
            setDropTarget(dropTargetAt(px, py));
        });
        stage.addEventListener('dragleave', (e) => {
            if (stage.contains(e.relatedTarget)) return;
            S.dropTarget = -1; setHelp(); wake();
        });
        stage.addEventListener('drop', (e) => {
            if (!draggingSignals()) return;
            e.preventDefault();
            const [px, py] = pos(e), i = dropTargetAt(px, py);
            S.dropTarget = -1; setHelp(); wake();
            if (i >= 0) { if (typeof _dropSignalsOnThread === 'function') _dropSignalsOnThread(S.nodes[i].ref); return; }
            // Manual: pin the new thread where it was dropped (stored unscaled)
            const at = S.arrange === 'manual' ? { x: (px - view.x) / view.k / MS, y: (py - view.y) / view.k / MS } : null;
            if (typeof _dropSignalsAsNewThread === 'function') _dropSignalsAsNewThread(e.clientX, e.clientY, at);
        });
    }
    window._bv2DragEnd = function () { if (S.dropTarget !== -1) { S.dropTarget = -1; setHelp(); wake(); } };

    // ---------- wiring ----------
    function wireDom() {
        cv.addEventListener('pointerdown', onPointerDown);
        cv.addEventListener('pointermove', onPointerMove);
        cv.addEventListener('pointerup', onPointerUp);
        cv.addEventListener('pointercancel', onPointerUp);
        cv.addEventListener('pointerleave', () => { S.mouseIn = false; if (!drag) { S.hover = -1; tip.hidden = true; } wake(); });
        cv.addEventListener('wheel', (e) => { e.preventDefault(); const [px, py] = pos(e); zoomAt(px, py, Math.exp(-e.deltaY * 0.0015), true); }, { passive: false });
        cv.addEventListener('dblclick', onDblClick);
        cv.addEventListener('contextmenu', onContextMenu);
        cv.addEventListener('auxclick', (e) => { if (e.button === 1) e.preventDefault(); });
        $('bv2-in').addEventListener('click', () => zoomAt(W / 2, H / 2, 1.5));
        $('bv2-out').addEventListener('click', () => zoomAt(W / 2, H / 2, 1 / 1.5));
        $('bv2-fit').addEventListener('click', () => { userView = false; fit(); });
        $('bv2-motion').addEventListener('click', () => { S.motion = !S.motion; persist(); buildRail(); wake(); });
        $('bv2-timeline').addEventListener('click', () => { if (typeof _toggleTimeline === 'function') _toggleTimeline(); setTimeout(resize, 60); });
        $('bv2-full').addEventListener('click', () => { if (typeof toggleGraphFullscreen === 'function') toggleGraphFullscreen(); });
        $('bv2-arrange').addEventListener('click', (e) => {
            const b = e.target.closest('[data-arrange]'); if (!b || b.dataset.arrange === S.arrange) return;
            S.arrange = b.dataset.arrange; persist(); userView = false;
            layout(); buildRail(); renderNotes(); setHelp(); fit(); wake();
        });
        $('bv2-mode').addEventListener('click', (e) => {
            const b = e.target.closest('[data-mode]'); if (!b) return;
            S.mode = b.dataset.mode; persist(); buildRail(); wake();
        });
        rail.addEventListener('click', (e) => {
            const go = e.target.closest('[data-go]');
            if (go) { goTo(+go.dataset.go); return; }
            const cat = e.target.closest('[data-cat]');
            if (cat) { const F = S.f.cat[S.mode], k = cat.dataset.cat; F.has(k) ? F.delete(k) : F.add(k); filtersChanged(); return; }
            const tr = e.target.closest('[data-tier]');
            if (tr) { const F = S.f.tier, k = tr.dataset.tier; F.has(k) ? F.delete(k) : F.add(k); filtersChanged(); return; }
            if (e.target.closest('[data-clearf]')) { Object.values(S.f.cat).forEach((F) => F.clear()); S.f.tier.clear(); filtersChanged(); return; }
            if (e.target.closest('[data-clearsel]')) { select(-1); return; }
            const act = e.target.closest('[data-act]');
            if (act) {
                const ids = typeof _boardSelectedIds !== 'undefined' ? [..._boardSelectedIds] : [];
                switch (act.dataset.act) {
                    case 'brainstorm': if (typeof _boardBrainstorm === 'function') _boardBrainstorm(); break;
                    case 'narrative': if (typeof _boardCreateNarrative === 'function') _boardCreateNarrative(); break;
                    case 'link': if (typeof _boardLinkSelected === 'function') _boardLinkSelected(ids); break;
                    case 'merge': if (typeof _boardMergeSelected === 'function') _boardMergeSelected(ids); break;
                    case 'chain': if (typeof _createChainFromThreads === 'function') _createChainFromThreads(ids); break;
                    case 'clear': _boardSelectedIds.clear(); renderMulti(); wake(); break;
                }
            }
        });
        rail.addEventListener('change', (e) => {
            if (e.target.id === 'bv2-trace') { S.trace = e.target.checked; wake(); return; }
            const l = e.target.dataset && e.target.dataset.layer;
            if (l) { S.layers[l] = e.target.checked; layersChanged(); }
        });
        const q = $('bv2-q');
        q.addEventListener('input', () => { S.q = q.value.trim().toLowerCase(); updateKpis(); wake(); });
        q.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { q.value = ''; S.q = ''; updateKpis(); wake(); q.blur(); return; }
            if (e.key !== 'Enter') return;
            const val = q.value.trim();
            if (!val) return;
            // Enter: search every signal's text server-side and stack it as a highlight
            if (typeof _boardKeywordSearch === 'function') _boardKeywordSearch(val);
            q.value = ''; S.q = ''; updateKpis(); wake();
        });
        wireNotes();
        wireDrop();
        document.addEventListener('keydown', (e) => {
            if (!_bv2Active || e.key !== 'Escape' || !onScreen) return;
            if (S.connectFrom >= 0) cancelConnect();
            else if (S.sel >= 0) select(-1);
        });
        if ('ResizeObserver' in window) new ResizeObserver(() => { resize(); if (!userView) fit(true); }).observe(stage);
        else window.addEventListener('resize', () => { resize(); if (!userView) fit(true); });
        if ('IntersectionObserver' in window) new IntersectionObserver(([en]) => { onScreen = en.isIntersecting; if (onScreen) wake(); }).observe(stage);
        resize();
    }

    // ---------- entry points ----------
    window.loadBoardV2 = loadBoardV2;
    localStorage.removeItem('board_v2');  // the old-board switch is gone; drop its flag
    window.BV2 = { state: S, view, SP, fit: () => fit(true), reload: loadBoardV2 };  // debugging handle
})();
