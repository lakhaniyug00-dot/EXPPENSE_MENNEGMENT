/**
 * AppAPI - Cloud Synchronization & 1-Click Multi-Account Engine
 * Features:
 *  - 1-Click Multi-Account switcher with instant isolated cloud sync
 *  - Premium avatar chip widget matching exact [V] Valam design from pipeline app
 *  - Real-time MongoDB Atlas & Fallback Cloud Synchronization
 *  - Zero password roadblock for seamless daily bookkeeping
 */
(function (window) {
    'use strict';

    // Base API URL with intelligent multi-device discovery
    let API_BASE = (() => {
        const saved = (localStorage.getItem('app_server_url') || '').trim().replace(/\/+$/, '');
        if (saved) return saved;

        const loc = window.location;
        if (loc.port === '5000' || (!loc.port && loc.hostname && loc.protocol.startsWith('http') && !loc.hostname.includes('localhost') && !loc.hostname.includes('127.0.0.1'))) {
            return '';
        }
        if (loc.protocol === 'file:') {
            return 'http://localhost:5000';
        }
        if (loc.hostname) {
            return loc.protocol + '//' + loc.hostname + ':5000';
        }
        return 'http://localhost:5000';
    })();

    const TOKEN_KEY = 'auth_token';
    const USER_KEY = 'auth_user';
    const USER_NAME_KEY = 'auth_user_name';
    const ACCOUNTS_KEY = 'app_accounts';
    const DEVICE_ID_KEY = 'expense_device_id';

    const AVATAR_COLORS = ['#0F172A', '#D97706', '#2563EB', '#7C3AED', '#059669', '#DB2777', '#DC2626', '#0891B2'];

    // Generate or retrieve persistent unique device ID
    let deviceId = localStorage.getItem(DEVICE_ID_KEY);
    if (!deviceId) {
        deviceId = 'dev_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
        try { localStorage.setItem(DEVICE_ID_KEY, deviceId); } catch (e) { }
    }

    const TAB_ID = 'tab_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
    window.TAB_ID = TAB_ID;
    const recentLocalWrites = new Map();

    let isBackendActive = false;
    let isDbConnected = false;
    let isConfigured = false;
    let isSyncing = false;
    let lastSyncTime = null;
    let syncInterval = null;
    let manageMode = false;

    const syncListeners = [];
    const pendingSaveQueue = {}; // key -> { val, inFlight: boolean }
    let initPromiseResolve = null;
    const initPromise = new Promise(resolve => {
        initPromiseResolve = resolve;
    });

    async function processSaveQueue(u, key) {
        if (!isBackendActive || !isDbConnected || !u) return;
        const item = pendingSaveQueue[key];
        if (!item || item.inFlight) return;
        item.inFlight = true;
        const valToSend = item.val;
        try {
            const res = await fetch(API_BASE + '/api/data/' + encodeURIComponent(u) + '/' + encodeURIComponent(key), {
                method: 'POST',
                headers: getHeaders(),
                body: JSON.stringify({ value: valToSend })
            });
            if (res.ok) {
                const data = await res.json().catch(() => ({}));
                if (data && data.serverTime) lastSyncTime = data.serverTime;
            }
        } catch (e) {
        } finally {
            if (pendingSaveQueue[key]) {
                pendingSaveQueue[key].inFlight = false;
                if (pendingSaveQueue[key].val !== valToSend) {
                    processSaveQueue(u, key);
                } else {
                    delete pendingSaveQueue[key];
                }
            }
        }
    }

    function capitalize(s) {
        if (!s) return '';
        return s.charAt(0).toUpperCase() + s.slice(1);
    }

    function escapeHtml(s) {
        return String(s || '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function getAuthToken() {
        return localStorage.getItem(TOKEN_KEY) || '';
    }

    function getActiveUser() {
        let u = (localStorage.getItem(USER_KEY) || '').trim().toLowerCase();
        if (!u || u === 'yug' || u === 'vipul') {
            u = 'valam';
            localStorage.setItem(USER_KEY, 'valam');
            localStorage.setItem(USER_NAME_KEY, 'Valam');
        }
        return u;
    }

    function getHeaders(extraHeaders) {
        const headers = { 'Content-Type': 'application/json' };
        const token = getAuthToken();
        if (token) headers['Authorization'] = 'Bearer ' + token;
        const u = getActiveUser();
        if (u) headers['X-Auth-User'] = u;
        return Object.assign(headers, extraHeaders || {});
    }

    // Floating notification toast
    function showNotificationToast(msg, isError = false) {
        let toast = document.getElementById('pipeline-toast');
        if (!toast) {
            toast = document.createElement('div');
            toast.id = 'pipeline-toast';
            toast.style.cssText = 'position:fixed; bottom:24px; right:24px; background:#0F172A; color:#fff; padding:12px 20px; border-radius:12px; font-family:"Inter", -apple-system, sans-serif; font-size:14.5px; font-weight:600; box-shadow:0 10px 25px rgba(0,0,0,0.25); z-index:999999; display:none; transition:all 0.25s ease; border:1px solid rgba(255,255,255,0.15);';
            document.body.appendChild(toast);
        }
        toast.style.background = isError ? '#b3261e' : '#0F172A';
        toast.textContent = msg;
        toast.style.display = 'block';
        toast.style.opacity = '1';
        toast.style.transform = 'translateY(0)';
        clearTimeout(toast._timer);
        toast._timer = setTimeout(() => {
            toast.style.opacity = '0';
            toast.style.transform = 'translateY(10px)';
            setTimeout(() => toast.style.display = 'none', 250);
        }, 3000);
    }

    const AppAPI = {
        API_BASE: API_BASE,

        isAvailable: function () {
            return isBackendActive && isDbConnected;
        },

        getDbStatus: function () {
            return {
                server: isBackendActive,
                database: isDbConnected,
                configured: isConfigured
            };
        },

        ready: function () {
            return initPromise;
        },

        onSync: function (callback) {
            if (typeof callback === 'function') {
                syncListeners.push(callback);
            }
        },

        notifySyncListeners: function (changedKeys) {
            syncListeners.forEach(fn => {
                try { fn(changedKeys); } catch (e) { console.error('[Sync Listener Error]', e); }
            });
        },

        // Update status pill badge across headers
        updateStatusBadge: function (status, customText) {
            const isVercelHost = window.location.hostname.includes('vercel.app');
            const badges = document.querySelectorAll('#cloud-sync-badge, .cloud-sync-badge, #backendStatusBadge');
            badges.forEach(b => {
                let dotColor = '#10b981';
                let bg = '#f0fdf4';
                let border = '#bbf7d0';
                let textColor = '#15803d';
                let defaultSynced = isVercelHost ? '📊 Download Excel (.xlsx)' : '📊 Excel Saved: C:\\Expense_Data';
                let text = customText || defaultSynced;

                if (status === 'syncing') {
                    dotColor = '#3b82f6';
                    bg = '#eff6ff';
                    border = '#bfdbfe';
                    textColor = '#1d4ed8';
                    text = customText || 'Preparing Excel...';
                } else if (status === 'synced' || (isBackendActive && isDbConnected)) {
                    dotColor = '#10b981';
                    bg = '#f0fdf4';
                    border = '#bbf7d0';
                    textColor = '#15803d';
                    text = customText || defaultSynced;
                } else if (status === 'offline' || !isBackendActive || !isDbConnected) {
                    dotColor = '#f59e0b';
                    bg = 'rgba(245, 158, 11, 0.1)';
                    border = '#fcd34d';
                    textColor = '#92400e';
                    text = customText || (isVercelHost ? '📊 Download Excel (Offline)' : 'Offline (Local Only)');
                }

                b.style.background = bg;
                b.style.borderColor = border;
                b.style.color = textColor;
                b.style.padding = '6px 14px';
                b.style.borderRadius = '999px';
                b.style.display = 'inline-flex';
                b.style.alignItems = 'center';
                b.style.fontFamily = "'Inter', -apple-system, sans-serif";
                b.style.fontSize = '13.5px';
                b.style.fontWeight = '600';
                b.style.cursor = 'pointer';
                b.title = isVercelHost ? 'Click to download Excel spreadsheet (.xlsx)' : 'Click to open Excel / folder (C:\\Expense_Data)';
                b.onclick = () => window.AppAPI && AppAPI.handleExcelClick();
                b.innerHTML = '<span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:' + dotColor + '; margin-right:7px; ' + (status === 'syncing' ? 'animation: livePulse 1s infinite;' : '') + '"></span><span>' + text + '</span>';
            });
        },

        // ── 1-CLICK MULTI-ACCOUNT MANAGEMENT ──
        loadAccounts: async function () {
            let accounts = [];
            // 1. Try remote
            if (isBackendActive) {
                try {
                    const res = await fetch(API_BASE + '/api/auth/accounts', { headers: getHeaders() });
                    if (res.ok) {
                        const data = await res.json();
                        if (data && data.success && Array.isArray(data.accounts)) {
                            accounts = data.accounts;
                        }
                    }
                } catch (e) { }

                if (!accounts.length) {
                    try {
                        const res = await fetch(API_BASE + '/api/accounts', { headers: getHeaders() });
                        if (res.ok) {
                            const data = await res.json();
                            if (data && data.success && Array.isArray(data.accounts)) {
                                accounts = data.accounts;
                            }
                        }
                    } catch (e) { }
                }
            }

            // 2. Read local
            let local = [];
            try {
                const raw = localStorage.getItem(ACCOUNTS_KEY);
                if (raw) local = JSON.parse(raw);
            } catch (e) { }
            if (!Array.isArray(local)) local = [];

            // Merge
            const merged = [...accounts];
            local.forEach(l => {
                const uname = (l.username || '').toLowerCase();
                if (uname && !merged.some(m => (m.username || '').toLowerCase() === uname)) {
                    merged.push(l);
                }
            });

            // Ensure Valam always exists
            if (!merged.some(a => (a.username || '').toLowerCase() === 'valam')) {
                merged.unshift({ username: 'valam' });
            }

            try { localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(merged)); } catch (e) { }
            return merged;
        },

        // Instant 1-click select account without passwords
        selectAccount: async function (rawUname, notifyToast = true) {
            const username = (rawUname || '').trim();
            if (!username) return;

            this.updateStatusBadge('syncing', 'Switching to ' + capitalize(username) + '...');

            try {
                const res = await fetch(API_BASE + '/api/auth/select', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username: username })
                });

                if (res.ok) {
                    const data = await res.json();
                    if (data && data.success) {
                        if (data.token) localStorage.setItem(TOKEN_KEY, data.token);
                        const userUname = (data.user && data.user.username) ? data.user.username : username.toLowerCase();
                        const dispName = (data.user && data.user.displayName) ? data.user.displayName : capitalize(username);
                        localStorage.setItem(USER_KEY, userUname);
                        localStorage.setItem(USER_NAME_KEY, dispName);

                        // Save to accounts list
                        const list = await this.loadAccounts();
                        if (!list.some(a => (a.username || '').toLowerCase() === userUname)) {
                            list.push({ username: userUname });
                            localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(list));
                        }

                        this.updateUi();
                        if (notifyToast) showNotificationToast('⚡ Switched to account: ' + dispName);

                        // Sync cloud data for this newly selected user
                        await this.syncUserDataFromBackend();
                        this.updateStatusBadge('synced', 'Cloud Synced');

                        // Broadcast to other tabs & notify listeners
                        try {
                            const bc = new BroadcastChannel('khata_sync');
                            bc.postMessage({ type: 'user-switched', user: userUname });
                        } catch (e) { }

                        // Trigger smooth view refresh
                        setTimeout(() => {
                            window.location.reload();
                        }, 400);

                        return data;
                    }
                }
            } catch (err) {
                console.warn('[AppAPI] Server account switch fallback to local mode:', err.message);
            }

            // Local fallback if offline
            const clean = username.toLowerCase();
            const disp = capitalize(username);
            localStorage.setItem(USER_KEY, clean);
            localStorage.setItem(USER_NAME_KEY, disp);

            const list = await this.loadAccounts();
            if (!list.some(a => (a.username || '').toLowerCase() === clean)) {
                list.push({ username: clean });
                localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(list));
            }

            this.updateUi();
            this.updateStatusBadge('offline', 'Local Profile: ' + disp);
            if (notifyToast) showNotificationToast('⚡ Switched to ' + disp + ' (Local)');

            setTimeout(() => {
                window.location.reload();
            }, 400);
        },

        deleteAccount: async function (username) {
            const lower = (username || '').trim().toLowerCase();
            if (lower === 'valam') {
                showNotificationToast('Default account "Valam" cannot be deleted.', true);
                return;
            }

            if (isBackendActive) {
                try {
                    await fetch(API_BASE + '/api/auth/accounts/' + encodeURIComponent(lower), {
                        method: 'DELETE',
                        headers: getHeaders()
                    });
                } catch (e) { }
            }

            let accounts = await this.loadAccounts();
            accounts = accounts.filter(a => (a.username || '').toLowerCase() !== lower);
            localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts));

            // Clean local keys for deleted user
            const prefix = `u:${lower}:`;
            const toRemove = [];
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && k.startsWith(prefix)) toRemove.push(k);
            }
            toRemove.forEach(k => localStorage.removeItem(k));

            showNotificationToast('Account "' + capitalize(lower) + '" deleted.');

            // If current user was deleted, switch to Valam
            if (getActiveUser() === lower) {
                await this.selectAccount('valam', false);
            }
        },

        forceSync: async function () {
            showNotificationToast('🔄 Syncing with cloud...');
            this.updateStatusBadge('syncing', 'Syncing...');
            await this.syncUserDataFromBackend();
            this.updateStatusBadge('synced', 'Cloud Synced');
            showNotificationToast('✅ Cloud sync complete!');
        },

        // Legacy compatibility
        login: async function (username) { return this.selectAccount(username); },
        register: async function (username) { return this.selectAccount(username); },
        logout: function () { openAccountModal(); },
        saveAccount: async function (username) {
            const accounts = await this.loadAccounts();
            const u = (username || '').toLowerCase();
            if (u && !accounts.some(a => (a.username || '').toLowerCase() === u)) {
                accounts.push({ username: u });
                localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(accounts));
            }
        },

        // ── USER DATA CRUD ──
        get: async function (key) {
            const u = getActiveUser();
            const prefix = `u:${u}:`;
            const cached = localStorage.getItem(prefix + key);
            if (cached !== null && cached !== undefined) return cached;

            if (!isBackendActive || !u) return null;
            try {
                const res = await fetch(API_BASE + '/api/data/' + encodeURIComponent(u) + '/' + encodeURIComponent(key), {
                    headers: getHeaders()
                });
                if (res.ok) {
                    const data = await res.json();
                    if (data.success && data.value !== null && data.value !== undefined) {
                        const strVal = typeof data.value === 'object' ? JSON.stringify(data.value) : String(data.value);
                        localStorage.setItem(prefix + key, strVal);
                        return strVal;
                    }
                }
            } catch (e) { }
            return null;
        },

        set: async function (key, value) {
            const u = getActiveUser();
            if (!u) return;

            const prefix = `u:${u}:`;
            recentLocalWrites.set(key, Date.now());
            const strVal = typeof value === 'object' ? JSON.stringify(value) : String(value);
            localStorage.setItem(prefix + key, strVal);
            if (u === 'valam') {
                localStorage.setItem(key, strVal);
            }

            // Immediately broadcast to other tabs on this machine
            try {
                const bc = new BroadcastChannel('khata_sync');
                bc.postMessage({ type: 'day-updated', key: key, senderTab: TAB_ID });
            } catch (e) { }

            if (!isBackendActive || !isDbConnected) return;

            let parsedVal = value;
            if (typeof value === 'string') {
                try { parsedVal = JSON.parse(value); } catch (e) { parsedVal = value; }
            }

            if (!pendingSaveQueue[key]) {
                pendingSaveQueue[key] = { val: parsedVal, inFlight: false };
            } else {
                pendingSaveQueue[key].val = parsedVal;
            }

            processSaveQueue(u, key);
        },

        remove: async function (key) {
            const u = getActiveUser();
            if (!u) return;

            const prefix = `u:${u}:`;
            localStorage.removeItem(prefix + key);

            if (!isBackendActive || !isDbConnected) return;
            try {
                await fetch(API_BASE + '/api/data/' + encodeURIComponent(u) + '/' + encodeURIComponent(key), {
                    method: 'DELETE',
                    headers: getHeaders()
                });
            } catch (e) { }
        },

        getAllKeys: async function () {
            const u = getActiveUser();
            const prefix = `u:${u}:`;
            const keySet = new Set();

            for (let i = 0; i < localStorage.length; i++) {
                const lk = localStorage.key(i);
                if (lk) {
                    if (lk.startsWith(prefix)) {
                        keySet.add(lk.slice(prefix.length));
                    } else if (u === 'valam' && (lk.startsWith('khata:') || lk.startsWith('accounting_') || lk.startsWith('khata_pagar_data'))) {
                        keySet.add(lk);
                    }
                }
            }

            if (isBackendActive && isDbConnected && u) {
                try {
                    const res = await fetch(API_BASE + '/api/data/' + encodeURIComponent(u) + '/keys', {
                        headers: getHeaders()
                    });
                    if (res.ok) {
                        const json = await res.json();
                        if (json.success && Array.isArray(json.keys)) {
                            json.keys.forEach(k => keySet.add(k));
                        }
                    }
                } catch (e) { }
            }

            return Array.from(keySet);
        },

        // Smart non-destructive bidirectional merge: ensures local entries are never wiped by older remote data
        smartMergeValue: function (key, localVal, remoteVal) {
            if (localVal === null || localVal === undefined || localVal === '') return remoteVal;
            if (remoteVal === null || remoteVal === undefined || remoteVal === '') return localVal;

            let lParsed = localVal;
            if (typeof localVal === 'string') {
                try { lParsed = JSON.parse(localVal); } catch (e) { lParsed = localVal; }
            }
            let rParsed = remoteVal;
            if (typeof remoteVal === 'string') {
                try { rParsed = JSON.parse(remoteVal); } catch (e) { rParsed = remoteVal; }
            }

            // String arrays (e.g. workers, categories, masters)
            if (Array.isArray(lParsed) && Array.isArray(rParsed)) {
                if (key.includes('workers') || key.includes('categories') || key.includes('masters')) {
                    const set = new Set();
                    [...rParsed, ...lParsed].forEach(item => {
                        if (typeof item === 'string' && item.trim()) set.add(item.trim());
                    });
                    return Array.from(set);
                }
                // Array of objects with name or id (e.g. master_entries, accounts, khata:acc:*)
                if (key.includes('master_entries') || key.includes('accounts') || key.startsWith('khata:acc:')) {
                    const map = new Map();
                    rParsed.forEach(item => {
                        if (!item) return;
                        const k = (item.id || item.name || '').trim().toLowerCase();
                        if (k) map.set(k, item);
                    });
                    lParsed.forEach(item => {
                        if (!item) return;
                        const k = (item.name || item.id || '').trim().toLowerCase();
                        if (k) {
                            const prev = map.get(k) || {};
                            map.set(k, { ...prev, ...item });
                        }
                    });
                    return Array.from(map.values());
                }
                // Other generic arrays
                const seen = new Set();
                const merged = [];
                [...rParsed, ...lParsed].forEach(item => {
                    const idStr = (item && typeof item === 'object') ? (item.id || item.name || JSON.stringify(item)) : String(item);
                    if (!seen.has(idStr)) {
                        seen.add(idStr);
                        merged.push(item);
                    }
                });
                return merged;
            }

            // Day data (income and expense entries)
            if (key.startsWith('khata:day:') && typeof lParsed === 'object' && typeof rParsed === 'object') {
                const mergeItems = (remoteArr, localArr) => {
                    const map = new Map();
                    (remoteArr || []).forEach(e => { if (e && e.id) map.set(e.id, e); });
                    (localArr || []).forEach(e => {
                        if (!e) return;
                        if (e.id && map.has(e.id)) {
                            map.set(e.id, { ...map.get(e.id), ...e });
                        } else if (e.id) {
                            map.set(e.id, e);
                        } else {
                            map.set(Math.random(), e);
                        }
                    });
                    return Array.from(map.values());
                };
                return {
                    income: mergeItems(rParsed.income, lParsed.income),
                    expense: mergeItems(rParsed.expense, lParsed.expense)
                };
            }

            // Pagar payroll slips
            if (key.startsWith('khata_pagar_data') && typeof lParsed === 'object' && typeof rParsed === 'object') {
                const mergeSlips = (rSlips, lSlips) => {
                    const list = [];
                    const count = Math.max((rSlips || []).length, (lSlips || []).length, 36);
                    for (let i = 0; i < count; i++) {
                        const r = (rSlips && rSlips[i]) ? rSlips[i] : null;
                        const l = (lSlips && lSlips[i]) ? lSlips[i] : null;
                        if (l && l.name && !l.name.startsWith('Operator #') && !l.name.startsWith('Fix Worker #')) {
                            list.push(l);
                        } else if (r && r.name && !r.name.startsWith('Operator #') && !r.name.startsWith('Fix Worker #')) {
                            list.push(r);
                        } else {
                            list.push(l || r || { slipNo: i + 1, name: '', duties: [], upad: [] });
                        }
                    }
                    return list;
                };

                return {
                    globalCompanyName: lParsed.globalCompanyName || rParsed.globalCompanyName || 'TAPU FAB',
                    ratesData: (lParsed.ratesData && lParsed.ratesData.length) ? lParsed.ratesData : (rParsed.ratesData || []),
                    opSlipsData: mergeSlips(rParsed.opSlipsData, lParsed.opSlipsData),
                    fixSlipsData: mergeSlips(rParsed.fixSlipsData, lParsed.fixSlipsData),
                    opWorkerDuties: { ...(rParsed.opWorkerDuties || {}), ...(lParsed.opWorkerDuties || {}) },
                    fixWorkerDuties: { ...(rParsed.fixWorkerDuties || {}), ...(lParsed.fixWorkerDuties || {}) }
                };
            }

            if (typeof lParsed === 'object' && lParsed !== null) {
                return { ...(rParsed || {}), ...lParsed };
            }

            return (localVal !== null && localVal !== undefined && String(localVal).trim() !== '') ? localVal : remoteVal;
        },

        // Full cloud sync: smart merge between local cache and cloud data
        syncUserDataFromBackend: async function () {
            const u = getActiveUser();
            if (!isBackendActive || !isDbConnected || !u) return;

            try {
                const res = await fetch(API_BASE + '/api/data/' + encodeURIComponent(u), {
                    headers: getHeaders()
                });
                if (res.ok) {
                    const data = await res.json();
                    if (data.success && data.data) {
                        const prefix = `u:${u}:`;
                        const remoteData = data.data;
                        const payloadToPush = {};

                        // 1. Process all remote keys with smart merge against local
                        Object.keys(remoteData).forEach(k => {
                            const rVal = remoteData[k];
                            const localRaw = localStorage.getItem(prefix + k) || (u === 'valam' ? localStorage.getItem(k) : null);

                            let finalVal = rVal;
                            if (localRaw !== null && localRaw !== undefined) {
                                finalVal = this.smartMergeValue(k, localRaw, rVal);
                            }

                            const strVal = typeof finalVal === 'object' ? JSON.stringify(finalVal) : String(finalVal);
                            localStorage.setItem(prefix + k, strVal);
                            if (u === 'valam') {
                                localStorage.setItem(k, strVal);
                            }

                            // If local had additions that need saving back to cloud
                            const rStr = typeof rVal === 'object' ? JSON.stringify(rVal) : String(rVal);
                            if (strVal !== rStr) {
                                payloadToPush[k] = finalVal;
                            }
                        });

                        // 2. Preserve & push any local keys that were NOT in remoteData
                        for (let i = 0; i < localStorage.length; i++) {
                            const lk = localStorage.key(i);
                            if (lk && lk.startsWith(prefix)) {
                                const bareKey = lk.slice(prefix.length);
                                if (!(bareKey in remoteData)) {
                                    const rawVal = localStorage.getItem(lk);
                                    try {
                                        payloadToPush[bareKey] = JSON.parse(rawVal);
                                    } catch (e) {
                                        payloadToPush[bareKey] = rawVal;
                                    }
                                }
                            }
                        }

                        // Also check unprefixed legacy keys for Valam
                        if (u === 'valam') {
                            for (let i = 0; i < localStorage.length; i++) {
                                const lk = localStorage.key(i);
                                if (lk && (lk.startsWith('khata:') || lk.startsWith('accounting_') || lk.startsWith('active_') || lk.startsWith('global_company_name') || lk.startsWith('khata_pagar_data'))) {
                                    if (!(lk in remoteData)) {
                                        const rawVal = localStorage.getItem(lk);
                                        try { payloadToPush[lk] = JSON.parse(rawVal); } catch (e) { payloadToPush[lk] = rawVal; }
                                    }
                                }
                            }
                        }

                        // Push merged changes to backend
                        if (Object.keys(payloadToPush).length > 0) {
                            await fetch(API_BASE + '/api/data/' + encodeURIComponent(u) + '/batch', {
                                method: 'POST',
                                headers: getHeaders(),
                                body: JSON.stringify({ items: payloadToPush })
                            }).catch(() => { });
                        }

                        if (data.serverTime) lastSyncTime = data.serverTime;
                        this.notifySyncListeners(Object.keys(remoteData));
                    }
                }
            } catch (e) { }
        },

        startPeriodicSync: function () {
            if (syncInterval) clearInterval(syncInterval);
            // Ultra-responsive 2-second polling for automatic sync across devices
            syncInterval = setInterval(() => {
                this.pollSync();
            }, 2000);

            // Instant sync on window focus or wake-up (guarded against scroll-induced focus/visibility events)
            if (!this._listenersBound) {
                this._listenersBound = true;
                let _lastScrollTs = 0;
                window.addEventListener('scroll', () => { _lastScrollTs = Date.now(); }, { passive: true });
                window.addEventListener('focus', () => {
                    if (Date.now() - _lastScrollTs < 1500) return;
                    this.pollSync();
                });
                document.addEventListener('visibilitychange', () => {
                    if (document.visibilityState === 'visible') {
                        if (Date.now() - _lastScrollTs < 1500) return;
                        this.pollSync();
                    }
                });
            }
        },

        pollSync: async function () {
            const u = getActiveUser();
            if (!isBackendActive || !isDbConnected || !u || isSyncing) return;

            try {
                isSyncing = true;
                let url = API_BASE + '/api/data/' + encodeURIComponent(u) + '/sync';
                if (lastSyncTime) {
                    url += '?since=' + encodeURIComponent(lastSyncTime);
                }
                const res = await fetch(url, { headers: getHeaders(), cache: 'no-cache' });
                if (res.ok) {
                    const json = await res.json();
                    if (json.success && json.data) {
                        const keys = Object.keys(json.data);
                        // LOCAL_WRITE_GRACE_MS: ignore remote echo for keys we wrote locally recently
                        const LOCAL_WRITE_GRACE_MS = 8000;
                        const now = Date.now();
                        const appliedKeys = [];
                        if (keys.length > 0) {
                            const prefix = `u:${u}:`;
                            keys.forEach(k => {
                                // Skip keys still being saved
                                if (pendingSaveQueue[k]) return;
                                // Skip keys written locally within grace period (prevents overwriting active user edits)
                                const lastWrite = recentLocalWrites.get(k);
                                if (lastWrite && (now - lastWrite) < LOCAL_WRITE_GRACE_MS) return;
                                const val = json.data[k];
                                const localRaw = localStorage.getItem(prefix + k) || (u === 'valam' ? localStorage.getItem(k) : null);
                                let finalVal = val;
                                if (localRaw !== null && localRaw !== undefined) {
                                    finalVal = this.smartMergeValue(k, localRaw, val);
                                }
                                const strVal = typeof finalVal === 'object' ? JSON.stringify(finalVal) : String(finalVal);
                                localStorage.setItem(prefix + k, strVal);
                                if (u === 'valam') {
                                    localStorage.setItem(k, strVal);
                                }
                                appliedKeys.push(k);
                            });
                            if (appliedKeys.length > 0) {
                                this.notifySyncListeners(appliedKeys);
                                try {
                                    const bc = new BroadcastChannel('khata_sync');
                                    bc.postMessage({ type: 'day-updated', keys: appliedKeys, senderTab: TAB_ID });
                                } catch (e) { }
                                this.updateStatusBadge('synced', 'Synced across devices');
                            }
                        }
                        // Clean stale entries from recentLocalWrites
                        recentLocalWrites.forEach((ts, k) => { if (now - ts > LOCAL_WRITE_GRACE_MS * 2) recentLocalWrites.delete(k); });
                        if (json.serverTime) lastSyncTime = json.serverTime;
                    }
                }
            } catch (e) {
            } finally {
                isSyncing = false;
            }
        },

        // ── UI RENDERING & INJECTION ──
        updateUi: function () {
            const activeUname = getActiveUser();
            const displayName = capitalize(activeUname);
            const initial = displayName.charAt(0).toUpperCase();

            // Update Header User Chip
            const chipName = document.getElementById('user-chip-name');
            const chipAvatar = document.getElementById('user-chip-avatar');
            if (chipName) chipName.textContent = displayName;
            if (chipAvatar) chipAvatar.textContent = initial;

            const authNameEl = document.getElementById('authUserName');
            if (authNameEl) authNameEl.textContent = displayName;

            if (isBackendActive) {
                this.updateStatusBadge(isDbConnected ? 'synced' : 'offline');
            }
        },

        init: async function () {
            // Auto ensure Valam is set if no user
            getActiveUser();

            // Render modal and widget
            renderAccountWidget();
            renderAccountModal();
            this.updateUi();

            // Health check with smart candidate probing across network
            const candidates = [
                API_BASE,
                '',
                'http://localhost:5000',
                'http://192.168.1.17:5000',
                (window.location.protocol + '//' + window.location.hostname + ':5000')
            ].filter((v, idx, arr) => arr.indexOf(v) === idx);

            let connectedCandidate = null;
            let healthData = null;

            for (const cand of candidates) {
                try {
                    const url = (cand ? cand : '') + '/api/health';
                    const res = await fetch(url, { method: 'GET', headers: { 'Cache-Control': 'no-cache' } });
                    if (res.ok) {
                        const data = await res.json().catch(() => ({}));
                        if (data && data.status === 'ok') {
                            connectedCandidate = cand;
                            healthData = data;
                            break;
                        }
                    }
                } catch (e) { }
            }

            if (connectedCandidate !== null && healthData) {
                API_BASE = connectedCandidate;
                this.API_BASE = connectedCandidate;
                try { localStorage.setItem('app_server_url', connectedCandidate); } catch (e) { }
                isBackendActive = true;
                isDbConnected = healthData.database === 'connected' || healthData.database === 'fallback_cloud_ready';
                isConfigured = Boolean(healthData.configured);

                this.updateStatusBadge(isDbConnected ? 'synced' : 'offline', isDbConnected ? '📊 Excel Saved: C:\\Expense_Data' : 'Offline (Local Only)');

                if (isDbConnected) {
                    await this.syncUserDataFromBackend();
                    this.startPeriodicSync();
                }
            } else {
                isBackendActive = false;
                isDbConnected = false;
                this.updateStatusBadge('offline', 'Offline (Local Only)');
            }
            if (initPromiseResolve) {
                initPromiseResolve(true);
            }
        },

        // Download Excel file directly (.xlsx) to browser Downloads folder
        downloadExcel: async function (targetUser, dateFilter) {
            const u = (targetUser || getActiveUser() || 'valam').trim().toLowerCase();
            this.updateStatusBadge('syncing', 'Preparing Excel...');
            const filterLabel = dateFilter ? ' (' + (dateFilter.fromVal || 'start') + ' to ' + (dateFilter.toVal || 'now') + ')' : '';
            showNotificationToast('⏳ Generating Excel: ' + capitalize(u) + filterLabel + '...');

            let downloaded = false;

            // When filter is active, skip server download and use client-side so we can filter
            if (!dateFilter) {
                // 1. Try server download endpoint (all data)
                try {
                    const token = getToken();
                    const url = (API_BASE || '') + '/api/excel/download?username=' + encodeURIComponent(u) + (token ? '&token=' + encodeURIComponent(token) : '');
                    const res = await fetch(url, { headers: getHeaders() });
                    if (res.ok) {
                        const blob = await res.blob();
                        const dlUrl = window.URL.createObjectURL(blob);
                        const a = document.createElement('a');
                        a.href = dlUrl;
                        a.download = `Expense_Management_${u}.xlsx`;
                        document.body.appendChild(a);
                        a.click();
                        a.remove();
                        setTimeout(() => window.URL.revokeObjectURL(dlUrl), 2000);
                        downloaded = true;
                        this.updateStatusBadge('synced');
                        showNotificationToast('✅ Excel Downloaded! (Expense_Management_' + u + '.xlsx)');
                        return true;
                    }
                } catch (err) {
                    console.warn('[Server Excel download error, trying client-side export]', err);
                }
            }

            // 2. Client-side export (with optional date filter)
            if (window.XLSX) {
                try {
                    const dataMap = collectUserDataMap(u);
                    const wb = buildClientSideWorkbook(dataMap, dateFilter);
                    const suffix = dateFilter ? '_' + (dateFilter.fromVal || 'all') + '_to_' + (dateFilter.toVal || 'all') : '';
                    window.XLSX.writeFile(wb, `Expense_Management_${u}${suffix}.xlsx`);
                    downloaded = true;
                    this.updateStatusBadge('synced');
                    showNotificationToast('✅ Excel Generated & Downloaded!' + filterLabel);
                    return true;
                } catch (e2) {
                    console.error('[Client-side Excel export failed]', e2);
                }
            }

            if (!downloaded) {
                this.updateStatusBadge('synced');
                showNotificationToast('❌ Could not generate Excel. Please try again.');
            }
            return false;
        },

        openExcelFolder: async function () {
            try {
                const res = await fetch((API_BASE || '') + '/api/excel/open-folder', {
                    method: 'POST',
                    headers: getHeaders()
                });
                const data = await res.json().catch(() => ({}));
                if (res.ok && data.success) {
                    showNotificationToast('📂 Opened C:\\Expense_Data folder in File Explorer');
                } else {
                    // On Vercel / non-Windows: automatically trigger direct download!
                    await this.downloadExcel();
                }
            } catch (e) {
                await this.downloadExcel();
            }
        },

        openExcelFile: async function () {
            try {
                const res = await fetch((API_BASE || '') + '/api/excel/open-file', {
                    method: 'POST',
                    headers: getHeaders()
                });
                const data = await res.json().catch(() => ({}));
                if (res.ok && data.success) {
                    showNotificationToast('📊 Opening Expense_Management.xlsx');
                } else {
                    await this.downloadExcel();
                }
            } catch (e) {
                await this.downloadExcel();
            }
        },

        syncExcelNow: async function () {
            this.updateStatusBadge('syncing', 'Saving to Excel...');
            try {
                const u = getActiveUser();
                const res = await fetch((API_BASE || '') + '/api/excel/sync-now', {
                    method: 'POST',
                    headers: getHeaders(),
                    body: JSON.stringify({ username: u })
                });
                const data = await res.json().catch(() => ({}));
                if (res.ok && data.success) {
                    if (data.isVercel) {
                        this.updateStatusBadge('synced', '📊 Download Excel (.xlsx)');
                        showNotificationToast('✅ Data synced with Cloud! Click Excel to download.');
                    } else {
                        this.updateStatusBadge('synced', '📊 Excel Saved: C:\\Expense_Data');
                        showNotificationToast('✅ Excel saved in C:\\Expense_Data');
                    }
                } else {
                    this.updateStatusBadge('synced');
                }
            } catch (e) {
                this.updateStatusBadge('synced');
            }
        },

        handleExcelClick: function () {
            openExcelHubModal();
        },

        openExcelHubModal: function () {
            openExcelHubModal();
        }
    };

    // ── CLIENT-SIDE EXCEL COMPILATION (Fallback) ──
    function collectUserDataMap(username) {
        const u = (username || getActiveUser() || 'valam').trim().toLowerCase();
        const dataMap = {};
        const prefix = `${u}:`;

        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key) continue;

            let cleanKey = null;
            if (key.startsWith(prefix)) {
                cleanKey = key.slice(prefix.length);
            } else if (u === 'valam' && (key.startsWith('khata:') || key.startsWith('khata_'))) {
                cleanKey = key;
            }

            if (cleanKey) {
                try {
                    dataMap[cleanKey] = JSON.parse(localStorage.getItem(key));
                } catch (e) {
                    dataMap[cleanKey] = localStorage.getItem(key);
                }
            }
        }
        return dataMap;
    }

    function buildClientSideWorkbook(dataMap = {}, dateFilter) {
        if (!window.XLSX) throw new Error('XLSX library not loaded');
        const XLSX = window.XLSX;
        const wb = XLSX.utils.book_new();

        // 1. Rojmel
        const rojmelRows = [];
        const dayKeys = Object.keys(dataMap).filter(k => k.startsWith('khata:day:')).sort((a, b) => b.localeCompare(a));
        dayKeys.forEach(k => {
            const dateStr = k.replace('khata:day:', '');
            if (!isDateInRange(dateStr, dateFilter)) return;
            const day = dataMap[k] || {};
            (day.income || []).forEach(e => {
                rojmelRows.push({
                    'Date': dateStr, 'Type': 'Aavak (Income)', 'Name': (e.name || '').trim(),
                    'Category': (e.category || '').trim(), 'Sub Category (Master)': (e.master || '').trim(),
                    'Amount (₹)': Number(e.amount) || 0, 'Note': (e.note || '').trim(),
                    'Pagar Type': (e.fixedLabel || e.pagarType || '').trim()
                });
            });
            (day.expense || []).forEach(e => {
                rojmelRows.push({
                    'Date': dateStr, 'Type': 'Javak (Expense)', 'Name': (e.name || '').trim(),
                    'Category': (e.category || '').trim(), 'Sub Category (Master)': (e.master || '').trim(),
                    'Amount (₹)': Number(e.amount) || 0, 'Note': (e.note || '').trim(),
                    'Pagar Type': (e.fixedLabel || e.pagarType || '').trim()
                });
            });
        });
        const wsRojmel = XLSX.utils.json_to_sheet(rojmelRows.length ? rojmelRows : [{ 'Info': 'No Rojmel entries' }]);
        XLSX.utils.book_append_sheet(wb, wsRojmel, 'Rojmel (Daily)');

        // 2. Khata Book
        const khataRows = [];
        const accounts = Array.isArray(dataMap['khata:accounts']) ? dataMap['khata:accounts'] : [];
        const accountNames = new Set();
        accounts.forEach(a => { if (a && a.name && a.name.trim()) accountNames.add(a.name.trim()); });
        if (Array.isArray(dataMap['khata:master_entries'])) {
            dataMap['khata:master_entries'].forEach(m => { if (m && m.name && m.name.trim()) accountNames.add(m.name.trim()); });
        }
        Object.keys(dataMap).forEach(k => {
            if (k.startsWith('khata:acc:')) {
                const accId = k.replace('khata:acc:', '');
                const acc = accounts.find(a => a.id === accId);
                if (acc && acc.name) accountNames.add(acc.name.trim());
            }
        });
        Array.from(accountNames).sort((a, b) => a.localeCompare(b)).forEach(accName => {
            const lower = accName.toLowerCase();
            dayKeys.forEach(k => {
                const dateStr = k.replace('khata:day:', '');
                if (!isDateInRange(dateStr, dateFilter)) return;
                const day = dataMap[k] || {};
                (day.income || []).forEach(e => {
                    if ((e.name || '').trim().toLowerCase() === lower) {
                        khataRows.push({
                            'Account Name': accName, 'Date': dateStr, 'Type': 'Aavak (Income)',
                            'Aavak (₹)': Number(e.amount) || 0, 'Javak (₹)': 0,
                            'Note': (e.note || '').trim(), 'Sub Category': (e.master || e.category || '').trim(), 'Source': 'Rojmel Daily'
                        });
                    }
                });
                (day.expense || []).forEach(e => {
                    if ((e.name || '').trim().toLowerCase() === lower) {
                        khataRows.push({
                            'Account Name': accName, 'Date': dateStr, 'Type': 'Javak (Expense)',
                            'Aavak (₹)': 0, 'Javak (₹)': Number(e.amount) || 0,
                            'Note': (e.note || '').trim(), 'Sub Category': (e.master || e.category || '').trim(), 'Source': 'Rojmel Daily'
                        });
                    }
                });
            });
            const accObj = accounts.find(a => (a.name || '').trim().toLowerCase() === lower);
            const accId = accObj ? accObj.id : ('auto:' + lower);
            const manualEntries = dataMap['khata:acc:' + accId] || dataMap['khata:acc:auto:' + lower];
            if (Array.isArray(manualEntries)) {
                manualEntries.forEach(m => {
                    if (!m) return;
                    if (!isDateInRange(m.date, dateFilter)) return;
                    khataRows.push({
                        'Account Name': accName, 'Date': m.date || '', 'Type': (m.aavak > 0) ? 'Aavak (Income)' : 'Javak (Expense)',
                        'Aavak (₹)': Number(m.aavak) || 0, 'Javak (₹)': Number(m.javak) || 0,
                        'Note': (m.note || '').trim(), 'Sub Category': (m.master || '').trim(), 'Source': 'Khata Manual'
                    });
                });
            }
        });
        const wsKhata = XLSX.utils.json_to_sheet(khataRows.length ? khataRows : [{ 'Info': 'No Khata Book entries' }]);
        XLSX.utils.book_append_sheet(wb, wsKhata, 'Khata Book');

        // 3. Fix Workers
        const fixPagarRows = [];
        const pagar = dataMap['khata_pagar_data'] || dataMap['khata_pagar_data_2026'] || {};
        const fixSlips = Array.isArray(pagar.fixSlipsData) ? pagar.fixSlipsData : [];
        fixSlips.forEach((slip, idx) => {
            if (!slip || !slip.name || slip.name.startsWith('Fix Worker #')) return;
            const salary = Number(slip.salary) || 0;
            const days = Number(slip.days) || 30;
            let dutiesTotal = 0;
            (slip.duties || []).forEach(d => { dutiesTotal += Number(d.val) || 0; });
            const earned = days > 0 ? Math.round((salary / days) * dutiesTotal) : 0;
            let upadTotal = 0;
            (slip.upad || []).forEach(u => { upadTotal += Number(u.amt) || 0; });
            fixPagarRows.push({
                'Slip No': slip.slipNo || (idx + 1), 'Worker Name': slip.name.trim(), 'Month': slip.month || '',
                'Monthly Salary (₹)': salary, 'Present Duties': dutiesTotal, 'Gross Salary (₹)': earned,
                'Upad Taken (₹)': upadTotal, 'Net Payable (₹)': earned - upadTotal
            });
        });
        const wsFixPagar = XLSX.utils.json_to_sheet(fixPagarRows.length ? fixPagarRows : [{ 'Info': 'No Fix Worker slips' }]);
        XLSX.utils.book_append_sheet(wb, wsFixPagar, 'Pagar - Fix Workers');

        // 4. Daily Operators
        const opPagarRows = [];
        const opSlips = Array.isArray(pagar.opSlipsData) ? pagar.opSlipsData : [];
        opSlips.forEach((slip, idx) => {
            if (!slip || !slip.name || slip.name.startsWith('Operator #')) return;
            let dutiesTotal = 0;
            (slip.duties || []).forEach(d => { dutiesTotal += Number(d.val) || 0; });
            let rate = (Array.isArray(pagar.ratesData) && pagar.ratesData[idx]) ? (Number(pagar.ratesData[idx].rate) || 0) : 0;
            const earned = Math.round(dutiesTotal * rate);
            let upadTotal = 0;
            (slip.upad || []).forEach(u => { upadTotal += Number(u.amt) || 0; });
            opPagarRows.push({
                'Slip No': slip.slipNo || (idx + 1), 'Operator Name': slip.name.trim(), 'Month': slip.month || '',
                'Rate (₹)': rate, 'Total Duties': dutiesTotal, 'Gross Earned (₹)': earned,
                'Upad Taken (₹)': upadTotal, 'Net Payable (₹)': earned - upadTotal
            });
        });
        const wsOpPagar = XLSX.utils.json_to_sheet(opPagarRows.length ? opPagarRows : [{ 'Info': 'No Operator slips' }]);
        XLSX.utils.book_append_sheet(wb, wsOpPagar, 'Pagar - Daily Operators');

        // 5. Master List
        const masterRows = [];
        const masters = Array.isArray(dataMap['khata:master_entries']) ? dataMap['khata:master_entries'] : [];
        masters.forEach(m => {
            if (!m || !m.name) return;
            masterRows.push({
                'Name': (m.name || '').trim(), 'Category': (m.category || '').trim(),
                'Sub Category / Master': (m.master || '').trim(), 'Pagar Type': (m.pagarType || m.fixedLabel || '').trim(),
                'Salary / Rate (₹)': Number(m.amount || m.pagarAmount) || 0, 'Note': (m.note || '').trim()
            });
        });
        const wsMasters = XLSX.utils.json_to_sheet(masterRows.length ? masterRows : [{ 'Info': 'No Master entries' }]);
        XLSX.utils.book_append_sheet(wb, wsMasters, 'Master List');

        return wb;
    }

    // ── EXCEL HUB MODAL ──
    function getMonthOptions(selectedVal) {
        const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        const now = new Date();
        const curYear = now.getFullYear();
        const opts = ['<option value="">All Data (No Filter)</option>'];
        for (let y = curYear; y >= curYear - 2; y--) {
            months.forEach((m, idx) => {
                const val = y + '-' + String(idx + 1).padStart(2, '0');
                const sel = val === selectedVal ? ' selected' : '';
                opts.push('<option value="' + val + '"' + sel + '>' + m + ' ' + y + '</option>');
            });
        }
        return opts.join('');
    }

    function getFilterDates() {
        const fromSel = document.getElementById('excel-filter-from');
        const toSel = document.getElementById('excel-filter-to');
        if (!fromSel || !toSel) return null;
        const from = fromSel.value;
        const to = toSel.value;
        if (!from && !to) return null;
        let startDate = null, endDate = null;
        if (from) {
            const [y, m] = from.split('-').map(Number);
            startDate = new Date(y, m - 1, 1);
        }
        if (to) {
            const [y, m] = to.split('-').map(Number);
            endDate = new Date(y, m, 0, 23, 59, 59);
        }
        if (!startDate && endDate) startDate = new Date(2000, 0, 1);
        if (startDate && !endDate) endDate = new Date(2100, 11, 31);
        return { startDate, endDate, fromVal: from, toVal: to };
    }

    function isDateInRange(dateStr, filter) {
        if (!filter) return true;
        if (!dateStr) return true;
        try {
            const parts = dateStr.split('-');
            if (parts.length < 3) return true;
            const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
            return d >= filter.startDate && d <= filter.endDate;
        } catch (e) { return true; }
    }

    function openExcelHubModal() {
        let overlay = document.getElementById('excel-hub-modal-overlay');
        const isVercelHost = window.location.hostname.includes('vercel.app');
        const activeUname = getActiveUser();
        const displayName = capitalize(activeUname);

        const now = new Date();
        const curMonthVal = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');

        if (!overlay) {
            overlay = document.createElement('div');
            overlay.id = 'excel-hub-modal-overlay';
            overlay.style.cssText = 'position:fixed; inset:0; background:rgba(15, 23, 42, 0.65); backdrop-filter:blur(4px); z-index:100000; display:flex; align-items:center; justify-content:center; padding:16px;';
            document.body.appendChild(overlay);
        }

        overlay.innerHTML = `
            <div style="background:#FFFDF5; border:2px solid #16a34a; border-radius:20px; box-shadow:0 16px 40px rgba(0,0,0,0.25); width:100%; max-width:440px; padding:24px 22px; position:relative; font-family:'Inter', -apple-system, sans-serif;">
                <button id="excel-modal-close-btn" style="position:absolute; top:14px; right:18px; background:none; border:none; font-size:24px; cursor:pointer; color:#15803d; line-height:1;">✕</button>
                <div style="display:flex; align-items:center; gap:12px; margin-bottom:14px;">
                    <div style="width:44px; height:44px; border-radius:12px; background:#dcfce7; color:#15803d; display:flex; align-items:center; justify-content:center; font-size:24px;">📊</div>
                    <div>
                        <div style="font-size:22px; font-weight:800; color:#14532d; line-height:1.1;">Excel Management</div>
                        <div style="font-size:13px; color:#166534; font-weight:600; margin-top:2px;">Account: <span style="text-decoration:underline;">${escapeHtml(displayName)}</span> ${isVercelHost ? '(Cloud Mode)' : '(Local Mode)'}</div>
                    </div>
                </div>

                <div style="background:#fffbeb; border:1.5px solid #fcd34d; border-radius:12px; padding:12px 14px; margin-bottom:12px;">
                    <div style="font-size:13px; font-weight:700; color:#92400e; margin-bottom:8px;">📅 Date Range Filter (મહિનો પસંદ કરો)</div>
                    <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
                        <div style="flex:1; min-width:120px;">
                            <label style="font-size:11px; font-weight:600; color:#78716c; display:block; margin-bottom:3px;">From Month</label>
                            <select id="excel-filter-from" style="width:100%; padding:7px 8px; border:1.5px solid #d6d3d1; border-radius:8px; font-size:13px; font-weight:600; background:#fff; cursor:pointer;">
                                ${getMonthOptions(curMonthVal)}
                            </select>
                        </div>
                        <div style="font-size:16px; font-weight:900; color:#a8a29e; padding-top:16px;">→</div>
                        <div style="flex:1; min-width:120px;">
                            <label style="font-size:11px; font-weight:600; color:#78716c; display:block; margin-bottom:3px;">To Month</label>
                            <select id="excel-filter-to" style="width:100%; padding:7px 8px; border:1.5px solid #d6d3d1; border-radius:8px; font-size:13px; font-weight:600; background:#fff; cursor:pointer;">
                                ${getMonthOptions(curMonthVal)}
                            </select>
                        </div>
                    </div>
                    <div id="excel-filter-info" style="font-size:11.5px; color:#166534; font-weight:600; margin-top:6px; text-align:center;"></div>
                </div>

                <div style="background:#f0fdf4; border:1.5px solid #bbf7d0; border-radius:12px; padding:10px 14px; margin-bottom:14px; font-size:12.5px; color:#166534; line-height:1.45;">
                    ${isVercelHost
                        ? '☁️ <strong>Cloud:</strong> Download filtered Excel (.xlsx) to your device.'
                        : '💻 <strong>Local:</strong> Excel auto-synced to <code>C:\\Expense_Data</code>. Download uses your filter.'}
                </div>

                <div style="display:flex; flex-direction:column; gap:10px;">
                    <button id="excel-btn-download" type="button" style="background:#16a34a; color:#fff; border:none; border-radius:12px; padding:12px 16px; font-size:14.5px; font-weight:700; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:8px; box-shadow:0 4px 12px rgba(22,163,74,0.25); transition:all 0.15s ease;">
                        📥 Download Excel File (.xlsx)
                    </button>

                    ${!isVercelHost ? `
                    <button id="excel-btn-folder" type="button" style="background:#fff; color:#15803d; border:1.5px solid #86efac; border-radius:12px; padding:11px 16px; font-size:14px; font-weight:700; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:8px;">
                        📂 Open C:\\Expense_Data Folder
                    </button>
                    <button id="excel-btn-openfile" type="button" style="background:#fff; color:#15803d; border:1.5px solid #86efac; border-radius:12px; padding:11px 16px; font-size:14px; font-weight:700; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:8px;">
                        📈 Open in Microsoft Excel
                    </button>
                    ` : ''}

                    <button id="excel-btn-sync" type="button" style="background:#f8fafc; color:#475569; border:1.5px solid #cbd5e1; border-radius:12px; padding:10px 16px; font-size:13.5px; font-weight:600; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
                        🔄 Force Sync Now
                    </button>
                </div>

                <div style="margin-top:14px; font-size:12px; color:#64748b; text-align:center;">
                    Includes 5 Sheets: Rojmel Daily · Khata Book · Fix Workers · Operators · Master List
                </div>
            </div>
        `;

        overlay.style.display = 'flex';

        function updateFilterInfo() {
            const info = document.getElementById('excel-filter-info');
            if (!info) return;
            const fromSel = document.getElementById('excel-filter-from');
            const toSel = document.getElementById('excel-filter-to');
            const fv = fromSel ? fromSel.value : '';
            const tv = toSel ? toSel.value : '';
            if (!fv && !tv) {
                info.textContent = '📋 All data will be exported (no filter)';
                info.style.color = '#166534';
            } else {
                const fromText = fv ? fromSel.options[fromSel.selectedIndex].text : 'Start';
                const toText = tv ? toSel.options[toSel.selectedIndex].text : 'Now';
                info.textContent = '✅ Excel will contain data from ' + fromText + ' to ' + toText;
                info.style.color = '#b45309';
            }
        }
        document.getElementById('excel-filter-from')?.addEventListener('change', updateFilterInfo);
        document.getElementById('excel-filter-to')?.addEventListener('change', updateFilterInfo);
        updateFilterInfo();

        function closeExcelModal() { overlay.style.display = 'none'; }
        document.getElementById('excel-modal-close-btn')?.addEventListener('click', closeExcelModal);
        overlay.onclick = (e) => { if (e.target === overlay) closeExcelModal(); };

        document.getElementById('excel-btn-download')?.addEventListener('click', async () => {
            const filter = getFilterDates();
            closeExcelModal();
            await AppAPI.downloadExcel(null, filter);
        });

        document.getElementById('excel-btn-folder')?.addEventListener('click', async () => {
            closeExcelModal();
            await AppAPI.openExcelFolder();
        });

        document.getElementById('excel-btn-openfile')?.addEventListener('click', async () => {
            closeExcelModal();
            await AppAPI.openExcelFile();
        });

        document.getElementById('excel-btn-sync')?.addEventListener('click', async () => {
            closeExcelModal();
            await AppAPI.syncExcelNow();
        });
    }

    // ── ACCOUNT WIDGET & MODAL INJECTION ──
    function renderAccountWidget() {
        const isVercelHost = window.location.hostname.includes('vercel.app');
        const activeUname = getActiveUser();
        const displayName = capitalize(activeUname);
        const initial = displayName.charAt(0).toUpperCase();

        // 1. If an explicit container exists in HTML, bind to it
        let container = document.getElementById('cloud-account-bar');

        if (!container) {
            // Check if page header has an action right container
            const headerRight = document.querySelector('.header-right') || document.querySelector('.top-right');
            if (headerRight) {
                container = document.createElement('div');
                container.id = 'cloud-account-bar';
                container.className = 'no-print';
                container.style.cssText = 'display:flex; align-items:center; gap:10px; margin-left:8px;';
                headerRight.appendChild(container);
            }
        }

        if (container && !document.getElementById('account-user-chip')) {
            container.innerHTML = `
                <div id="cloud-sync-badge" class="cloud-sync-badge" style="display:flex; align-items:center; background:#f0fdf4; border:1px solid #bbf7d0; padding:6px 14px; border-radius:999px; color:#15803d; font-size:13.5px; font-weight:600; font-family:'Inter', sans-serif; cursor:pointer;" title="${isVercelHost ? 'Click to download Excel (.xlsx)' : 'Click to open Excel / C:\\Expense_Data'}">
                    <span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:#10b981; margin-right:7px;"></span>
                    <span>${isVercelHost ? '📊 Download Excel (.xlsx)' : '📊 Excel Saved: C:\\Expense_Data'}</span>
                </div>
                <div id="account-actions" style="display:flex; align-items:center; gap:8px;">
                    <div id="account-user-chip" title="Click to switch account / ખાતું બદલો" style="display:flex; align-items:center; gap:9px; background:#fff; border:1.5px solid #cbd5e1; border-radius:12px; padding:5px 14px; box-shadow:0 2px 6px rgba(0,0,0,0.05); cursor:pointer; user-select:none; transition:all 0.15s ease;">
                        <div id="user-chip-avatar" style="width:26px; height:26px; border-radius:7px; background:#0F172A; color:#fff; display:flex; align-items:center; justify-content:center; font-family:'Inter', sans-serif; font-size:13px; font-weight:800; flex-shrink:0;">${escapeHtml(initial)}</div>
                        <span id="user-chip-name" style="font-family:'Inter', -apple-system, sans-serif; font-size:14.5px; font-weight:700; color:#0F172A; letter-spacing:0.2px;">${escapeHtml(displayName)}</span>
                    </div>
                    <button id="account-switch-btn" type="button" title="Switch Account / ખાતું બદલો" style="background:#e3f3ff; border:1.5px solid #1a3a8a; border-radius:999px; padding:5px 14px; cursor:pointer; color:#1a3a8a; font-family:'Inter', sans-serif; font-size:14px; font-weight:600; display:inline-flex; align-items:center; gap:5px; transition:all 0.15s ease;">👥 Switch</button>
                    <button id="open-excel-btn" type="button" title="Open Excel Hub / Download Spreadsheet" style="background:#f0fdf4; border:1.5px solid #16a34a; border-radius:999px; padding:5px 13px; cursor:pointer; color:#15803d; font-family:'Inter', sans-serif; font-size:13.5px; font-weight:700; display:inline-flex; align-items:center; gap:4px; transition:all 0.15s ease;">📊 Excel</button>
                </div>
            `;
        }

        // Attach listeners
        document.getElementById('account-user-chip')?.addEventListener('click', openAccountModal);
        document.getElementById('account-switch-btn')?.addEventListener('click', openAccountModal);
        document.getElementById('open-excel-btn')?.addEventListener('click', () => AppAPI.handleExcelClick());
    }

    function renderAccountModal() {
        if (document.getElementById('account-modal-overlay')) return;

        const overlay = document.createElement('div');
        overlay.id = 'account-modal-overlay';
        overlay.style.cssText = 'position:fixed; inset:0; background:rgba(15, 23, 42, 0.65); backdrop-filter:blur(4px); z-index:100000; display:none; align-items:center; justify-content:center; padding:16px;';

        overlay.innerHTML = `
            <div style="background:#FFFDF5; border:2px solid #1a3a8a; border-radius:20px; box-shadow:0 16px 40px rgba(0,0,0,0.25); width:100%; max-width:440px; padding:24px 22px; position:relative; font-family:'Inter', -apple-system, sans-serif;">
                <button id="modal-close-btn" style="position:absolute; top:14px; right:18px; background:none; border:none; font-size:24px; cursor:pointer; color:#1a3a8a; line-height:1;">✕</button>
                <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:14px; padding-right:24px;">
                    <div>
                        <div style="font-size:24px; font-weight:800; color:#1a3a8a; line-height:1.1; letter-spacing:-0.3px;">Select Account</div>
                        <div style="font-size:13px; color:#5a5030; font-weight:500; margin-top:2px;">ઝડપી લૉગિન / 1-Click Multi-Account</div>
                    </div>
                    <div style="display:flex; gap:6px;">
                        <button id="modal-btn-add" type="button" style="background:#e8f9ef; border:1.5px solid #10b981; color:#0f766e; border-radius:8px; padding:5px 12px; font-size:13px; font-weight:700; cursor:pointer;">＋ Add</button>
                        <button id="modal-btn-manage" type="button" style="background:#fff; border:1.5px solid #cbd5e1; color:#1a3a8a; border-radius:8px; padding:5px 12px; font-size:13px; font-weight:700; cursor:pointer;">✏️ Manage</button>
                    </div>
                </div>

                <div id="modal-add-panel" style="display:none; background:#f5eed8; border:1.5px solid #d9c98a; border-radius:12px; padding:12px; margin-bottom:14px;">
                    <label style="font-size:13px; font-weight:700; color:#1a3a8a; display:block; margin-bottom:6px;">New Account Name / નામ</label>
                    <div style="display:flex; gap:8px;">
                        <input type="text" id="modal-add-input" placeholder="e.g. tapugi" autocomplete="off" style="flex:1; padding:9px 12px; border:1.5px solid #c9b97b; border-radius:8px; font-size:14px; font-weight:600; outline:none; background:#fff; color:#1a3a8a;" />
                        <button id="modal-add-save-btn" type="button" style="background:#1a3a8a; color:#fff; border:none; border-radius:8px; padding:9px 14px; font-size:13.5px; font-weight:700; cursor:pointer;">💾 Save</button>
                    </div>
                </div>

                <div id="modal-alert" style="display:none; padding:8px 12px; border-radius:8px; font-size:13px; font-weight:600; margin-bottom:12px;"></div>

                <div id="modal-accounts-grid" style="display:grid; grid-template-columns:1fr 1fr; gap:10px; max-height:280px; overflow-y:auto; padding:2px;"></div>

                <div style="margin-top:16px; padding-top:12px; border-top:1px dashed #d9c98a; font-size:12.5px; color:#6b5d2a; text-align:center;">
                    🔒 Isolated workspace &amp; real-time sync for each account across all devices.
                </div>
            </div>
        `;

        document.body.appendChild(overlay);

        document.getElementById('modal-close-btn').addEventListener('click', closeAccountModal);
        overlay.addEventListener('click', (e) => { if (e.target === overlay) closeAccountModal(); });

        const btnAdd = document.getElementById('modal-btn-add');
        const addPanel = document.getElementById('modal-add-panel');
        const inputNew = document.getElementById('modal-add-input');
        const btnSave = document.getElementById('modal-add-save-btn');
        const btnManage = document.getElementById('modal-btn-manage');

        btnAdd.addEventListener('click', () => {
            if (addPanel.style.display === 'none') {
                addPanel.style.display = 'block';
                inputNew.focus();
            } else {
                addPanel.style.display = 'none';
            }
        });

        btnManage.addEventListener('click', () => {
            manageMode = !manageMode;
            btnManage.textContent = manageMode ? '✓ Done' : '✏️ Manage';
            btnManage.style.background = manageMode ? '#fee2e2' : '#fff';
            btnManage.style.borderColor = manageMode ? '#ef4444' : '#cbd5e1';
            btnManage.style.color = manageMode ? '#b3261e' : '#1a3a8a';
            renderModalChips();
        });

        async function handleSaveNew() {
            const raw = (inputNew.value || '').trim();
            if (!raw) {
                showModalAlert('Please enter an account name', true);
                return;
            }
            inputNew.value = '';
            addPanel.style.display = 'none';
            closeAccountModal();
            await AppAPI.selectAccount(raw);
        }

        btnSave.addEventListener('click', handleSaveNew);
        inputNew.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); handleSaveNew(); }
        });
    }

    function showModalAlert(msg, isErr = false) {
        const el = document.getElementById('modal-alert');
        if (!el) return;
        el.textContent = msg;
        el.style.background = isErr ? '#fee2e2' : '#ecfdf5';
        el.style.color = isErr ? '#b3261e' : '#065f46';
        el.style.border = '1px solid ' + (isErr ? '#fca5a5' : '#6ee7b7');
        el.style.display = 'block';
        setTimeout(() => el.style.display = 'none', 3000);
    }

    async function renderModalChips() {
        const grid = document.getElementById('modal-accounts-grid');
        if (!grid) return;

        grid.innerHTML = '<div style="grid-column:1/-1; text-align:center; color:#5a5030; padding:14px; font-size:13.5px;">Loading accounts...</div>';
        const accounts = await AppAPI.loadAccounts();
        grid.innerHTML = '';

        if (!accounts.length) {
            grid.innerHTML = '<div style="grid-column:1/-1; text-align:center; color:#5a5030; padding:14px; font-size:13.5px;">No accounts yet. Click ＋ Add to create one.</div>';
            return;
        }

        const activeUname = getActiveUser();

        accounts.forEach((acc, idx) => {
            const uname = (acc.username || '').toLowerCase();
            const displayName = capitalize(uname);
            const isCurrent = uname === activeUname;
            const initial = displayName.charAt(0).toUpperCase();
            const color = AVATAR_COLORS[idx % AVATAR_COLORS.length];

            const chip = document.createElement('div');
            chip.className = 'user-modal-chip';
            chip.style.cssText = 'background:' + (isCurrent ? '#eff6ff' : '#fff') + '; border:1.5px solid ' + (isCurrent ? '#2563eb' : '#d9c98a') + '; border-radius:12px; padding:10px 12px; display:flex; align-items:center; gap:10px; cursor:pointer; position:relative; transition:all 0.15s ease; box-shadow:0 2px 6px rgba(40,30,10,0.06); user-select:none;';

            chip.innerHTML = `
                <div style="width:32px; height:32px; border-radius:8px; background:${color}; color:#fff; display:flex; align-items:center; justify-content:center; font-family:'Inter', sans-serif; font-size:14px; font-weight:800; flex-shrink:0;">${escapeHtml(initial)}</div>
                <div style="flex:1; min-width:0;">
                    <div style="font-family:'Inter', -apple-system, sans-serif; font-size:14.5px; font-weight:700; color:#0F172A; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(displayName)}</div>
                    ${isCurrent ? '<div style="font-size:11px; font-weight:700; color:#2563eb;">● Active</div>' : ''}
                </div>
                ${manageMode && uname !== 'valam' ? '<button class="chip-delete-btn" title="Delete account" style="position:absolute; top:4px; right:4px; width:22px; height:22px; border-radius:50%; background:#ef4444; color:#fff; border:none; cursor:pointer; font-size:12px; font-weight:800; display:flex; align-items:center; justify-content:center; line-height:1;">✕</button>' : ''}
            `;

            chip.addEventListener('click', async (e) => {
                if (e.target.closest('.chip-delete-btn')) {
                    e.stopPropagation();
                    if (confirm('Delete account "' + displayName + '" and all its data?')) {
                        await AppAPI.deleteAccount(uname);
                        renderModalChips();
                    }
                    return;
                }
                if (manageMode) return;
                closeAccountModal();
                if (uname !== activeUname) {
                    await AppAPI.selectAccount(uname);
                }
            });

            grid.appendChild(chip);
        });
    }

    function openAccountModal() {
        renderAccountModal();
        const overlay = document.getElementById('account-modal-overlay');
        if (overlay) {
            overlay.style.display = 'flex';
            renderModalChips();
        }
    }

    function closeAccountModal() {
        const overlay = document.getElementById('account-modal-overlay');
        if (overlay) overlay.style.display = 'none';
        manageMode = false;
    }

    // Expose helpers globally
    window.openAccountModal = openAccountModal;
    window.closeAccountModal = closeAccountModal;
    window.AppAPI = AppAPI;

    // Auto-init
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => AppAPI.init());
    } else {
        AppAPI.init();
    }

})(window);
