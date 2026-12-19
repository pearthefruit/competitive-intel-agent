// ── Stacked board highlights ──
// Each highlight: {kind: 'entity'|'keyword', label, icon, threadIds: Set, key}
var _boardHighlights = [];  // var: accessible from base.html scripts outside this module
function _hlKey(kind, label) { return `${kind}:${label.toLowerCase()}`; }

function _addBoardHighlight(hl) {
    // Toggle off if already exists
    const idx = _boardHighlights.findIndex(h => h.key === hl.key);
    if (idx !== -1) {
        _removeBoardHighlight(idx);
        return;
    }
    _boardHighlights.push(hl);
    _applyBoardHighlights();
    _renderHighlightPills();
}

function _removeBoardHighlight(idx) {
    _boardHighlights.splice(idx, 1);
    if (!_boardHighlights.length) {
        _clearBoardHighlight();
    } else {
        _applyBoardHighlights();
        _renderHighlightPills();
    }
}

function _clearBoardHighlight() {
    _boardHighlights = [];
    document.querySelectorAll('.ent-chip-active').forEach(c => c.classList.remove('ent-chip-active'));
    _renderHighlightPills();
    _applyBoardHighlights();
}

// The board (board-v2.js) draws highlight rings itself.
function _applyBoardHighlights() {
    if (window._bv2OnHighlights) window._bv2OnHighlights();
}

// Pill tray lives in the board's rail (#bv2-hl, built by board-v2.js)
function _renderHighlightPills() {
    const tray = document.getElementById('bv2-hl');
    if (!tray) return;
    if (!_boardHighlights.length) {
        tray.innerHTML = '';
        tray.hidden = true;
        return;
    }
    tray.hidden = false;

    // Compute union of highlighted thread IDs
    const unionIds = new Set();
    _boardHighlights.forEach(h => h.threadIds.forEach(id => unionIds.add(id)));

    // Pills
    let html = _boardHighlights.map((h, i) => {
        const color = h.kind === 'keyword' ? '#a855f7' : '#06b6d4';
        return `<span class="board-hl-pill" style="display:inline-flex;align-items:center;gap:4px;padding:3px 8px;background:${color}18;border:1px solid ${color}44;border-radius:12px;font-size:10px;color:${color};font-weight:600;white-space:nowrap">
            ${h.icon} ${escHtml(h.label)} <span style="font-weight:400;color:var(--text-muted)">${h.threadIds.size}</span>
            <span onclick="_removeBoardHighlight(${i})" style="cursor:pointer;margin-left:2px;font-size:12px;color:var(--text-muted);line-height:1" title="Remove">&times;</span>
        </span>`;
    }).join('');

    // Action buttons when 2+ threads highlighted
    if (unionIds.size >= 2) {
        const btnBase = 'padding:3px 8px;border-radius:12px;font-size:10px;font-weight:600;cursor:pointer;white-space:nowrap;border:none;';
        if (unionIds.size <= 6) {
            html += `<span onclick="_linkHighlighted()" style="${btnBase}background:linear-gradient(135deg,#06b6d4,#a855f7);color:#fff" title="Create connections between highlighted threads">🔗 Link ${unionIds.size}</span>`;
        }
        const total = _boardHighlights.length;
        if (total >= 2) {
            // Compute match tiers — group threads by how many highlights they match
            const tierCounts = {};
            unionIds.forEach(nid => {
                const mc = _boardHighlights.filter(h => h.threadIds.has(nid)).length;
                tierCounts[mc] = (tierCounts[mc] || 0) + 1;
            });
            // Show tiered brainstorm buttons (highest tier first)
            const tiers = Object.keys(tierCounts).map(Number).sort((a, b) => b - a);
            tiers.forEach(tier => {
                const count = tierCounts[tier];
                if (count < 2) return; // need at least 2 to brainstorm
                const intensity = tier / total; // 0..1
                const bg = intensity >= 1 ? 'background:linear-gradient(135deg,#06b6d4,#a855f7)'
                    : intensity >= 0.5 ? 'background:linear-gradient(135deg,var(--accent),var(--purple))'
                    : 'background:var(--bg-tertiary);border:1px solid var(--border)';
                const color = intensity >= 0.5 ? 'color:#fff' : 'color:var(--text-muted)';
                html += `<span onclick="_brainstormHighlighted(${tier})" style="${btnBase}${bg};${color}" title="Brainstorm threads matching ${tier}/${total} highlights">🧠 ${tier}/${total} (${count})</span>`;
            });
        } else {
            html += `<span onclick="_brainstormHighlighted()" style="${btnBase}background:linear-gradient(135deg,var(--accent),var(--purple));color:#fff" title="Brainstorm connections between highlighted threads">🧠 Brainstorm ${unionIds.size}</span>`;
        }
    }

    html += `<span onclick="_clearBoardHighlight()" style="display:inline-flex;align-items:center;gap:3px;padding:3px 8px;background:rgba(239,68,68,0.1);border:1px solid rgba(239,68,68,0.3);border-radius:12px;font-size:10px;color:#ef4444;font-weight:600;cursor:pointer;white-space:nowrap" title="Clear all highlights">✕ Clear</span>`;
    tray.innerHTML = html;
}

function _getHighlightedThreadIds() {
    const ids = new Set();
    _boardHighlights.forEach(h => h.threadIds.forEach(id => ids.add(id)));
    return ids;
}

function _getHighlightContext() {
    return _boardHighlights.map(h => h.label).join(', ');
}

function _linkHighlighted() {
    const ids = [..._getHighlightedThreadIds()];
    if (ids.length < 2) return;

    // Safety limit — linking N nodes creates N*(N-1)/2 pairs
    if (ids.length > 5) {
        _showToast(`Too many threads (${ids.length}) — select 5 or fewer to link. Use brainstorm for larger groups.`, 'warn', 5000);
        return;
    }

    const context = _getHighlightContext();
    const pairs = [];
    for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
            pairs.push([ids[i], ids[j]]);
        }
    }

    _showConfirm(`Create ${pairs.length} connections between ${ids.length} threads?`, () => {
        _showToast(`Linking ${pairs.length} pair${pairs.length > 1 ? 's' : ''}…`, 'info', 2500);

    // Create connections with highlight labels as context for LLM
    Promise.all(pairs.map(([a, b]) =>
        fetch('/api/board/connect', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ source: a, target: b, label: context })
        }).then(r => r.json())
    )).then(results => {
        _showToast(`${pairs.length} connection${pairs.length > 1 ? 's' : ''} created`, 'success');
        loadBoard();  // show the new links
    });
    }); // end _showConfirm
}

function _brainstormHighlighted(matchFilter) {
    let ids;
    if (matchFilter != null && _boardHighlights.length >= 2) {
        // Filter to threads matching exactly matchFilter highlights
        ids = new Set();
        const allIds = _getHighlightedThreadIds();
        allIds.forEach(nid => {
            const mc = _boardHighlights.filter(h => h.threadIds.has(nid)).length;
            if (mc === matchFilter) ids.add(nid);
        });
    } else {
        ids = _getHighlightedThreadIds();
    }
    if (ids.size < 2) return;

    // Brainstorm reads its threads from _selectedThreadIds
    _selectedThreadIds.clear();
    ids.forEach(id => _selectedThreadIds.add(id));
    openBrainstormMode();
}

function _highlightEntityOnBoard(entityType, entityValue) {
    // Open Discovery Drawer to explore this entity
    const crumbNode = { type: 'entity', entityType, entityValue, label: entityValue };
    _openDiscoveryDrawer(crumbNode);
    _fetchDiscoveryResults(crumbNode);
}

function _boardKeywordSearch(query) {
    query = (query || '').trim();
    if (!query || query.length < 2) return;

    const key = _hlKey('keyword', query);
    // Toggle if already active
    const existing = _boardHighlights.findIndex(h => h.key === key);
    if (existing !== -1) {
        _removeBoardHighlight(existing);
        return;
    }

    fetch(`/api/signals/search?q=${encodeURIComponent(query)}`)
        .then(r => {
            if (!r.ok) throw new Error(`${r.status}`);
            return r.json();
        })
        .then(data => {
            if (data.error) { _showToast(data.error, 'error'); return; }
            const threadIds = new Set((data.thread_matches || []).map(m => m.thread_id));
            const matchCounts = {};
            (data.thread_matches || []).forEach(m => { matchCounts[m.thread_id] = m.match_count; });
            _addBoardHighlight({
                kind: 'keyword', label: query, icon: '🔍',
                threadIds, matchCounts, key
            });
            if (!threadIds.size) _showToast(`No threads mention "${query}"`, 'info', 3000);
        })
        .catch(() => _showToast('Search failed — is the server running the latest code?', 'error'));
}

function _proposeThreadSplit(threadId) {
    const btn = document.getElementById('split-thread-btn');
    if (btn) { btn.textContent = '✂️ Analyzing...'; btn.disabled = true; }

    fetch(`/api/signals/threads/${threadId}/propose-split`, { method: 'POST' })
        .then(r => r.json())
        .then(data => {
            if (btn) { btn.textContent = '✂️ Split thread'; btn.disabled = false; }
            if (data.error) { if (btn) btn.textContent = data.error; return; }

            const splits = data.proposed_splits || [];
            const remaining = data.remaining;

            // Render split preview below the actions
            const actionsDiv = btn ? btn.parentElement : null;
            if (!actionsDiv) return;

            let previewHtml = `<div id="split-preview" style="margin-top:12px;padding:12px;background:var(--bg-primary);border:1px solid var(--purple);border-radius:10px">
                <div style="font-size:11px;font-weight:700;color:var(--purple);margin-bottom:10px">Proposed Split (${splits.length} sub-threads)</div>`;

            splits.forEach((s, i) => {
                previewHtml += `<div style="padding:8px 10px;background:var(--bg-tertiary);border-radius:6px;margin-bottom:6px;border-left:3px solid var(--purple)">
                    <div style="display:flex;justify-content:space-between;align-items:center">
                        <div style="font-size:12px;font-weight:600;color:var(--text-primary)">${escHtml(s.title)}</div>
                        <span style="font-size:9px;color:var(--text-muted)">${s.signal_ids.length} signals</span>
                    </div>
                    <div style="font-size:10px;color:var(--text-muted);margin-top:3px">${escHtml(s.rationale || '')}</div>
                </div>`;
            });

            if (remaining && remaining.signal_ids && remaining.signal_ids.length) {
                previewHtml += `<div style="padding:8px 10px;background:var(--bg-tertiary);border-radius:6px;margin-bottom:6px;border-left:3px solid var(--border)">
                    <div style="font-size:12px;font-weight:600;color:var(--text-muted)">${escHtml(remaining.title || 'Remaining')}</div>
                    <div style="font-size:10px;color:var(--text-muted);margin-top:3px">${remaining.signal_ids.length} signals stay in original thread</div>
                </div>`;
            }

            previewHtml += `<div style="display:flex;gap:6px;margin-top:10px">
                <button onclick="_executeThreadSplit(${threadId})" style="padding:6px 14px;background:var(--purple);border:none;border-radius:6px;color:#fff;font-size:11px;font-weight:600;cursor:pointer">✂️ Execute Split</button>
                <button onclick="document.getElementById('split-preview').remove()" style="padding:6px 10px;background:none;border:1px solid var(--border);border-radius:6px;color:var(--text-muted);font-size:11px;cursor:pointer">Cancel</button>
            </div></div>`;

            // Store splits data for execution
            window._pendingSplits = splits;

            const existing = document.getElementById('split-preview');
            if (existing) existing.remove();
            actionsDiv.insertAdjacentHTML('afterend', previewHtml);
        })
        .catch(() => { if (btn) { btn.textContent = '✂️ Split thread'; btn.disabled = false; } });
}

function _executeThreadSplit(threadId) {
    const splits = window._pendingSplits || [];
    if (!splits.length) return;

    const execBtn = document.querySelector('#split-preview button');
    if (execBtn) { execBtn.textContent = '✂️ Splitting...'; execBtn.disabled = true; }

    fetch(`/api/signals/threads/${threadId}/execute-split`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ splits })
    })
    .then(r => r.json())
    .then(data => {
        if (data.ok) {
            window._pendingSplits = null;
            openThreadDetail(threadId);
            loadBoard();
            loadSignals();
        }
    });
}

function _deleteThread(threadId) {
    _showConfirm('Delete this thread? Signals will be unlinked but not deleted.', () => {
        fetch('/api/signals/threads/' + threadId, { method: 'DELETE' })
            .then(r => r.json())
            .then(() => {
                closeSignalDetail();
                loadSignals();
                if (_signalTab === 'graph') loadBoard();
            });
    }, { danger: true, confirmText: 'Delete' });
}

// ─── Thread Lab — moved to thread-lab.js ─────────────────────────────────────
// All _lab* functions, _openThreadLab, _openOrganizeLab now live in thread-lab.js

// ─── Thread actions ───────────────────────────────────────────────────────────

function _threadActionResearch(companyName) {
    switchModule('research');
    _prefillResearchChat(companyName);
}

function _threadActionDiscover(niche) {
    switchModule('prospecting');
    const input = document.getElementById('prospect-niche-input');
    if (input) input.value = niche;
}

function _threadActionSearchMore(query, patternId) {
    // Run a targeted search and link results to this pattern
    const btn = event.target.closest('button');
    const actionsDiv = btn ? btn.parentElement : null;
    if (btn) { btn.textContent = '📡 Searching...'; btn.disabled = true; }

    fetch('/api/signals/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, pattern_id: patternId })
    })
    .then(r => r.json())
    .then(data => {
        if (btn) {
            const parts = [];
            if (data.new_inserted > 0) parts.push(`${data.new_inserted} new`);
            if (data.linked_to_pattern > 0) parts.push(`${data.linked_to_pattern} linked`);
            if (data.filtered_stale > 0) parts.push(`${data.filtered_stale} stale filtered`);
            btn.textContent = parts.length ? `✓ ${parts.join(', ')}` : '✓ No new signals';
            btn.style.color = data.linked_to_pattern > 0 ? 'var(--green)' : 'var(--text-muted)';
        }
        // Show audit trail below the button
        if (actionsDiv && data.audit) {
            const auditEl = document.createElement('div');
            auditEl.style.cssText = 'margin-top:8px;padding:10px 12px;background:var(--bg-tertiary);border:1px solid var(--border);border-radius:8px;font-size:10px';
            auditEl.innerHTML = `<div style="font-weight:700;color:var(--text-secondary);margin-bottom:6px">Search Audit</div>` +
                (data.audit.sources || []).map(s =>
                    `<div style="display:flex;justify-content:space-between;padding:3px 0;border-bottom:1px solid var(--border)">
                        <span style="color:var(--text-secondary)">${escHtml(s.source)}</span>
                        <span style="color:var(--text-muted)"><span class="exec-query-chip">${escHtml(s.query)}</span> ${s.raw} found → ${s.after_filter} fresh</span>
                    </div>`
                ).join('') +
                (data.filtered_stale > 0 ? `<div style="margin-top:4px;color:var(--text-muted)">🕐 ${data.filtered_stale} article(s) older than 30 days filtered out</div>` : '');
            actionsDiv.appendChild(auditEl);
        }
        // Reload feed and refresh this pattern's detail
        loadSignals();
        if (_signalTab === 'graph') loadBoard();
        if (patternId) setTimeout(() => openThreadDetail(patternId), 500);
    })
    .catch(() => {
        if (btn) { btn.textContent = 'Search failed'; btn.style.color = 'var(--red)'; }
    });
}

function _parseThreadInfo(sig) {
    if (!sig.thread_info) return [];
    return sig.thread_info.split('|||').map(function(chunk) {
        var parts = chunk.split('::');
        return { id: parseInt(parts[0]), title: parts.slice(1).join('::') };
    }).filter(function(t) { return t.id; });
}

function _threadActionSearchInternal(threadId, threadTitle) {
    var btn = event.target.closest('button');
    var actionsDiv = btn ? btn.parentElement : null;
    if (btn) { btn.disabled = true; }

    var stopWords = new Set(['the', 'and', 'for', 'with', 'from', 'this', 'that', 'are', 'was', 'has', 'have', 'will', 'not', 'but', 'all', 'its', 'into', 'amid', 'over', 'under', 'about', 'between', 'after', 'before', 'during', 'while', 'amid']);
    var keywords = threadTitle.toLowerCase()
        .split(/[\s\-_,./]+/)
        .filter(function(w) { return w.length >= 3 && !stopWords.has(w); });

    if (!keywords.length) {
        if (btn) btn.textContent = 'No keywords extracted';
        return;
    }

    var matches = (_signalsCache || []).filter(function(sig) {
        var text = ((sig.title || '') + ' ' + (sig.body || '')).toLowerCase();
        return keywords.some(function(kw) { return text.includes(kw); });
    });

    // Sort: unassigned first, then assigned (exclude signals already in THIS thread)
    matches = matches.filter(function(s) {
        var threads = _parseThreadInfo(s);
        return !threads.some(function(t) { return t.id === threadId; });
    });
    matches.sort(function(a, b) {
        var aAssigned = a.thread_info ? 1 : 0;
        var bAssigned = b.thread_info ? 1 : 0;
        return aAssigned - bAssigned;
    });
    matches = matches.slice(0, 30);

    var unassignedCount = matches.filter(function(s) { return !s.thread_info; }).length;
    var label = matches.length
        ? matches.length + ' matches (' + unassignedCount + ' unassigned)'
        : 'No matches in existing signals';
    if (btn) btn.textContent = label;

    if (!matches.length || !actionsDiv) return;

    var resultsEl = document.createElement('div');
    resultsEl.id = 'isig-results-' + threadId;
    resultsEl.style.cssText = 'margin-top:8px;padding:10px 12px;background:var(--bg-tertiary);border:1px solid var(--border);border-radius:8px';

    var headerHtml = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">' +
        '<span style="font-weight:700;color:var(--text-secondary);font-size:10px">Matching existing signals</span>' +
        '<div style="display:flex;gap:4px">' +
        '<button onclick="_isigSelectAll(' + threadId + ')" style="padding:2px 6px;background:none;border:1px solid var(--border);border-radius:4px;color:var(--text-muted);font-size:9px;cursor:pointer">Select all</button>' +
        '<button id="isig-bulk-btn-' + threadId + '" onclick="_isigBulkAdd(' + threadId + ')" style="padding:2px 8px;background:var(--accent);border:none;border-radius:4px;color:white;font-size:9px;font-weight:700;cursor:pointer;display:none">Add selected</button>' +
        '</div></div>';

    var rowsHtml = matches.map(function(s) {
        var threads = _parseThreadInfo(s);
        var threadBadge = '';
        if (threads.length) {
            var names = threads.map(function(t) { return escHtml(t.title); }).join(', ');
            threadBadge = '<span style="flex-shrink:0;padding:1px 5px;background:rgba(168,85,247,0.1);border:1px solid rgba(168,85,247,0.2);border-radius:4px;color:var(--purple);font-size:8px;font-weight:600;max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + names + '">' + names + '</span>';
        } else {
            threadBadge = '<span style="flex-shrink:0;padding:1px 5px;background:rgba(34,197,94,0.08);border:1px solid rgba(34,197,94,0.2);border-radius:4px;color:var(--green);font-size:8px;font-weight:600">unassigned</span>';
        }
        return '<div id="isig-' + threadId + '-' + s.id + '" style="display:flex;align-items:center;gap:6px;padding:4px 0;border-bottom:1px solid var(--border)">' +
            '<input type="checkbox" class="isig-cb" data-sig-id="' + s.id + '" onchange="_isigUpdateBulk(' + threadId + ')" style="accent-color:var(--accent);cursor:pointer;flex-shrink:0">' +
            '<span style="font-size:11px;color:var(--text-secondary);line-height:1.4;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + escHtml(s.title) + '">' + escHtml(s.title) + '</span>' +
            threadBadge +
            '<button onclick="_addSingleSignalToThread(' + s.id + ',' + threadId + ',this)" style="flex-shrink:0;padding:2px 8px;background:var(--accent);border:none;border-radius:4px;color:white;font-size:10px;font-weight:700;cursor:pointer">+</button>' +
        '</div>';
    }).join('');

    resultsEl.innerHTML = headerHtml + rowsHtml;
    actionsDiv.appendChild(resultsEl);
}

function _isigUpdateBulk(threadId) {
    var container = document.getElementById('isig-results-' + threadId);
    if (!container) return;
    var checked = container.querySelectorAll('.isig-cb:checked');
    var bulkBtn = document.getElementById('isig-bulk-btn-' + threadId);
    if (bulkBtn) {
        bulkBtn.style.display = checked.length > 0 ? '' : 'none';
        bulkBtn.textContent = 'Add ' + checked.length + ' selected';
    }
}

function _isigSelectAll(threadId) {
    var container = document.getElementById('isig-results-' + threadId);
    if (!container) return;
    var boxes = container.querySelectorAll('.isig-cb');
    var allChecked = Array.from(boxes).every(function(cb) { return cb.checked; });
    boxes.forEach(function(cb) { cb.checked = !allChecked; });
    _isigUpdateBulk(threadId);
}

function _isigBulkAdd(threadId) {
    var container = document.getElementById('isig-results-' + threadId);
    if (!container) return;
    var checked = container.querySelectorAll('.isig-cb:checked');
    var ids = Array.from(checked).map(function(cb) { return parseInt(cb.dataset.sigId); });
    if (!ids.length) return;

    var bulkBtn = document.getElementById('isig-bulk-btn-' + threadId);
    if (bulkBtn) { bulkBtn.disabled = true; bulkBtn.textContent = 'Adding…'; }

    fetch('/api/signals/review-queue/bulk-assign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signal_ids: ids, thread_id: threadId })
    }).then(function(r) { return r.json(); }).then(function() {
        ids.forEach(function(id) {
            var row = document.getElementById('isig-' + threadId + '-' + id);
            if (row) { row.style.opacity = '0.4'; row.querySelector('.isig-cb').disabled = true; }
        });
        if (bulkBtn) { bulkBtn.textContent = 'Added ' + ids.length; bulkBtn.style.background = 'var(--green)'; }
        loadSignals();
        if (_signalTab === 'graph') loadBoard();
    }).catch(function() {
        if (bulkBtn) { bulkBtn.textContent = 'Failed'; bulkBtn.disabled = false; }
    });
}

function _addSingleSignalToThread(sigId, threadId, btn) {
    if (btn) { btn.textContent = '…'; btn.disabled = true; }
    fetch('/api/signals/review-queue/bulk-assign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signal_ids: [sigId], thread_id: threadId })
    }).then(r => r.json()).then(() => {
        if (btn) { btn.textContent = '✓'; btn.style.background = 'var(--green)'; }
        const row = document.getElementById(`isig-${threadId}-${sigId}`);
        if (row) {
            row.style.opacity = '0.4';
            var cb = row.querySelector('.isig-cb');
            if (cb) { cb.checked = false; cb.disabled = true; }
        }
        loadSignals();
        if (_signalTab === 'graph') loadBoard();
    }).catch(() => {
        if (btn) { btn.textContent = '✗'; btn.disabled = false; }
    });
}

function openEntityPopover(event, entityType, entityValue) {
    event.stopPropagation();
    // Remove any existing popover
    document.querySelectorAll('.ent-popover').forEach(p => p.remove());

    const icon = {company: '🏢', sector: '📊', geography: '📍'}[entityType] || '🔹';

    // Create popover shell with loading state
    const pop = document.createElement('div');
    pop.className = 'ent-popover';
    pop.innerHTML = `
        <div class="ent-popover-header">
            <span style="font-size:18px">${icon}</span>
            <div>
                <div class="ent-popover-title">${escHtml(entityValue)}</div>
                <div class="ent-popover-subtitle">${escHtml(entityType)}</div>
            </div>
        </div>
        <div class="ent-popover-body" style="text-align:center;padding:20px;color:var(--text-muted);font-size:11px">Loading...</div>
    `;
    document.body.appendChild(pop);

    // Position near the click
    const rect = event.target.getBoundingClientRect();
    let top = rect.bottom + 6;
    let left = rect.left;
    // Keep within viewport
    if (top + 300 > window.innerHeight) top = rect.top - 300;
    if (left + 360 > window.innerWidth) left = window.innerWidth - 370;
    pop.style.top = Math.max(8, top) + 'px';
    pop.style.left = Math.max(8, left) + 'px';

    // Close on outside click
    setTimeout(() => {
        document.addEventListener('click', function _close(e) {
            if (!pop.contains(e.target)) { pop.remove(); document.removeEventListener('click', _close); }
        });
    }, 50);

    // Fetch context
    fetch(`/api/signals/entity-context/${encodeURIComponent(entityType)}/${encodeURIComponent(entityValue)}`)
        .then(r => r.json())
        .then(ctx => {
            let bodyHtml = '';
            let actionsHtml = '';

            if (entityType === 'company') {
                if (ctx.dossier) {
                    const d = ctx.dossier;
                    bodyHtml = `
                        <div style="font-size:12px;font-weight:600;color:var(--text-primary);margin-bottom:6px">${escHtml(d.company_name)}</div>
                        ${d.sector ? `<div style="font-size:11px;color:var(--text-muted);margin-bottom:4px">Sector: ${escHtml(d.sector)}</div>` : ''}
                        ${d.description ? `<div style="font-size:11px;color:var(--text-secondary);margin-bottom:8px;line-height:1.4">${escHtml(d.description.substring(0, 200))}</div>` : ''}
                        ${d.analyses && d.analyses.length ? `<div style="font-size:10px;color:var(--text-muted)">${d.analyses.length} analyses: ${d.analyses.map(a => a.analysis_type).join(', ')}</div>` : ''}
                    `;
                    actionsHtml = `
                        <button class="ent-popover-btn ent-popover-btn-primary" onclick="document.querySelector('.ent-popover').remove();switchModule('research')">Open in Research →</button>
                    `;
                } else {
                    bodyHtml = `<div style="font-size:11px;color:var(--text-muted)">No dossier exists yet for this company.</div>`;
                    actionsHtml = `
                        <button class="ent-popover-btn ent-popover-btn-primary" onclick="document.querySelector('.ent-popover').remove();switchModule('research');_prefillResearchChat('${escHtml(entityValue.replace(/'/g, "\\'"))}')">Research →</button>
                        <button class="ent-popover-btn" onclick="document.querySelector('.ent-popover').remove();switchModule('prospecting');document.getElementById('prospect-niche-input').value='${escHtml(entityValue)}'">Discover →</button>
                    `;
                }
            } else if (entityType === 'sector') {
                if (ctx.campaigns && ctx.campaigns.length) {
                    bodyHtml = `<div style="font-size:11px;color:var(--text-muted);margin-bottom:6px">${ctx.campaigns.length} related campaign(s):</div>` +
                        ctx.campaigns.map(c => `<div style="font-size:11px;padding:4px 0;border-bottom:1px solid var(--border)">${escHtml(c.niche)} <span style="color:var(--text-muted)">(${c.status})</span></div>`).join('');
                } else {
                    bodyHtml = `<div style="font-size:11px;color:var(--text-muted)">No campaigns match this sector yet.</div>`;
                }
                actionsHtml = `
                    <button class="ent-popover-btn ent-popover-btn-primary" onclick="document.querySelector('.ent-popover').remove();switchModule('prospecting');document.getElementById('prospect-niche-input').value='${escHtml(entityValue)}'">Explore as Niche →</button>
                `;
            } else if (entityType === 'geography') {
                bodyHtml = `<div style="font-size:11px;color:var(--text-muted)">Mentioned in ${ctx.signal_count} signal(s).</div>`;
                actionsHtml = `
                    <button class="ent-popover-btn" onclick="document.querySelector('.ent-popover').remove();document.getElementById('signals-search').value='${escHtml(entityValue)}';renderActiveSignalTab()">Filter feed →</button>
                `;
            }

            pop.querySelector('.ent-popover-body').innerHTML = bodyHtml;
            if (actionsHtml) {
                const actDiv = document.createElement('div');
                actDiv.className = 'ent-popover-actions';
                actDiv.innerHTML = actionsHtml;
                pop.appendChild(actDiv);
            }

            // Add signal count footer
            if (ctx.signal_count > 0) {
                const footer = document.createElement('div');
                footer.style.cssText = 'padding:6px 16px 10px;font-size:10px;color:var(--text-muted)';
                footer.textContent = `Appears in ${ctx.signal_count} signal(s)`;
                pop.appendChild(footer);
            }
        })
        .catch(() => {
            pop.querySelector('.ent-popover-body').innerHTML = '<div style="color:var(--red);font-size:11px">Failed to load context</div>';
        });
}

// ===================== GRAPH VIEW =====================

var _graphData = null;  // var: accessible from base.html scripts outside this module
var _selectedThreadIds = new Set();  // var: accessible from base.html scripts outside this module
// Brainstorm reads _selectedThreadIds; _graphData holds thread title lookups
// (board-v2.js fills it on every load).

function _toggleExecDomain(domain) {
    if (_execExpandedDomains.has(domain)) {
        _execExpandedDomains.delete(domain);
    } else {
        _execExpandedDomains.add(domain);
    }
    // Toggle the DOM directly without full re-render
    const el = document.querySelector(`.exec-step[data-domain="${domain}"]`);
    if (el) el.classList.toggle('open');
}

function _showSignalNodeDetail(s) {
    ++_detailRequestId;
    const detailBody = _showDetailPane('Signal Detail');
    const snDoms = _parseDomains(s.domain);
    const domColor = _DOMAIN_COLORS[snDoms[0]] || '#6b7280';
    const dateStr = s.published_at ? s.published_at.substring(0, 10) : '';
    const isNoise = s.signal_status === 'noise';

    detailBody.innerHTML = `
        <div class="sig-detail-card" style="border:none;border-radius:0">
            <div class="sig-detail-hero" style="border-left: 4px solid ${domColor}">
                <h2>${escHtml(s.title)}</h2>
                <div class="sig-detail-meta">
                    ${_renderDomainBadges(s.domain, '10px')}
                    <span style="font-size:11px;color:var(--text-muted)">${escHtml(s.source_name || s.source)}</span>
                    <span style="font-size:11px;color:var(--text-muted)">${escHtml(dateStr)}</span>
                    ${isNoise ? '<span style="font-size:10px;color:var(--red);font-weight:600">NOISE</span>' : ''}
                </div>
            </div>
            <div class="sig-detail-body-text" id="sig-node-body-${s.id}">
                ${s.body_snippet ? `<div style="margin-bottom:8px">${escHtml(s.body_snippet)}${s.body_len > 300 ? '...' : ''}</div>` : ''}
                ${s.url ? `<div style="color:var(--accent);cursor:pointer;font-size:11px" onclick="_fetchSignalNodeArticle(${s.id})">Load full article →</div>` : ''}
            </div>
            <div style="padding:12px 20px;border-top:1px solid var(--border);display:flex;gap:8px;flex-wrap:wrap">
                ${s.url ? `<a href="${escHtml(s.url)}" target="_blank" rel="noopener" style="color:var(--accent);font-size:11px;text-decoration:none">Open source →</a>` : ''}
            </div>
        </div>
    `;
}

function _fetchSignalNodeArticle(sigId) {
    const el = document.getElementById('sig-node-body-' + sigId);
    if (!el) return;
    el.innerHTML = '<span style="color:var(--text-muted)">Loading...</span>';
    fetch('/api/signals/' + sigId + '/fetch-article', { method: 'POST' })
        .then(r => r.json())
        .then(data => {
            el.textContent = data.ok && data.body ? data.body : 'Could not load article text';
        })
        .catch(() => { el.textContent = 'Failed to fetch'; });
}

// Fullscreen board: the stage resizes itself (ResizeObserver in board-v2.js).
function toggleGraphFullscreen(force) {
    const tab = document.getElementById('sig-tab-graph');
    if (!tab) return;
    const on = typeof force === 'boolean' ? force : !tab.classList.contains('graph-fullscreen');
    tab.classList.toggle('graph-fullscreen', on);
    const btn = document.getElementById('bv2-full');
    if (btn) btn.textContent = on ? 'Exit full screen' : 'Full screen';
}
document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const tab = document.getElementById('sig-tab-graph');
    if (tab && tab.classList.contains('graph-fullscreen') && !['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) toggleGraphFullscreen(false);
});

// ===================== BOARD =====================

let _boardData = null;
let _boardSelectedIds = new Set(); // shift-click multi-select for narrative creation

function loadBoard() {
    // Restore Board subtab (Graph | Chains) — defined in chains.js
    if (typeof _restoreBoardSubtab === 'function') _restoreBoardSubtab();
    if (typeof loadBoardV2 === 'function') loadBoardV2();
}

function _deleteBoardNote(noteId) {
    fetch(`/api/board/notes/${noteId}`, { method: 'DELETE' }).then(() => loadBoard());
}

// ===================== SIGNAL DRAG-TO-REASSIGN =====================

let _dragSelectedSignals = new Set();
let _dragFromThreadId = null;
let _dragBadge = null;

function _toggleDragSelect(sigId) {
    if (_dragSelectedSignals.has(sigId)) _dragSelectedSignals.delete(sigId);
    else _dragSelectedSignals.add(sigId);
    const el = document.querySelector(`[data-drag-select="${sigId}"]`);
    if (el) el.classList.toggle('checked', _dragSelectedSignals.has(sigId));
}

// Set up drag events on the detail pane (delegated)
document.addEventListener('dragstart', function(e) {
    const item = e.target.closest('.sig-draggable');
    if (!item) return;
    const sigId = parseInt(item.dataset.sigId);
    _dragFromThreadId = parseInt(item.dataset.fromThread);

    // If this signal isn't selected, select only it
    if (!_dragSelectedSignals.has(sigId)) {
        _dragSelectedSignals.clear();
        document.querySelectorAll('[data-drag-select]').forEach(el => el.classList.remove('checked'));
        _dragSelectedSignals.add(sigId);
        const el = document.querySelector(`[data-drag-select="${sigId}"]`);
        if (el) el.classList.add('checked');
    }

    // Dim dragged items
    _dragSelectedSignals.forEach(id => {
        const el = document.getElementById(`sig-item-${id}`);
        if (el) el.classList.add('sig-dragging');
    });

    // Create floating badge
    _dragBadge = document.createElement('div');
    _dragBadge.className = 'sig-drag-badge';
    _dragBadge.textContent = `${_dragSelectedSignals.size} signal${_dragSelectedSignals.size > 1 ? 's' : ''}`;
    document.body.appendChild(_dragBadge);

    e.dataTransfer.setData('text/plain', JSON.stringify([..._dragSelectedSignals]));
    e.dataTransfer.effectAllowed = 'move';
    // Use transparent drag image (we show our own badge)
    const img = new Image(); img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    e.dataTransfer.setDragImage(img, 0, 0);
});

document.addEventListener('drag', function(e) {
    if (_dragBadge && e.clientX > 0) {
        _dragBadge.style.left = (e.clientX + 12) + 'px';
        _dragBadge.style.top = (e.clientY - 12) + 'px';
    }
});

document.addEventListener('dragend', function(e) {
    // Clean up
    _dragSelectedSignals.forEach(id => {
        const el = document.getElementById(`sig-item-${id}`);
        if (el) el.classList.remove('sig-dragging');
    });
    if (_dragBadge) { _dragBadge.remove(); _dragBadge = null; }
    if (window._bv2DragEnd) window._bv2DragEnd();
});

// Drop actions, called by board-v2.js when signals dragged from the detail
// pane land on the canvas.
function _dropSignalsOnThread(toThreadId) {
    const signalIds = [..._dragSelectedSignals];
    if (!signalIds.length || !toThreadId || toThreadId === _dragFromThreadId) return;
    const from = _dragFromThreadId;
    fetch('/api/signals/reassign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signal_ids: signalIds, from_thread_id: from, to_thread_id: toThreadId })
    })
    .then(r => r.json())
    .then(data => {
        if (!data.ok) { _showToast(data.error || 'Could not move signals', 'error'); return; }
        _dragSelectedSignals.clear();
        _showToast(`Moved ${signalIds.length} signal${signalIds.length > 1 ? 's' : ''}`, 'success');
        if (from) openThreadDetail(from);
        loadBoard();
    })
    .catch(() => _showToast('Could not move signals', 'error'));
}

// Drop on empty canvas: name a new thread for the dragged signals. `pos` is the
// board position to pin it at (Manual arrangement) or null.
function _dropSignalsAsNewThread(clientX, clientY, pos) {
    const signalIds = [..._dragSelectedSignals];
    if (!signalIds.length) return;
    const from = _dragFromThreadId;
    _showInlineInput(clientX, clientY, 'New thread name...', '', (title) => {
        if (!title) return;
        fetch('/api/signals/patterns', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title, signal_ids: signalIds })
        })
        .then(r => r.json())
        .then(data => {
            if (!data.ok) { _showToast(data.error || 'Could not create thread', 'error'); return; }
            const newThreadId = data.pattern_id || data.cluster_id || data.id;
            const steps = [];
            // Moving, not copying: take the signals off the thread they came from
            if (from) steps.push(fetch('/api/signals/reassign', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ signal_ids: signalIds, from_thread_id: from, to_thread_id: newThreadId })
            }));
            if (pos) steps.push(fetch('/api/board/positions', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ positions: [{ node_type: 'thread', node_id: newThreadId, x: pos.x, y: pos.y, pinned: true }] })
            }));
            Promise.all(steps).then(() => {
                _dragSelectedSignals.clear();
                _showToast(`Created "${title.substring(0, 40)}"`, 'success');
                if (from) openThreadDetail(from);
                loadBoard();
            });
        });
    });
}

const _narrativeThreadIds = {};  // narrative id -> {title, ids}, filled when its pane opens

function _highlightNarrativeThreads(narrativeId) {
    const n = _narrativeThreadIds[narrativeId];
    if (!n || !n.ids.length) return;
    _addBoardHighlight({ kind: 'keyword', label: n.title.substring(0, 25), icon: '📖',
        threadIds: new Set(n.ids), key: _hlKey('narrative', String(narrativeId)) });
}

function _showNarrativeInBoardPane(narrativeId) {
    _activeNarrativeId = narrativeId;
    const detailBody = _showDetailPane('Narrative Detail');
    detailBody.innerHTML = '<div style="text-align:center;padding:40px;color:var(--text-muted)">Loading narrative...</div>';

    fetch(`/api/narratives/${narrativeId}`)
        .then(r => r.json())
        .then(n => {
            if (n.error) { detailBody.innerHTML = `<div style="color:var(--red);padding:20px">${n.error}</div>`; return; }
            const ev = n.evidence || {};
            const sup = ev.supporting || 0, con = ev.contradicting || 0, neu = ev.neutral || 0;
            const total = sup + con + neu;
            const subClaims = n.sub_claims || [];
            const threads = n.threads || [];
            const queries = n.search_queries || [];

            _narrativeThreadIds[n.id] = { title: n.title, ids: threads.map(t => t.id) };
            detailBody.innerHTML = `
                <div style="padding:20px">
                    <h2 style="font-size:16px;font-weight:700;margin-bottom:8px">📖 ${escHtml(n.title)}</h2>
                    <div style="font-size:12px;color:var(--text-secondary);line-height:1.5;margin-bottom:12px;padding:10px;background:var(--bg-tertiary);border-radius:8px;border-left:3px solid var(--purple)">${escHtml(n.thesis)}</div>
                    ${n.reasoning ? `<div style="font-size:11px;color:var(--text-muted);margin-bottom:12px"><strong>Reasoning:</strong> ${escHtml(n.reasoning)}</div>` : ''}

                    ${total > 0 ? `<div style="margin-bottom:16px">
                        <div style="font-size:10px;font-weight:700;color:var(--text-muted);margin-bottom:4px">EVIDENCE</div>
                        <div style="display:flex;height:8px;border-radius:4px;overflow:hidden;background:var(--bg-tertiary);margin-bottom:4px">
                            ${sup > 0 ? `<div style="width:${sup/total*100}%;background:#22c55e"></div>` : ''}
                            ${neu > 0 ? `<div style="width:${neu/total*100}%;background:#6b7280"></div>` : ''}
                            ${con > 0 ? `<div style="width:${con/total*100}%;background:#ef4444"></div>` : ''}
                        </div>
                        <div style="display:flex;gap:12px;font-size:10px">
                            <span style="color:#22c55e">${sup} supporting</span>
                            <span style="color:#6b7280">${neu} neutral</span>
                            <span style="color:#ef4444">${con} contradicting</span>
                        </div>
                    </div>` : ''}

                    <div style="font-size:10px;font-weight:700;color:var(--text-muted);margin-bottom:6px">SUB-CLAIMS (${subClaims.length})</div>
                    ${subClaims.map((sc, i) => {
                        const thread = threads[i];
                        const sigCount = thread ? thread.signal_count || 0 : 0;
                        return `<div style="padding:8px 12px;background:var(--bg-tertiary);border-radius:8px;margin-bottom:6px;border-left:2px solid var(--purple)">
                            <div style="font-size:11px;font-weight:600;color:var(--text-primary)">${escHtml(sc.claim)}</div>
                            <div style="font-size:10px;color:var(--text-muted);margin-top:4px">${sigCount} signals ${thread ? `· <span style="color:var(--accent);cursor:pointer" onclick="openThreadDetail(${thread.id})">View thread →</span>` : ''}</div>
                        </div>`;
                    }).join('')}

                    <div style="display:flex;gap:8px;align-items:center;margin-top:16px">
                        <button onclick="runNarrativeSearch(${n.id})" id="narrative-search-btn" style="padding:6px 14px;background:var(--bg-tertiary);border:1px solid var(--accent);border-radius:6px;color:var(--accent);font-size:11px;font-weight:600;cursor:pointer;display:flex;align-items:center;gap:4px">🔍 Run Search</button>
                        <button onclick="_highlightNarrativeThreads(${n.id})" style="padding:6px 14px;background:var(--bg-tertiary);border:1px solid var(--border);border-radius:6px;color:var(--text-muted);font-size:11px;cursor:pointer">Highlight on board</button>
                        <button onclick="deleteNarrative(${n.id})" style="padding:6px 10px;background:none;border:1px solid var(--border);border-radius:6px;color:var(--text-muted);font-size:10px;cursor:pointer;margin-left:auto">Delete</button>
                    </div>
                    <div id="narrative-search-log" style="display:none;margin-top:12px;max-height:200px;overflow-y:auto;font-size:10px;background:var(--bg-primary);border:1px solid var(--border);border-radius:8px;padding:8px"></div>
                </div>`;
        });
}

function _boardLinkSelected(ids) {
    // Create thread_links between all pairs of selected nodes
    const pairs = [];
    for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
            pairs.push([ids[i], ids[j]]);
        }
    }
    Promise.all(pairs.map(([a, b]) =>
        fetch('/api/board/connect', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ source: a, target: b, label: '' })
        })
    )).then(() => {
        _showToast(`${pairs.length} connections created`, 'success');
        _boardSelectedIds.clear();
        loadBoard();
    });
}

function _boardMergeSelected(ids) {
    // Select the threads in the narrative selection set, then call merge
    _selectedThreadsForNarrative.clear();
    ids.forEach(id => _selectedThreadsForNarrative.add(id));
    _mergeThreads();
}

function _boardBulkDelete(ids) {
    _bulkDeleteThreads(ids);
}

function _findSimilarByEntities(threadId) {
    const thread = (_threadsCache || []).find(t => t.id === threadId);
    if (!thread) return;
    _openDiscoveryDrawer({ type: 'thread', threadId, title: thread.title, method: 'entities' });
    _fetchDiscoveryResults(_discoveryBreadcrumb[0]);
}

function _findSimilarByDomain(threadId) {
    const thread = (_threadsCache || []).find(t => t.id === threadId);
    if (!thread) return;
    _openDiscoveryDrawer({ type: 'thread', threadId, title: thread.title, method: 'domain' });
    _fetchDiscoveryResults(_discoveryBreadcrumb[0]);
}

function _findSimilarBySize(threadId) {
    const thread = (_threadsCache || []).find(t => t.id === threadId);
    if (!thread) return;
    _openDiscoveryDrawer({ type: 'thread', threadId, title: thread.title, method: 'size' });
    _fetchDiscoveryResults(_discoveryBreadcrumb[0]);
}

function _createNarrativeFromHypothesis(title, reasoning) {
    closeBrainstorm();
    document.getElementById('narrative-modal').style.display = 'flex';
    document.getElementById('narrative-thesis').value = title;
    document.getElementById('narrative-reasoning').value = reasoning;
    document.getElementById('narrative-thesis').focus();
}

function _boardBrainstorm() {
    const ids = [..._boardSelectedIds];
    if (ids.length < 2) return;
    _selectedThreadIds.clear();
    ids.forEach(id => _selectedThreadIds.add(id));
    openBrainstormMode();
}

function _boardCreateNarrative() {
    const ids = [..._boardSelectedIds];
    const threads = ids.map(id => (_boardData?.nodes || []).find(n => n.id === id)).filter(Boolean);
    const titles = threads.map(t => t.title).join('; ');
    document.getElementById('narrative-modal').style.display = 'flex';
    document.getElementById('narrative-thesis').value = '';
    document.getElementById('narrative-reasoning').value = 'Based on these threads: ' + titles;
    document.getElementById('narrative-thesis').focus();
    window._pendingNarrativeThreadIds = ids;
}

