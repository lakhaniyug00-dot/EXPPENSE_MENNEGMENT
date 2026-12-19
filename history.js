// ===== Deleted History Page Logic (Expense Management) =====
(function () {
    'use strict';

    let currentFilter = 'all';
    const syncChannel = (() => {
        try { return new BroadcastChannel('khata_sync'); }
        catch (e) { return { postMessage: () => { }, addEventListener: () => { } }; }
    })();

    function getAuthUser() {
        let u = (localStorage.getItem('auth_user') || '').trim().toLowerCase();
        if (!u || u === 'yug' || u === 'vipul') {
            u = 'valam';
            try {
                localStorage.setItem('auth_user', 'valam');
                localStorage.setItem('auth_user_name', 'Valam');
            } catch (e) { }
        }
        return u;
    }

    function getUserStorageKey(k) {
        const u = getAuthUser();
        if (!u || k.startsWith('auth_') || k.startsWith('app_') || k.startsWith('u:')) return k;
        return 'u:' + u + ':' + k;
    }

    async function storageGet(k) {
        const uk = getUserStorageKey(k);
        let val = localStorage.getItem(uk);
        if (val === null && getAuthUser() === 'valam') {
            val = localStorage.getItem(k);
            if (val !== null) localStorage.setItem(uk, val);
        }
        if (val !== null && val !== undefined) return val;
        if (window.AppAPI && typeof window.AppAPI.get === 'function') {
            try {
                const apiVal = await window.AppAPI.get(k);
                if (apiVal !== null && apiVal !== undefined) return apiVal;
            } catch (e) { }
        }
        return null;
    }

    async function storageSet(k, v) {
        const uk = getUserStorageKey(k);
        const strVal = typeof v === 'object' ? JSON.stringify(v) : String(v);
        try {
            localStorage.setItem(uk, strVal);
            if (getAuthUser() === 'valam') localStorage.setItem(k, strVal);
        } catch (e) { }
        if (window.AppAPI && typeof window.AppAPI.set === 'function') {
            try { await window.AppAPI.set(k, strVal); } catch (e) { }
        }
    }

    async function loadHistory() {
        if (window.AppAPI && typeof window.AppAPI.getHistory === 'function') {
            return await window.AppAPI.getHistory();
        }
        try {
            const raw = await storageGet('khata:deleted_history');
            const parsed = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : [];
            return Array.isArray(parsed) ? parsed : [];
        } catch (e) { return []; }
    }

    async function saveHistory(list) {
        if (window.AppAPI && typeof window.AppAPI.saveHistory === 'function') {
            return await window.AppAPI.saveHistory(list);
        }
        await storageSet('khata:deleted_history', JSON.stringify(list || []));
    }

    function escapeHtml(s) {
        return String(s || '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function rupee(n) {
        const num = Math.abs(Number(n) || 0);
        return '₹' + num.toLocaleString('en-IN');
    }

    function formatEntryDate(dStr) {
        if (!dStr) return '—';
        try {
            const parts = String(dStr).split('-');
            if (parts.length === 3) {
                const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
                if (!isNaN(d.getTime())) {
                    return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
                }
            }
        } catch (e) { }
        return dStr;
    }

    function formatDateTime(ts) {
        if (!ts) return '—';
        const d = new Date(ts);
        if (isNaN(d.getTime())) return String(ts);
        const date = d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
        const time = d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
        return `${date}, ${time}`;
    }

    function matchesSourceFilter(entry) {
        if (currentFilter === 'all') return true;
        const src = (entry.source || '').toLowerCase();
        if (currentFilter === 'rojmel') return src.startsWith('rojmel');
        if (currentFilter === 'khata') return src.startsWith('khata');
        if (currentFilter === 'master') return src === 'category' || src === 'master_subcat' || src === 'worker_account';
        if (currentFilter === 'pagar') return src.startsWith('pagar') || src.startsWith('pasarvano');
        return true;
    }

    // ---- Toast ----
    let toastTimer = null;
    function showToast(msg) {
        const t = document.getElementById('hist-toast');
        if (!t) return;
        t.textContent = msg;
        t.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
    }

    async function render() {
        let history = await loadHistory();
        const wrap = document.getElementById('hist-table-wrap');
        const countEl = document.getElementById('hist-count');
        const searchInput = document.getElementById('hist-search-input');
        const query = searchInput ? searchInput.value.toLowerCase().trim() : '';

        history = history.filter(matchesSourceFilter);

        if (query) {
            history = history.filter(entry => {
                const hay = [
                    entry.title,
                    entry.fromLabel,
                    entry.entryDate,
                    entry.note,
                    entry.category,
                    entry.subCategory,
                    entry.amount
                ].filter(Boolean).join(' ').toLowerCase();
                return hay.includes(query);
            });
        }

        if (countEl) {
            countEl.textContent = `${history.length} ${history.length === 1 ? 'entry' : 'entries'}`;
        }

        if (!wrap) return;
        if (history.length === 0) {
            wrap.innerHTML = `
                <div class="hist-empty">
                    <span>📭</span>
                    No deleted items yet.<br>Delete something from Rojmel, Khata, Master, or Pagar to see it here.
                </div>`;
            return;
        }

        let html = `
            <table class="hist-table">
                <thead>
                    <tr>
                        <th class="th-center">#</th>
                        <th>Name / Item</th>
                        <th>Amount</th>
                        <th>Entry Date</th>
                        <th>From</th>
                        <th>Deleted At</th>
                        <th class="th-center">Actions</th>
                    </tr>
                </thead>
                <tbody>`;

        history.forEach((entry, i) => {
            const metaParts = [];
            if (entry.category) metaParts.push(escapeHtml(entry.category));
            if (entry.subCategory) metaParts.push(escapeHtml(entry.subCategory));
            if (entry.note) metaParts.push(escapeHtml(entry.note));
            const subHtml = metaParts.length ? `<div class="td-sub">${metaParts.join(' · ')}</div>` : '';

            let amtHtml = '<span style="color:#bbb">—</span>';
            if (entry.amount !== undefined && entry.amount !== null && entry.amount !== '') {
                const amtType = entry.amountType || 'rate';
                const prefix = amtType === 'inc' ? '+ ' : (amtType === 'exp' ? '− ' : '');
                amtHtml = `<span class="td-amt ${amtType}">${prefix}${rupee(entry.amount)}</span>`;
            }

            html += `
                <tr id="row-${escapeHtml(entry.hid)}">
                    <td class="td-num">${i + 1}</td>
                    <td class="td-value">${escapeHtml(entry.title || '—')}${subHtml}</td>
                    <td>${amtHtml}</td>
                    <td class="td-date">${escapeHtml(formatEntryDate(entry.entryDate))}</td>
                    <td class="td-col">${escapeHtml(entry.fromLabel || '—')}</td>
                    <td class="td-deleted">${escapeHtml(formatDateTime(entry.deletedAt))}</td>
                    <td class="td-actions">
                        <button class="act-btn restore" data-hid="${escapeHtml(entry.hid)}">↩ Restore</button>
                        <button class="act-btn del" data-hid="${escapeHtml(entry.hid)}">✕ Delete</button>
                    </td>
                </tr>`;
        });

        html += `</tbody></table>`;
        wrap.innerHTML = html;

        wrap.querySelectorAll('.act-btn.restore').forEach(btn => {
            btn.addEventListener('click', () => restoreItem(btn.dataset.hid));
        });
        wrap.querySelectorAll('.act-btn.del').forEach(btn => {
            btn.addEventListener('click', () => deleteFromHistory(btn.dataset.hid));
        });
    }

    async function restoreItem(hid) {
        const history = await loadHistory();
        const idx = history.findIndex(e => e.hid === hid);
        if (idx === -1) return;
        const entry = history[idx];
        const p = entry.payload || {};

        // Untrack from tombstone sets so the restored item or name is not filtered out
        if (window.AppAPI) {
            if (p.item && p.item.id && typeof AppAPI.untrackDeletedId === 'function') {
                await AppAPI.untrackDeletedId(p.item.id);
            }
            if (entry.id && typeof AppAPI.untrackDeletedId === 'function') {
                await AppAPI.untrackDeletedId(entry.id);
            }
            const nameToUntrack = entry.title || (p && (p.name || p.category || p.master));
            if (nameToUntrack && typeof AppAPI.untrackDeletedName === 'function') {
                await AppAPI.untrackDeletedName(nameToUntrack);
            }
        }

        try {
            if (entry.source === 'rojmel_income' || entry.source === 'rojmel_expense') {
                const dateKey = p.dateKey || entry.entryDate;
                const key = 'khata:day:' + dateKey;
                const raw = await storageGet(key);
                const dayObj = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : { income: [], expense: [] };
                if (!Array.isArray(dayObj.income)) dayObj.income = [];
                if (!Array.isArray(dayObj.expense)) dayObj.expense = [];
                const targetArr = (entry.source === 'rojmel_income' || p.type === 'income') ? dayObj.income : dayObj.expense;
                if (p.item && !targetArr.some(x => x && x.id === p.item.id)) {
                    targetArr.push(p.item);
                }
                await storageSet(key, JSON.stringify(dayObj));
                try { syncChannel.postMessage({ type: 'day-updated', senderTab: window.TAB_ID }); } catch (e) { }
            }
            else if (entry.source === 'khata_entry') {
                // Restore daily items if present
                if (Array.isArray(p.dailyItems) && p.dailyItems.length > 0 && p.dateStr) {
                    const dayKey = 'khata:day:' + p.dateStr;
                    const raw = await storageGet(dayKey);
                    const dayObj = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : { income: [], expense: [] };
                    if (!Array.isArray(dayObj.income)) dayObj.income = [];
                    if (!Array.isArray(dayObj.expense)) dayObj.expense = [];
                    p.dailyItems.forEach(dItem => {
                        if (dItem.side === 'income' && !dayObj.income.some(x => x && x.id === dItem.item.id)) {
                            dayObj.income.push(dItem.item);
                        } else if (dItem.side === 'expense' && !dayObj.expense.some(x => x && x.id === dItem.item.id)) {
                            dayObj.expense.push(dItem.item);
                        }
                    });
                    await storageSet(dayKey, JSON.stringify(dayObj));
                }
                // Restore manual item if present
                if (p.manualItem && p.accId) {
                    const accKey = 'khata:acc:' + p.accId;
                    const rawAcc = await storageGet(accKey);
                    const entries = rawAcc ? (typeof rawAcc === 'string' ? JSON.parse(rawAcc) : rawAcc) : [];
                    if (!entries.some(x => x && x.id === p.manualItem.id)) {
                        entries.push(p.manualItem);
                        await storageSet(accKey, JSON.stringify(entries));
                    }
                }
                try { syncChannel.postMessage({ type: 'day-updated', senderTab: window.TAB_ID }); } catch (e) { }
            }
            else if (entry.source === 'category') {
                const raw = await storageGet('khata:categories');
                const cats = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : [];
                if (p.category && !cats.includes(p.category)) {
                    cats.push(p.category);
                    await storageSet('khata:categories', JSON.stringify(cats));
                }
                try { syncChannel.postMessage({ type: 'day-updated', senderTab: window.TAB_ID }); } catch (e) { }
            }
            else if (entry.source === 'master_subcat') {
                const raw = await storageGet('khata:masters');
                const list = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : [];
                if (p.master && !list.includes(p.master)) {
                    list.push(p.master);
                    await storageSet('khata:masters', JSON.stringify(list));
                }
                try { syncChannel.postMessage({ type: 'day-updated', senderTab: window.TAB_ID }); } catch (e) { }
            }
            else if (entry.source === 'worker_account' || entry.source === 'worker_account_year') {
                const ySuffix = p.yearId ? `_${p.yearId}` : '';
                const wKey = (ySuffix && (entry.source === 'worker_account_year' || (await storageGet(`khata:workers${ySuffix}`)) !== null)) ? `khata:workers${ySuffix}` : 'khata:workers';
                const mKey = (ySuffix && (entry.source === 'worker_account_year' || (await storageGet(`khata:master_entries${ySuffix}`)) !== null)) ? `khata:master_entries${ySuffix}` : 'khata:master_entries';
                const aKey = (ySuffix && (entry.source === 'worker_account_year' || (await storageGet(`khata:accounts${ySuffix}`)) !== null)) ? `khata:accounts${ySuffix}` : 'khata:accounts';
                if (p.workerName) {
                    const rawW = await storageGet(wKey);
                    const workers = rawW ? (typeof rawW === 'string' ? JSON.parse(rawW) : rawW) : [];
                    if (!workers.some(w => w && w.toLowerCase() === p.workerName.toLowerCase())) {
                        workers.push(p.workerName);
                        await storageSet(wKey, JSON.stringify(workers));
                    }
                }
                if (Array.isArray(p.masterEntries) && p.masterEntries.length) {
                    const rawM = await storageGet(mKey);
                    const mList = rawM ? (typeof rawM === 'string' ? JSON.parse(rawM) : rawM) : [];
                    p.masterEntries.forEach(me => {
                        if (!mList.some(x => x && x.id === me.id)) mList.push(me);
                    });
                    await storageSet(mKey, JSON.stringify(mList));
                }
                if (Array.isArray(p.accounts) && p.accounts.length) {
                    const rawA = await storageGet(aKey);
                    const aList = rawA ? (typeof rawA === 'string' ? JSON.parse(rawA) : rawA) : [];
                    p.accounts.forEach(acc => {
                        if (!aList.some(x => x && x.id === acc.id)) aList.push(acc);
                    });
                    await storageSet(aKey, JSON.stringify(aList));
                }
                if (p.accBuckets && typeof p.accBuckets === 'object') {
                    for (const k of Object.keys(p.accBuckets)) {
                        const rawB = await storageGet(k);
                        const existing = rawB ? (typeof rawB === 'string' ? JSON.parse(rawB) : rawB) : [];
                        const toAdd = Array.isArray(p.accBuckets[k]) ? p.accBuckets[k] : [];
                        toAdd.forEach(it => {
                            if (!existing.some(x => x && x.id === it.id)) existing.push(it);
                        });
                        await storageSet(k, JSON.stringify(existing));
                    }
                }
                if (p.dayEntries && typeof p.dayEntries === 'object') {
                    for (const dayKey of Object.keys(p.dayEntries)) {
                        const rawD = await storageGet(dayKey);
                        const dayObj = rawD ? (typeof rawD === 'string' ? JSON.parse(rawD) : rawD) : { income: [], expense: [] };
                        if (!Array.isArray(dayObj.income)) dayObj.income = [];
                        if (!Array.isArray(dayObj.expense)) dayObj.expense = [];
                        const snap = p.dayEntries[dayKey];
                        (snap.income || []).forEach(it => {
                            if (!dayObj.income.some(x => x && x.id === it.id)) dayObj.income.push(it);
                        });
                        (snap.expense || []).forEach(it => {
                            if (!dayObj.expense.some(x => x && x.id === it.id)) dayObj.expense.push(it);
                        });
                        await storageSet(dayKey, JSON.stringify(dayObj));
                    }
                }
                try { syncChannel.postMessage({ type: 'day-updated', senderTab: window.TAB_ID }); } catch (e) { }
            }
            else if (entry.source === 'pagar_rate') {
                const pagarKey = p.pagarKey || 'khata_pagar_data';
                const rawP = await storageGet(pagarKey);
                if (rawP) {
                    const pagarData = typeof rawP === 'string' ? JSON.parse(rawP) : rawP;
                    if (!Array.isArray(pagarData.ratesData)) pagarData.ratesData = [];
                    if (p.item) {
                        const pos = (typeof p.idx === 'number' && p.idx >= 0 && p.idx <= pagarData.ratesData.length) ? p.idx : pagarData.ratesData.length;
                        pagarData.ratesData.splice(pos, 0, p.item);
                        await storageSet(pagarKey, JSON.stringify(pagarData));
                        if (pagarKey !== 'khata_pagar_data') {
                            await storageSet('khata_pagar_data', JSON.stringify(pagarData));
                        }
                    }
                }
                try { syncChannel.postMessage({ type: 'day-updated', senderTab: window.TAB_ID }); } catch (e) { }
            }
            else if (entry.source && entry.source.startsWith('pasarvano_')) {
                const rawPh = await storageGet('khata:pasarvano_hisab');
                if (rawPh) {
                    const ph = typeof rawPh === 'string' ? JSON.parse(rawPh) : rawPh;
                    if (entry.source === 'pasarvano_row' && ph.sheets && ph.sheets[p.sheetIdx]) {
                        ph.sheets[p.sheetIdx].rows.splice(p.idx || 0, 0, p.item);
                    } else if (entry.source === 'pasarvano_upad' && ph.sheets && ph.sheets[p.sheetIdx]) {
                        ph.sheets[p.sheetIdx].upad.splice(p.idx || 0, 0, p.item);
                    } else if (entry.source === 'pasarvano_rate' && Array.isArray(ph.rates)) {
                        ph.rates.splice(p.idx || 0, 0, p.item);
                    } else if (entry.source === 'pasarvano_sheet' && Array.isArray(ph.sheets)) {
                        ph.sheets.splice(p.idx || 0, 0, p.item);
                    }
                    await storageSet('khata:pasarvano_hisab', JSON.stringify(ph));
                }
                try { syncChannel.postMessage({ type: 'day-updated', senderTab: window.TAB_ID }); } catch (e) { }
            }
            else if (entry.source === 'accounting_year') {
                const yr = p.yearRecord || p.raw;
                if (yr && yr.id) {
                    const raw = await storageGet('khata:years_records_list');
                    let list = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : [];
                    if (!Array.isArray(list)) list = [];
                    if (!list.some(y => y.id === yr.id)) {
                        list.push(yr);
                        list.sort((a, b) => (a.startDate || '').localeCompare(b.startDate || ''));
                        await storageSet('khata:years_records_list', JSON.stringify(list));
                    }
                }
                try { syncChannel.postMessage({ type: 'year-changed', senderTab: window.TAB_ID }); } catch (e) { }
            }

            history.splice(idx, 1);
            await saveHistory(history);
            showToast(`✅ "${entry.title || 'Entry'}" restored!`);
            await render();
        } catch (err) {
            console.error('[History Restore Error]', err);
            showToast('⚠️ Could not restore entry.');
        }
    }

    async function deleteFromHistory(hid) {
        const history = await loadHistory();
        const idx = history.findIndex(e => e.hid === hid);
        if (idx === -1) return;
        const entry = history[idx];
        history.splice(idx, 1);
        await saveHistory(history);
        showToast(`🗑 "${entry.title || 'Entry'}" removed from history.`);
        await render();
    }

    async function initHistory() {
        if (window.AppAPI && typeof window.AppAPI.ready === 'function') {
            try { await window.AppAPI.ready(); } catch (e) { }
        }

        const clearBtn = document.getElementById('clear-all-btn');
        if (clearBtn) {
            clearBtn.addEventListener('click', async () => {
                const history = await loadHistory();
                if (history.length === 0) { showToast('History is already empty!'); return; }
                if (!confirm(`Clear all ${history.length} history entries permanently?`)) return;
                await saveHistory([]);
                showToast('🗑 All history cleared.');
                await render();
            });
        }

        const searchEl = document.getElementById('hist-search-input');
        if (searchEl) {
            searchEl.addEventListener('input', () => render());
        }

        document.querySelectorAll('#hist-source-filters .filter-pill').forEach(btn => {
            btn.addEventListener('click', () => {
                document.querySelectorAll('#hist-source-filters .filter-pill').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                currentFilter = btn.dataset.filter || 'all';
                render();
            });
        });

        syncChannel.addEventListener('message', (ev) => {
            if (!ev.data) return;
            if (ev.data.senderTab && window.TAB_ID && ev.data.senderTab === window.TAB_ID) return;
            if (ev.data.type === 'user-switched') {
                location.reload();
                return;
            }
            if (ev.data.type === 'history-updated' || ev.data.type === 'day-updated') {
                render();
            }
        });

        if (window.AppAPI && typeof window.AppAPI.onSync === 'function') {
            window.AppAPI.onSync(() => render());
        }

        await render();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initHistory);
    } else {
        initHistory();
    }
})();
