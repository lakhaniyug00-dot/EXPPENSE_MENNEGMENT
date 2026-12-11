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
        const loc = typeof window !== 'undefined' ? window.location : null;
        if (!loc) return 'http://localhost:5000';
        if (loc.protocol === 'https:' || loc.hostname.includes('vercel.app')) {
            try { localStorage.removeItem('app_server_url'); } catch (e) { }
            return '';
        }
        // When served directly by the backend over HTTP, same-origin '' is always authoritative
        if (loc.protocol === 'http:' && (loc.port === '5000' || (!loc.port && loc.hostname && !loc.hostname.includes('localhost') && !loc.hostname.includes('127.0.0.1')))) {
            return '';
        }
        const saved = (localStorage.getItem('app_server_url') || '').trim().replace(/\/+$/, '');
        if (saved && !saved.startsWith('https:') && loc.protocol === 'http:') return saved;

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
    let initialSyncDone = false;
    let lastSyncTime = null;
    let syncInterval = null;
    let reconnectTimer = null;
    let dirtyFlushTimer = null;
    let manageMode = false;
    let writeSeqCounter = 0;

    const LOCAL_ONLY_KEYS = new Set(['khata:masters_map_v2', 'khata:year_filter_enabled']);
    const syncListeners = [];
    const pendingSaveQueue = {}; // key -> { val, seq, inFlight: boolean }
    let initPromiseResolve = null;
    const initPromise = new Promise(resolve => {
        initPromiseResolve = resolve;
    });

    function isSyncableDataKey(k) {
        if (!k || LOCAL_ONLY_KEYS.has(k)) return false;
        if (k.startsWith('u:') || k.startsWith('auth_') || k.startsWith('app_') || k === 'expense_device_id') return false;
        return k.startsWith('khata:') || k.startsWith('khata_') || k.startsWith('accounting_') || k.startsWith('active_') || k.startsWith('global_company_name') || k === 'pasarvano_hisab_data';
    }

    function _reclaimLocalStorageSpace(u) {
        if (!u) return;
        const prefix = `u:${u}:`;
        const toRemove = [];
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const lk = localStorage.key(i);
                if (!lk) continue;
                // Safe to drop redundant unprefixed legacy duplicates when user-scoped copy exists
                if (!lk.startsWith('u:') && !lk.startsWith('auth_') && !lk.startsWith('app_')) {
                    if (localStorage.getItem(prefix + lk) !== null) {
                        toRemove.push(lk);
                    }
                }
            }
            toRemove.forEach(k => { try { localStorage.removeItem(k); } catch (e) { } });
        } catch (e) { }
    }

    function _safeLocalSet(storageKey, strVal) {
        try {
            localStorage.setItem(storageKey, strVal);
            return true;
        } catch (e) {
            try {
                _reclaimLocalStorageSpace(getActiveUser());
                localStorage.setItem(storageKey, strVal);
                return true;
            } catch (e2) {
                return false;
            }
        }
    }

    function getDirtyOps(u) {
        if (!u) return {};
        try {
            const raw = localStorage.getItem('app_dirty_ops:' + u);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') return parsed;
            }
        } catch (e) { }
        return {};
    }

    function saveDirtyOps(u, ops) {
        if (!u) return;
        try {
            if (!ops || Object.keys(ops).length === 0) {
                localStorage.removeItem('app_dirty_ops:' + u);
            } else {
                _safeLocalSet('app_dirty_ops:' + u, JSON.stringify(ops));
            }
        } catch (e) { }
    }

    function markDirtyOp(u, key, op, val) {
        if (!u || !key || !isSyncableDataKey(key)) return 0;
        const seq = ++writeSeqCounter;
        const ops = getDirtyOps(u);
        ops[key] = { op, val, ts: Date.now(), seq };
        saveDirtyOps(u, ops);
        return seq;
    }

    function clearDirtyOpIfSeq(u, key, seq) {
        if (!u || !key) return;
        const ops = getDirtyOps(u);
        if (ops[key] && (!seq || ops[key].seq <= seq)) {
            delete ops[key];
            saveDirtyOps(u, ops);
        }
    }

    function getKnownCloudKeys(u) {
        if (!u) return new Set();
        try {
            const raw = localStorage.getItem('app_cloud_keys:' + u);
            if (raw) {
                const arr = JSON.parse(raw);
                if (Array.isArray(arr)) return new Set(arr);
            }
        } catch (e) { }
        return new Set();
    }

    function saveKnownCloudKeys(u, keySet) {
        if (!u) return;
        try {
            localStorage.setItem('app_cloud_keys:' + u, JSON.stringify(Array.from(keySet || [])));
        } catch (e) { }
    }

    function addKnownCloudKey(u, key) {
        if (!u || !key) return;
        const s = getKnownCloudKeys(u);
        if (!s.has(key)) {
            s.add(key);
            saveKnownCloudKeys(u, s);
        }
    }

    function removeKnownCloudKey(u, key) {
        if (!u || !key) return;
        const s = getKnownCloudKeys(u);
        if (s.delete(key)) {
            saveKnownCloudKeys(u, s);
        }
    }

    function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
        if (typeof AbortController === 'undefined') {
            return fetch(url, options);
        }
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        return fetch(url, { ...options, signal: ctrl.signal }).finally(() => clearTimeout(timer));
    }

    function getValidTokenForUser(u) {
        const token = localStorage.getItem(TOKEN_KEY) || '';
        if (!token) return '';
        try {
            const decoded = atob(token);
            const tokenUser = (decoded.split(':')[0] || '').trim().toLowerCase();
            if (tokenUser && u && tokenUser !== u) {
                localStorage.removeItem(TOKEN_KEY);
                return '';
            }
        } catch (e) {
            localStorage.removeItem(TOKEN_KEY);
            return '';
        }
        return token;
    }

    async function refreshAuthToken(u) {
        if (!isBackendActive || !u) return false;
        localStorage.removeItem(TOKEN_KEY);
        try {
            const res = await fetchWithTimeout(API_BASE + '/api/auth/select', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: u }),
                cache: 'no-store'
            }, 6000);
            if (res.ok) {
                const data = await res.json().catch(() => ({}));
                if (data && data.success && data.token) {
                    localStorage.setItem(TOKEN_KEY, data.token);
                    return true;
                }
            }
        } catch (e) { }
        return false;
    }

    function scheduleDirtyFlush(delayMs = 2000) {
        if (dirtyFlushTimer) return;
        dirtyFlushTimer = setTimeout(async () => {
            dirtyFlushTimer = null;
            const u = getActiveUser();
            if (isBackendActive && isDbConnected && u) {
                await flushDirtyOps(u);
            }
        }, delayMs);
    }

    async function flushDirtyOps(u) {
        if (!isBackendActive || !isDbConnected || !u) return false;
        const ops = getDirtyOps(u);
        const keys = Object.keys(ops);
        if (!keys.length) return true;

        const items = {};
        const deletedKeys = [];
        const sentSeqs = {};
        keys.forEach(k => {
            const entry = ops[k];
            if (!entry) return;
            sentSeqs[k] = entry.seq;
            if (entry.op === 'del') deletedKeys.push(k);
            else items[k] = entry.val;
        });

        try {
            const res = await fetchWithTimeout(API_BASE + '/api/data/' + encodeURIComponent(u) + '/batch', {
                method: 'POST',
                headers: getHeaders(),
                body: JSON.stringify({ items, deletedKeys }),
                cache: 'no-store'
            }, 12000);

            if (res.status === 401 || res.status === 403) {
                const refreshed = await refreshAuthToken(u);
                if (refreshed) return flushDirtyOps(u);
                return false;
            }

            if (res.ok) {
                const data = await res.json().catch(() => ({}));
                if (data && data.success !== false) {
                    const known = getKnownCloudKeys(u);
                    Object.keys(sentSeqs).forEach(k => {
                        clearDirtyOpIfSeq(u, k, sentSeqs[k]);
                        if (ops[k] && ops[k].op === 'del') known.delete(k);
                        else known.add(k);
                    });
                    saveKnownCloudKeys(u, known);
                    return true;
                }
            }
        } catch (e) { }
        scheduleDirtyFlush(3000);
        return false;
    }

    async function processSaveQueue(u, key) {
        if (!isBackendActive || !isDbConnected || !u) {
            scheduleDirtyFlush(2500);
            return false;
        }
        const item = pendingSaveQueue[key];
        if (!item || item.inFlight) return true;
        item.inFlight = true;
        const valToSend = item.val;
        const seqToSend = item.seq;
        let savedOk = false;
        try {
            let res = await fetchWithTimeout(API_BASE + '/api/data/' + encodeURIComponent(u) + '/' + encodeURIComponent(key), {
                method: 'POST',
                headers: getHeaders(),
                body: JSON.stringify({ value: valToSend }),
                cache: 'no-store'
            }, 10000);

            if (res.status === 401 || res.status === 403) {
                const refreshed = await refreshAuthToken(u);
                if (refreshed) {
                    res = await fetchWithTimeout(API_BASE + '/api/data/' + encodeURIComponent(u) + '/' + encodeURIComponent(key), {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify({ value: valToSend }),
                        cache: 'no-store'
                    }, 10000);
                }
            }

            if (res.ok) {
                const data = await res.json().catch(() => ({}));
                if (data && data.success !== false) {
                    savedOk = true;
                    clearDirtyOpIfSeq(u, key, seqToSend);
                    addKnownCloudKey(u, key);
                }
            }
        } catch (e) {
        } finally {
            if (pendingSaveQueue[key]) {
                pendingSaveQueue[key].inFlight = false;
                if (pendingSaveQueue[key].seq !== seqToSend) {
                    processSaveQueue(u, key);
                } else {
                    delete pendingSaveQueue[key];
                }
            }
            if (!savedOk) {
                scheduleDirtyFlush(2500);
            }
        }
        return savedOk;
    }

    function flushPendingQueue() {
        const u = getActiveUser();
        if (!isBackendActive || !isDbConnected || !u) return;
        const ops = getDirtyOps(u);
        const items = {};
        const deletedKeys = [];
        Object.keys(ops).forEach(k => {
            if (ops[k].op === 'del') deletedKeys.push(k);
            else items[k] = ops[k].val;
        });
        Object.keys(pendingSaveQueue).forEach(k => {
            if (pendingSaveQueue[k] && !(k in items)) items[k] = pendingSaveQueue[k].val;
        });
        if (!Object.keys(items).length && !deletedKeys.length) return;
        try {
            const payload = JSON.stringify({ items, deletedKeys });
            if (payload.length <= 60000) {
                fetch(API_BASE + '/api/data/' + encodeURIComponent(u) + '/batch', {
                    method: 'POST',
                    headers: getHeaders(),
                    body: payload,
                    keepalive: true
                }).catch(() => { });
                return;
            }
            // If combined batch > 60KB keepalive limit, send individual dirty items <= 60KB so primary edits still flush
            Object.keys(items).forEach(k => {
                try {
                    const single = JSON.stringify({ value: items[k] });
                    if (single.length <= 60000) {
                        fetch(API_BASE + '/api/data/' + encodeURIComponent(u) + '/' + encodeURIComponent(k), {
                            method: 'POST',
                            headers: getHeaders(),
                            body: single,
                            keepalive: true
                        }).catch(() => { });
                    }
                } catch (e) { }
            });
        } catch (e) { }
    }

    if (typeof window !== 'undefined') {
        window.addEventListener('pagehide', flushPendingQueue);
        window.addEventListener('beforeunload', flushPendingQueue);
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
        const u = getActiveUser();
        const token = getValidTokenForUser(u);
        if (token) headers['Authorization'] = 'Bearer ' + token;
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
                b.onclick = () => {
                    if (window.AppAPI) AppAPI.handleExcelClick();
                };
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
            localStorage.removeItem(TOKEN_KEY);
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

            if (!isBackendActive || !isDbConnected || !u) return null;
            try {
                const res = await fetchWithTimeout(API_BASE + '/api/data/' + encodeURIComponent(u) + '/' + encodeURIComponent(key) + '?_t=' + Date.now(), {
                    headers: getHeaders(),
                    cache: 'no-store'
                }, 8000);
                if (res.ok) {
                    const data = await res.json();
                    if (data.success && data.value !== null && data.value !== undefined) {
                        const strVal = typeof data.value === 'object' ? JSON.stringify(data.value) : String(data.value);
                        localStorage.setItem(prefix + key, strVal);
                        if (u === 'valam') localStorage.setItem(key, strVal);
                        addKnownCloudKey(u, key);
                        return strVal;
                    }
                }
            } catch (e) { }
            return null;
        },

        markLocalDirty: function (key, value) {
            const u = getActiveUser();
            if (!u || !key) return 0;
            recentLocalWrites.set(key, Date.now());
            let parsedVal = value;
            if (typeof value === 'string') {
                try { parsedVal = JSON.parse(value); } catch (e) { parsedVal = value; }
            }
            return markDirtyOp(u, key, 'set', parsedVal);
        },

        set: async function (key, value) {
            const u = getActiveUser();
            if (!u) return false;

            const prefix = `u:${u}:`;
            recentLocalWrites.set(key, Date.now());
            const strVal = typeof value === 'object' ? JSON.stringify(value) : String(value);
            _safeLocalSet(prefix + key, strVal);
            if (u === 'valam' && !key.startsWith('khata_pagar_data')) {
                _safeLocalSet(key, strVal);
            }

            // Immediately broadcast to other tabs on this machine
            try {
                const bc = new BroadcastChannel('khata_sync');
                bc.postMessage({ type: 'day-updated', key: key, senderTab: TAB_ID });
            } catch (e) { }

            let parsedVal = value;
            if (typeof value === 'string') {
                try { parsedVal = JSON.parse(value); } catch (e) { parsedVal = value; }
            }

            const seq = markDirtyOp(u, key, 'set', parsedVal);

            if (!isBackendActive || !isDbConnected) {
                this._scheduleReconnect && this._scheduleReconnect();
                return false;
            }

            if (!pendingSaveQueue[key]) {
                pendingSaveQueue[key] = { val: parsedVal, seq, inFlight: false };
            } else {
                pendingSaveQueue[key].val = parsedVal;
                pendingSaveQueue[key].seq = seq;
            }

            return processSaveQueue(u, key);
        },

        remove: async function (key) {
            const u = getActiveUser();
            if (!u) return false;

            const prefix = `u:${u}:`;
            recentLocalWrites.set(key, Date.now());
            localStorage.removeItem(prefix + key);
            if (u === 'valam') {
                localStorage.removeItem(key);
            }

            // Broadcast key removal to other tabs on this machine
            try {
                const bc = new BroadcastChannel('khata_sync');
                bc.postMessage({ type: 'day-updated', key: key, deleted: true, senderTab: TAB_ID });
            } catch (e) { }

            const seq = markDirtyOp(u, key, 'del', null);

            if (!isBackendActive || !isDbConnected) {
                this._scheduleReconnect && this._scheduleReconnect();
                return false;
            }
            try {
                let res = await fetchWithTimeout(API_BASE + '/api/data/' + encodeURIComponent(u) + '/' + encodeURIComponent(key), {
                    method: 'DELETE',
                    headers: getHeaders(),
                    cache: 'no-store'
                }, 8000);
                if (res.status === 401 || res.status === 403) {
                    const refreshed = await refreshAuthToken(u);
                    if (refreshed) {
                        res = await fetchWithTimeout(API_BASE + '/api/data/' + encodeURIComponent(u) + '/' + encodeURIComponent(key), {
                            method: 'DELETE',
                            headers: getHeaders(),
                            cache: 'no-store'
                        }, 8000);
                    }
                }
                if (res.ok) {
                    const data = await res.json().catch(() => ({}));
                    if (data && data.success !== false) {
                        clearDirtyOpIfSeq(u, key, seq);
                        removeKnownCloudKey(u, key);
                        return true;
                    }
                }
            } catch (e) { }
            scheduleDirtyFlush(2500);
            return false;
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

            return Array.from(keySet);
        },

        // ── PERSISTENT DELETION TOMBSTONES ──
        getDeletedIdsSet: function () {
            const u = getActiveUser() || 'valam';
            const prefix = `u:${u}:`;
            let raw = localStorage.getItem(prefix + 'khata:deleted_ids');
            if (raw === null && u === 'valam') raw = localStorage.getItem('khata:deleted_ids');
            if (raw) {
                try {
                    const arr = JSON.parse(raw);
                    if (Array.isArray(arr)) return new Set(arr.map(String));
                } catch (e) { }
            }
            return new Set();
        },

        saveDeletedIdsSet: function (set) {
            const u = getActiveUser() || 'valam';
            const prefix = `u:${u}:`;
            const arr = Array.from(set || []);
            const str = JSON.stringify(arr);
            try {
                localStorage.setItem(prefix + 'khata:deleted_ids', str);
                if (u === 'valam') localStorage.setItem('khata:deleted_ids', str);
            } catch (e) { }
            if (this.set) {
                this.set('khata:deleted_ids', arr);
            }
        },

        getDeletedNamesSet: function () {
            const u = getActiveUser() || 'valam';
            const prefix = `u:${u}:`;
            let raw = localStorage.getItem(prefix + 'khata:deleted_names');
            if (raw === null && u === 'valam') raw = localStorage.getItem('khata:deleted_names');
            if (raw) {
                try {
                    const arr = JSON.parse(raw);
                    if (Array.isArray(arr)) return new Set(arr.map(x => String(x || '').trim().toLowerCase()).filter(Boolean));
                } catch (e) { }
            }
            return new Set();
        },

        saveDeletedNamesSet: function (set) {
            const u = getActiveUser() || 'valam';
            const prefix = `u:${u}:`;
            const arr = Array.from(set || []);
            const str = JSON.stringify(arr);
            try {
                localStorage.setItem(prefix + 'khata:deleted_names', str);
                if (u === 'valam') localStorage.setItem('khata:deleted_names', str);
            } catch (e) { }
            if (this.set) {
                this.set('khata:deleted_names', arr);
            }
        },

        // Smart non-destructive bidirectional merge: ensures local entries are never wiped by older remote data,
        // while strictly respecting deletion tombstones so deleted items/names never reappear.
        smartMergeValue: function (key, localVal, remoteVal) {
            let lParsed = localVal;
            if (typeof localVal === 'string') {
                try { lParsed = JSON.parse(localVal); } catch (e) { lParsed = localVal; }
            }
            let rParsed = remoteVal;
            if (typeof remoteVal === 'string') {
                try { rParsed = JSON.parse(remoteVal); } catch (e) { rParsed = remoteVal; }
            }

            // Deleted tombstones: union them so deletions across all devices are merged & preserved
            if (key === 'khata:deleted_ids') {
                const s = new Set();
                if (Array.isArray(lParsed)) lParsed.forEach(x => { if (x) s.add(String(x)); });
                if (Array.isArray(rParsed)) rParsed.forEach(x => { if (x) s.add(String(x)); });
                return Array.from(s);
            }
            if (key === 'khata:deleted_names') {
                const s = new Set();
                if (Array.isArray(lParsed)) lParsed.forEach(x => { if (x) s.add(String(x).trim().toLowerCase()); });
                if (Array.isArray(rParsed)) rParsed.forEach(x => { if (x) s.add(String(x).trim().toLowerCase()); });
                return Array.from(s);
            }
            if (key === 'khata:deleted_history') {
                const histMap = new Map();
                if (Array.isArray(lParsed)) lParsed.forEach(e => { if (e && e.hid) histMap.set(e.hid, e); });
                if (Array.isArray(rParsed)) rParsed.forEach(e => { if (e && e.hid && !histMap.has(e.hid)) histMap.set(e.hid, e); });
                const combined = Array.from(histMap.values());
                combined.sort((a, b) => new Date(b.deletedAt || 0) - new Date(a.deletedAt || 0));
                return combined.slice(0, 500);
            }

            const delIds = this.getDeletedIdsSet();
            const delNames = this.getDeletedNamesSet();

            // If localVal is absent/empty, filter remoteVal against tombstones before adopting
            if (localVal === null || localVal === undefined || localVal === '') {
                if (remoteVal === null || remoteVal === undefined || remoteVal === '') return null;
                if (Array.isArray(rParsed)) {
                    if (key.includes('workers') || key.includes('categories') || key.includes('masters')) {
                        return rParsed.filter(x => typeof x === 'string' && x.trim() && !delNames.has(x.trim().toLowerCase()));
                    }
                    if (key.includes('master_entries') || key.includes('accounts') || key.startsWith('khata:acc:')) {
                        return rParsed.filter(item => {
                            if (!item) return false;
                            const nameKey = (item.name || '').trim().toLowerCase();
                            const idKey = String(item.id || '').trim();
                            if (nameKey && delNames.has(nameKey)) return false;
                            if (idKey && delIds.has(idKey)) return false;
                            return true;
                        });
                    }
                    return rParsed.filter(item => {
                        if (item && typeof item === 'object') {
                            const nameKey = (item.name || '').trim().toLowerCase();
                            const idKey = String(item.id || '').trim();
                            if (nameKey && delNames.has(nameKey)) return false;
                            if (idKey && delIds.has(idKey)) return false;
                        }
                        return true;
                    });
                }
                if (key.startsWith('khata:day:') && typeof rParsed === 'object') {
                    const cleanArr = arr => (arr || []).filter(e => {
                        if (!e) return false;
                        const idStr = String(e.id || '').trim();
                        const nameStr = (e.name || '').trim().toLowerCase();
                        if (idStr && delIds.has(idStr)) return false;
                        if (nameStr && delNames.has(nameStr)) return false;
                        return true;
                    });
                    return {
                        income: cleanArr(rParsed.income),
                        expense: cleanArr(rParsed.expense)
                    };
                }
                return remoteVal;
            }

            if (remoteVal === null || remoteVal === undefined || remoteVal === '') return localVal;

            // String arrays (e.g. workers, categories, masters)
            if (Array.isArray(lParsed) && Array.isArray(rParsed)) {
                if (key.includes('workers') || key.includes('categories') || key.includes('masters')) {
                    const set = new Set();
                    [...rParsed, ...lParsed].forEach(item => {
                        if (typeof item === 'string' && item.trim()) {
                            const trimmed = item.trim();
                            if (!delNames.has(trimmed.toLowerCase())) {
                                set.add(trimmed);
                            }
                        }
                    });
                    return Array.from(set);
                }
                // Array of objects with name or id (e.g. master_entries, accounts, khata:acc:*)
                if (key.includes('master_entries') || key.includes('accounts') || key.startsWith('khata:acc:')) {
                    const isLedger = key.startsWith('khata:acc:');
                    const getObjKey = (item) => {
                        if (isLedger) {
                            return String(item.id || `${item.date || ''}|${item.aavak || 0}|${item.javak || 0}|${item.note || ''}`).trim().toLowerCase();
                        }
                        return String(item.name || item.id || '').trim().toLowerCase();
                    };
                    const map = new Map();
                    rParsed.forEach(item => {
                        if (!item) return;
                        const nameKey = (item.name || '').trim().toLowerCase();
                        const idKey = String(item.id || '').trim();
                        if (nameKey && delNames.has(nameKey)) return;
                        if (idKey && delIds.has(idKey)) return;
                        const k = getObjKey(item);
                        if (k) map.set(k, item);
                    });
                    lParsed.forEach(item => {
                        if (!item) return;
                        const nameKey = (item.name || '').trim().toLowerCase();
                        const idKey = String(item.id || '').trim();
                        if (nameKey && delNames.has(nameKey)) return;
                        if (idKey && delIds.has(idKey)) return;
                        const k = getObjKey(item);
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
                    if (item && typeof item === 'object') {
                        const idKey = String(item.id || '').trim();
                        const nameKey = (item.name || '').trim().toLowerCase();
                        if (idKey && delIds.has(idKey)) return;
                        if (nameKey && delNames.has(nameKey)) return;
                    }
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
                    (remoteArr || []).forEach(e => {
                        if (!e) return;
                        const idStr = String(e.id || '').trim();
                        const nameStr = (e.name || '').trim().toLowerCase();
                        if (idStr && delIds.has(idStr)) return;
                        if (nameStr && delNames.has(nameStr)) return;
                        if (e.id) map.set(e.id, e);
                    });
                    (localArr || []).forEach(e => {
                        if (!e) return;
                        const idStr = String(e.id || '').trim();
                        const nameStr = (e.name || '').trim().toLowerCase();
                        if (idStr && delIds.has(idStr)) return;
                        if (nameStr && delNames.has(nameStr)) return;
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
                const filterTombstonedSlips = (slips) => {
                    if (!Array.isArray(slips)) return [];
                    return slips.map((s, i) => {
                        if (!s || (s.name && delNames.has(s.name.trim().toLowerCase()))) {
                            return { ...(s || {}), slipNo: (s && s.slipNo) || (i + 1), name: '', duties: [], upad: [] };
                        }
                        return s;
                    });
                };

                const cleanDuties = dutiesObj => {
                    if (!dutiesObj || typeof dutiesObj !== 'object') return {};
                    const cleaned = {};
                    Object.keys(dutiesObj).forEach(wName => {
                        if (!delNames.has(wName.trim().toLowerCase())) {
                            cleaned[wName] = dutiesObj[wName];
                        }
                    });
                    return cleaned;
                };

                // When local device has an edited snapshot (lParsed), preserve its authoritative
                // slip order/clears and ratesData rather than resurrecting old remote slots.
                const hasLocalOpSlips = Array.isArray(lParsed.opSlipsData) && lParsed.opSlipsData.length > 0;
                const hasLocalFixSlips = Array.isArray(lParsed.fixSlipsData) && lParsed.fixSlipsData.length > 0;
                const hasLocalRates = Array.isArray(lParsed.ratesData);

                return {
                    globalCompanyName: lParsed.globalCompanyName || rParsed.globalCompanyName || 'TAPU FAB',
                    ratesData: hasLocalRates ? lParsed.ratesData : (rParsed.ratesData || []),
                    opSlipsData: filterTombstonedSlips(hasLocalOpSlips ? lParsed.opSlipsData : (rParsed.opSlipsData || [])),
                    fixSlipsData: filterTombstonedSlips(hasLocalFixSlips ? lParsed.fixSlipsData : (rParsed.fixSlipsData || [])),
                    opWorkerDuties: cleanDuties({ ...(rParsed.opWorkerDuties || {}), ...(lParsed.opWorkerDuties || {}) }),
                    fixWorkerDuties: cleanDuties({ ...(rParsed.fixWorkerDuties || {}), ...(lParsed.fixWorkerDuties || {}) }),
                    excludedOpWorkers: Array.isArray(lParsed.excludedOpWorkers) ? lParsed.excludedOpWorkers : (Array.isArray(rParsed.excludedOpWorkers) ? rParsed.excludedOpWorkers : []),
                    excludedFixWorkers: Array.isArray(lParsed.excludedFixWorkers) ? lParsed.excludedFixWorkers : (Array.isArray(rParsed.excludedFixWorkers) ? rParsed.excludedFixWorkers : []),
                    _updatedAt: Math.max(Number(lParsed._updatedAt) || 0, Number(rParsed._updatedAt) || 0) || Date.now()
                };
            }

            if (typeof lParsed === 'object' && lParsed !== null) {
                return { ...(rParsed || {}), ...lParsed };
            }

            return (localVal !== null && localVal !== undefined && String(localVal).trim() !== '') ? localVal : remoteVal;
        },

        // Full cloud sync: cloud is authoritative for clean keys; only unsynced dirty local ops merge & push
        syncUserDataFromBackend: async function () {
            const u = getActiveUser();
            if (!isBackendActive || !isDbConnected || !u) return false;

            try {
                // First flush any unsynced local writes/deletes from this device
                await flushDirtyOps(u);

                let res = await fetchWithTimeout(API_BASE + '/api/data/' + encodeURIComponent(u) + '?_t=' + Date.now(), {
                    headers: getHeaders(),
                    cache: 'no-store'
                }, 12000);

                if (res.status === 401 || res.status === 403) {
                    const refreshed = await refreshAuthToken(u);
                    if (refreshed) {
                        res = await fetchWithTimeout(API_BASE + '/api/data/' + encodeURIComponent(u) + '?_t=' + Date.now(), {
                            headers: getHeaders(),
                            cache: 'no-store'
                        }, 12000);
                    }
                }

                if (!res.ok) return false;
                const data = await res.json();
                if (!data || !data.success || !data.data) return false;

                const prefix = `u:${u}:`;
                const remoteData = data.data;
                const dirtyOps = getDirtyOps(u);
                const knownKeys = getKnownCloudKeys(u);
                const payloadToPush = {};
                const deletedKeysToPush = [];
                const changedKeys = [];
                const hasRemoteData = Object.keys(remoteData).length > 0;

                const setLocalKey = (k, val) => {
                    const strVal = (val !== null && typeof val === 'object') ? JSON.stringify(val) : String(val);
                    const prev = localStorage.getItem(prefix + k);
                    _safeLocalSet(prefix + k, strVal);
                    if (u === 'valam' && !k.startsWith('khata_pagar_data')) _safeLocalSet(k, strVal);
                    if (prev !== strVal) changedKeys.push(k);
                };

                const delLocalKey = (k) => {
                    const had = localStorage.getItem(prefix + k) !== null || (u === 'valam' && localStorage.getItem(k) !== null);
                    localStorage.removeItem(prefix + k);
                    if (u === 'valam') localStorage.removeItem(k);
                    if (had) changedKeys.push(k);
                };

                // 0. Reconcile deleted tombstones first
                ['khata:deleted_ids', 'khata:deleted_names'].forEach(tKey => {
                    const rVal = remoteData[tKey];
                    const curLocal = localStorage.getItem(prefix + tKey) || (u === 'valam' ? localStorage.getItem(tKey) : null);
                    if (dirtyOps[tKey] && dirtyOps[tKey].op === 'set') {
                        const merged = rVal !== undefined ? this.smartMergeValue(tKey, curLocal, rVal) : JSON.parse(curLocal || '[]');
                        setLocalKey(tKey, merged);
                        payloadToPush[tKey] = merged;
                    } else if (rVal !== undefined && rVal !== null) {
                        setLocalKey(tKey, rVal);
                    } else if (knownKeys.has(tKey)) {
                        delLocalKey(tKey);
                    }
                });

                const hasDirtyTombstones = Boolean(dirtyOps['khata:deleted_ids'] || dirtyOps['khata:deleted_names']);

                // 1. Reconcile all keys present in cloud
                Object.keys(remoteData).forEach(k => {
                    if (k === 'khata:deleted_ids' || k === 'khata:deleted_names') return;
                    if (!isSyncableDataKey(k)) return;

                    const rVal = remoteData[k];
                    const dOp = dirtyOps[k];
                    let protectedLocalPagar = null;
                    if (k.startsWith('khata_pagar_data') && rVal !== null && rVal !== undefined) {
                        const localRawCheck = localStorage.getItem(prefix + k) || (u === 'valam' ? localStorage.getItem(k) : null);
                        if (localRawCheck) {
                            try {
                                const lp = JSON.parse(localRawCheck);
                                const rp = typeof rVal === 'string' ? JSON.parse(rVal) : rVal;
                                if (lp && typeof lp === 'object' && lp._updatedAt && (!rp || typeof rp !== 'object' || !rp._updatedAt || Number(lp._updatedAt) > Number(rp._updatedAt))) {
                                    protectedLocalPagar = lp;
                                }
                            } catch (e) { }
                        }
                    }

                    if (dOp) {
                        if (dOp.op === 'del') {
                            delLocalKey(k);
                            deletedKeysToPush.push(k);
                        } else {
                            const localRaw = localStorage.getItem(prefix + k) || (u === 'valam' ? localStorage.getItem(k) : null);
                            const finalVal = (localRaw !== null && localRaw !== undefined)
                                ? this.smartMergeValue(k, localRaw, rVal)
                                : this.smartMergeValue(k, null, rVal);
                            setLocalKey(k, finalVal);
                            payloadToPush[k] = finalVal;
                        }
                    } else if (protectedLocalPagar) {
                        setLocalKey(k, protectedLocalPagar);
                        payloadToPush[k] = protectedLocalPagar;
                    } else {
                        // Cloud is authoritative for clean local keys (adopts new, edited, and deleted items cleanly!)
                        const finalVal = hasDirtyTombstones ? this.smartMergeValue(k, null, rVal) : rVal;
                        setLocalKey(k, finalVal);
                        if (hasDirtyTombstones) {
                            const strFinal = typeof finalVal === 'object' ? JSON.stringify(finalVal) : String(finalVal);
                            const strR = typeof rVal === 'object' ? JSON.stringify(rVal) : String(rVal);
                            if (strFinal !== strR) payloadToPush[k] = finalVal;
                        }
                    }
                });

                // 2. Reconcile local keys NOT present in remoteData
                const localKeysSet = new Set();
                for (let i = 0; i < localStorage.length; i++) {
                    const lk = localStorage.key(i);
                    if (!lk) continue;
                    if (lk.startsWith(prefix)) {
                        localKeysSet.add(lk.slice(prefix.length));
                    } else if (u === 'valam' && isSyncableDataKey(lk)) {
                        localKeysSet.add(lk);
                    }
                }

                const delIds = this.getDeletedIdsSet();
                const delNames = this.getDeletedNamesSet();

                localKeysSet.forEach(bareKey => {
                    if (!isSyncableDataKey(bareKey)) return;
                    if (bareKey in remoteData) return;

                    const dOp = dirtyOps[bareKey];
                    if (dOp) {
                        if (dOp.op === 'del') {
                            delLocalKey(bareKey);
                            deletedKeysToPush.push(bareKey);
                        } else {
                            payloadToPush[bareKey] = dOp.val;
                        }
                        return;
                    }

                    // Key was previously synced from/to cloud and is now gone on server -> deleted on another device!
                    if (knownKeys.has(bareKey)) {
                        delLocalKey(bareKey);
                        return;
                    }

                    // Key not in knownKeys and not dirty:
                    // If server already has data, don't resurrect orphaned/tombstoned accounts
                    if (hasRemoteData && bareKey.startsWith('khata:acc:')) {
                        const accId = bareKey.slice('khata:acc:'.length);
                        const accNameLower = accId.startsWith('auto:') ? accId.slice(5).trim().toLowerCase() : '';
                        if (delIds.has(accId) || (accNameLower && delNames.has(accNameLower))) {
                            delLocalKey(bareKey);
                            return;
                        }
                    }

                    const rawVal = localStorage.getItem(prefix + bareKey) || (u === 'valam' ? localStorage.getItem(bareKey) : null);
                    if (rawVal === null || rawVal === undefined) return;
                    let parsed = rawVal;
                    try { parsed = JSON.parse(rawVal); } catch (e) { }

                    // Upload genuine unseeded local data (e.g. first-time cloud migration)
                    payloadToPush[bareKey] = parsed;
                });

                // 3. Push only genuinely new/dirty merged changes
                if (Object.keys(payloadToPush).length > 0 || deletedKeysToPush.length > 0) {
                    const batchRes = await fetchWithTimeout(API_BASE + '/api/data/' + encodeURIComponent(u) + '/batch', {
                        method: 'POST',
                        headers: getHeaders(),
                        body: JSON.stringify({ items: payloadToPush, deletedKeys: deletedKeysToPush }),
                        cache: 'no-store'
                    }, 12000).catch(() => null);

                    if (batchRes && batchRes.ok) {
                        Object.keys(payloadToPush).forEach(k => {
                            if (dirtyOps[k]) clearDirtyOpIfSeq(u, k, dirtyOps[k].seq);
                        });
                        deletedKeysToPush.forEach(k => {
                            if (dirtyOps[k]) clearDirtyOpIfSeq(u, k, dirtyOps[k].seq);
                        });
                    }
                }

                // 4. Update known cloud key set
                const nextKnown = new Set(Object.keys(remoteData));
                Object.keys(payloadToPush).forEach(k => nextKnown.add(k));
                deletedKeysToPush.forEach(k => nextKnown.delete(k));
                saveKnownCloudKeys(u, nextKnown);

                initialSyncDone = true;
                if (data.serverTime) lastSyncTime = data.serverTime;

                if (changedKeys.length > 0 || !this._notifiedOnce) {
                    this._notifiedOnce = true;
                    this.notifySyncListeners(changedKeys.length > 0 ? changedKeys : Object.keys(remoteData));
                }
                return true;
            } catch (e) {
                return false;
            }
        },

        _scheduleReconnect: function () {
            if (reconnectTimer) return;
            reconnectTimer = setInterval(async () => {
                if (isBackendActive && isDbConnected) {
                    clearInterval(reconnectTimer);
                    reconnectTimer = null;
                    return;
                }
                await this._probeAndConnect();
            }, 4000);
        },

        _probeAndConnect: async function () {
            const loc = window.location;
            const isHttps = loc.protocol === 'https:' || loc.hostname.includes('vercel.app');
            const isHttpDirect = loc.protocol === 'http:' && loc.hostname;
            const candidates = isHttps
                ? ['']
                : (isHttpDirect
                    ? ['', API_BASE, loc.protocol + '//' + loc.hostname + ':5000', 'http://localhost:5000']
                    : [API_BASE, 'http://localhost:5000', '']
                ).filter((v, idx, arr) => v !== null && v !== undefined && arr.indexOf(v) === idx);

            let connectedCandidate = null;
            let healthData = null;

            for (const cand of candidates) {
                try {
                    const url = (cand ? cand : '') + '/api/health?_t=' + Date.now();
                    const timeoutMs = cand === '' ? 9000 : 2500;
                    const res = await fetchWithTimeout(url, { method: 'GET', cache: 'no-store' }, timeoutMs);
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
                try {
                    if (connectedCandidate) localStorage.setItem('app_server_url', connectedCandidate);
                    else localStorage.removeItem('app_server_url');
                } catch (e) { }

                isBackendActive = true;
                isConfigured = Boolean(healthData.configured);
                const dbState = healthData.database;
                isDbConnected = dbState === 'connected' || dbState === 'fallback_cloud_ready';

                if (dbState === 'not_configured') {
                    this.updateStatusBadge('synced');
                    return false;
                }

                this.updateStatusBadge(isDbConnected ? 'synced' : 'offline', isDbConnected ? null : 'Offline (Local Only)');

                if (isDbConnected) {
                    if (reconnectTimer) { clearInterval(reconnectTimer); reconnectTimer = null; }
                    await this.syncUserDataFromBackend();
                    this.startPeriodicSync();
                    return true;
                } else {
                    this._scheduleReconnect();
                    return false;
                }
            } else {
                isBackendActive = false;
                isDbConnected = false;
                this.updateStatusBadge('offline', 'Offline (Local Only)');
                this._scheduleReconnect();
                return false;
            }
        },

        startPeriodicSync: function () {
            if (syncInterval) clearInterval(syncInterval);
            // Ultra-responsive 2-second polling for automatic sync across devices
            syncInterval = setInterval(() => {
                this.pollSync();
            }, 2000);

            // Instant sync on window focus, wake-up, or network recovery
            if (!this._listenersBound) {
                this._listenersBound = true;
                let _lastScrollTs = 0;
                window.addEventListener('scroll', () => { _lastScrollTs = Date.now(); }, { passive: true });
                window.addEventListener('focus', () => {
                    if (Date.now() - _lastScrollTs < 1500) return;
                    if (isBackendActive && isDbConnected) this.pollSync();
                    else this._probeAndConnect();
                });
                document.addEventListener('visibilitychange', () => {
                    if (document.visibilityState === 'visible') {
                        if (Date.now() - _lastScrollTs < 1500) return;
                        if (isBackendActive && isDbConnected) this.pollSync();
                        else this._probeAndConnect();
                    }
                });
                window.addEventListener('online', () => {
                    if (isBackendActive && isDbConnected) this.pollSync();
                    else this._probeAndConnect();
                });
            }
        },

        pollSync: async function () {
            const u = getActiveUser();
            if (!isBackendActive || !isDbConnected || !u || isSyncing) return;

            try {
                isSyncing = true;

                // Ensure full initial sync succeeded before using delta ?since=
                if (!initialSyncDone) {
                    await this.syncUserDataFromBackend();
                    return;
                }

                // Flush any pending dirty writes first
                await flushDirtyOps(u);

                const pollStartedAt = Date.now();
                let url = API_BASE + '/api/data/' + encodeURIComponent(u) + '/sync?_t=' + pollStartedAt;
                if (lastSyncTime) {
                    url += '&since=' + encodeURIComponent(lastSyncTime);
                }

                let res = await fetchWithTimeout(url, { headers: getHeaders(), cache: 'no-store' }, 8000);
                if (res.status === 401 || res.status === 403) {
                    const refreshed = await refreshAuthToken(u);
                    if (refreshed) {
                        res = await fetchWithTimeout(url, { headers: getHeaders(), cache: 'no-store' }, 8000);
                    }
                }
                if (!res.ok) return;

                const json = await res.json();
                if (!json || !json.success || !json.data) return;

                const keys = Object.keys(json.data);
                const prefix = `u:${u}:`;
                const dirtyOps = getDirtyOps(u);
                const knownKeys = getKnownCloudKeys(u);
                const appliedKeys = [];

                const applyRemoteVal = (k, val) => {
                    const strVal = (val !== null && typeof val === 'object') ? JSON.stringify(val) : String(val);
                    const prev = localStorage.getItem(prefix + k);
                    _safeLocalSet(prefix + k, strVal);
                    if (u === 'valam' && !k.startsWith('khata_pagar_data')) _safeLocalSet(k, strVal);
                    knownKeys.add(k);
                    if (prev !== strVal) appliedKeys.push(k);
                };

                // 0. Process remote tombstones first if not dirty locally
                ['khata:deleted_ids', 'khata:deleted_names'].forEach(tKey => {
                    if (json.data[tKey] !== undefined && !dirtyOps[tKey] && !pendingSaveQueue[tKey]) {
                        const lastWrite = recentLocalWrites.get(tKey) || 0;
                        if (lastWrite < pollStartedAt - 2500) {
                            applyRemoteVal(tKey, json.data[tKey]);
                        }
                    }
                });

                // 1. Apply updated remote keys verbatim unless this device has an unsaved/active local write on that key
                keys.forEach(k => {
                    if (k === 'khata:deleted_ids' || k === 'khata:deleted_names') return;
                    if (!isSyncableDataKey(k)) return;
                    if (pendingSaveQueue[k] || dirtyOps[k]) return;
                    const lastWrite = recentLocalWrites.get(k) || 0;
                    if (lastWrite >= pollStartedAt - 2500) return;

                    if (k.startsWith('khata_pagar_data') && json.data[k] !== null && json.data[k] !== undefined) {
                        const localRawCheck = localStorage.getItem(prefix + k) || (u === 'valam' ? localStorage.getItem(k) : null);
                        if (localRawCheck) {
                            try {
                                const lp = JSON.parse(localRawCheck);
                                const rv = typeof json.data[k] === 'string' ? JSON.parse(json.data[k]) : json.data[k];
                                if (lp && typeof lp === 'object' && lp._updatedAt && (!rv || typeof rv !== 'object' || !rv._updatedAt || Number(lp._updatedAt) > Number(rv._updatedAt))) {
                                    markDirtyOp(u, k, 'set', lp);
                                    scheduleDirtyFlush(200);
                                    return;
                                }
                            } catch (e) { }
                        }
                    }

                    applyRemoteVal(k, json.data[k]);
                });

                // 2. Propagate remote key deletions (when server provides active allKeys list)
                if (Array.isArray(json.allKeys)) {
                    const remoteKeySet = new Set(json.allKeys);
                    const localToCheck = new Set();
                    for (let i = 0; i < localStorage.length; i++) {
                        const lk = localStorage.key(i);
                        if (!lk) continue;
                        if (lk.startsWith(prefix)) localToCheck.add(lk.slice(prefix.length));
                        else if (u === 'valam' && isSyncableDataKey(lk)) localToCheck.add(lk);
                    }
                    localToCheck.forEach(k => {
                        if (!isSyncableDataKey(k)) return;
                        if (remoteKeySet.has(k)) return;
                        if (pendingSaveQueue[k] || dirtyOps[k]) return;
                        const lastWrite = recentLocalWrites.get(k) || 0;
                        if (lastWrite >= pollStartedAt - 2500) return;
                        if (knownKeys.has(k)) {
                            localStorage.removeItem(prefix + k);
                            if (u === 'valam') localStorage.removeItem(k);
                            knownKeys.delete(k);
                            appliedKeys.push(k);
                        }
                    });
                    remoteKeySet.forEach(k => knownKeys.add(k));
                }

                saveKnownCloudKeys(u, knownKeys);

                if (appliedKeys.length > 0) {
                    this.notifySyncListeners(appliedKeys);
                    try {
                        const bc = new BroadcastChannel('khata_sync');
                        bc.postMessage({ type: 'day-updated', keys: appliedKeys, senderTab: TAB_ID });
                    } catch (e) { }
                    this.updateStatusBadge('synced', 'Synced across devices');
                }

                // Clean stale entries from recentLocalWrites
                const now = Date.now();
                recentLocalWrites.forEach((ts, k) => { if (now - ts > 15000) recentLocalWrites.delete(k); });
                if (json.serverTime) lastSyncTime = json.serverTime;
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
            if (typeof updateHeaderLockBtn === 'function') updateHeaderLockBtn();
        },

        init: async function () {
            // Auto ensure Valam is set if no user
            getActiveUser();

            // Check & enforce local device lock immediately before data renders
            if (typeof enforceInitialLockShield === 'function') enforceInitialLockShield();

            // Render modal and widget
            renderAccountWidget();
            renderAccountModal();
            if (typeof ensureHeaderLockBtn === 'function') ensureHeaderLockBtn();
            this.updateUi();

            await this._probeAndConnect();
            if (typeof syncServerLockStatus === 'function') await syncServerLockStatus();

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

            // 1. Client-side export (preferred when SheetJS is loaded: includes full localStorage + cloud data, Khata Book, and exact date filtering)
            if (window.XLSX) {
                try {
                    const dataMap = collectUserDataMap(u);
                    // Also merge latest cloud keys if backend is online so nothing from other devices is missed
                    if (isBackendActive && isDbConnected) {
                        try {
                            const res = await fetch(API_BASE + '/api/data/' + encodeURIComponent(u), { headers: getHeaders() });
                            if (res.ok) {
                                const json = await res.json();
                                if (json && json.success && json.data) {
                                    Object.keys(json.data).forEach(k => {
                                        if (!(k in dataMap)) {
                                            dataMap[k] = json.data[k];
                                        }
                                    });
                                }
                            }
                        } catch (syncErr) { }
                    }
                    const wb = buildClientSideWorkbook(dataMap, dateFilter);
                    const suffix = dateFilter ? '_' + (dateFilter.fromVal || 'all') + '_to_' + (dateFilter.toVal || 'all') : '';
                    window.XLSX.writeFile(wb, `Expense_Management_${u}${suffix}.xlsx`);
                    downloaded = true;
                    this.updateStatusBadge('synced');
                    showNotificationToast('✅ Excel Generated & Downloaded!' + filterLabel);
                    return true;
                } catch (e2) {
                    console.error('[Client-side Excel export failed, trying server endpoint]', e2);
                }
            }

            // 2. Server download endpoint fallback
            try {
                const token = getToken();
                let url = (API_BASE || '') + '/api/excel/download?username=' + encodeURIComponent(u) + (token ? '&token=' + encodeURIComponent(token) : '');
                if (dateFilter) {
                    if (dateFilter.fromVal) url += '&from=' + encodeURIComponent(dateFilter.fromVal);
                    if (dateFilter.toVal) url += '&to=' + encodeURIComponent(dateFilter.toVal);
                }
                const res = await fetch(url, { headers: getHeaders() });
                if (res.ok) {
                    const blob = await res.blob();
                    const dlUrl = window.URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = dlUrl;
                    const suffix = dateFilter ? '_' + (dateFilter.fromVal || 'all') + '_to_' + (dateFilter.toVal || 'all') : '';
                    a.download = `Expense_Management_${u}${suffix}.xlsx`;
                    document.body.appendChild(a);
                    a.click();
                    a.remove();
                    setTimeout(() => window.URL.revokeObjectURL(dlUrl), 2000);
                    downloaded = true;
                    this.updateStatusBadge('synced');
                    showNotificationToast('✅ Excel Downloaded! (' + a.download + ')');
                    return true;
                }
            } catch (err) {
                console.warn('[Server Excel download error]', err);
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
        },

        // ── DELETED TOMBSTONES & HISTORY HELPERS ──
        getDeletedIds: function () {
            return Array.from(this.getDeletedIdsSet());
        },

        getDeletedNames: function () {
            return Array.from(this.getDeletedNamesSet());
        },

        trackDeletedId: async function (id) {
            if (!id) return;
            const s = this.getDeletedIdsSet();
            s.add(String(id).trim());
            this.saveDeletedIdsSet(s);
        },

        untrackDeletedId: async function (id) {
            if (!id) return;
            const s = this.getDeletedIdsSet();
            s.delete(String(id).trim());
            this.saveDeletedIdsSet(s);
        },

        trackDeletedName: async function (name) {
            if (!name) return;
            const s = this.getDeletedNamesSet();
            const clean = String(name).trim().toLowerCase();
            if (clean) {
                s.add(clean);
                this.saveDeletedNamesSet(s);
            }
        },

        untrackDeletedName: async function (name) {
            if (!name) return;
            const s = this.getDeletedNamesSet();
            const clean = String(name).trim().toLowerCase();
            if (clean) {
                s.delete(clean);
                this.saveDeletedNamesSet(s);
            }
        },

        getHistory: async function () {
            const u = getActiveUser() || 'valam';
            const prefix = `u:${u}:`;
            let raw = localStorage.getItem(prefix + 'khata:deleted_history');
            if (raw === null && u === 'valam') raw = localStorage.getItem('khata:deleted_history');
            if (raw !== null) {
                try {
                    const parsed = JSON.parse(raw);
                    if (Array.isArray(parsed)) return parsed;
                } catch (e) { }
            }
            if (isBackendActive && isDbConnected) {
                try {
                    const v = await this.get('khata:deleted_history');
                    if (v) {
                        const parsed = typeof v === 'string' ? JSON.parse(v) : v;
                        if (Array.isArray(parsed)) return parsed;
                    }
                } catch (e) { }
            }
            return [];
        },

        saveHistory: async function (list) {
            const arr = Array.isArray(list) ? list : [];
            await this.set('khata:deleted_history', JSON.stringify(arr));
            try {
                const bc = new BroadcastChannel('khata_sync');
                bc.postMessage({ type: 'history-updated', senderTab: TAB_ID });
            } catch (e) { }
            return arr;
        },

        recordDeleted: async function (entry) {
            if (!entry) return;
            const list = await this.getHistory();
            const item = {
                hid: 'h_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7),
                deletedAt: new Date().toISOString(),
                ...entry
            };
            list.unshift(item);
            if (list.length > 500) list.length = 500;
            await this.saveHistory(list);

            // Automatically register tombstones so pollSync & syncUserDataFromBackend never resurrect
            if (entry.id) {
                await this.trackDeletedId(entry.id);
            }
            if (entry.payload && entry.payload.item && entry.payload.item.id) {
                await this.trackDeletedId(entry.payload.item.id);
            }
            if (entry.source === 'worker_account' || entry.source === 'category' || entry.source === 'master_subcat') {
                const nameToTrack = entry.title || (entry.payload && (entry.payload.name || entry.payload.category || entry.payload.master));
                if (nameToTrack) await this.trackDeletedName(nameToTrack);
            }

            return item;
        }
    };

    // ── CLIENT-SIDE EXCEL COMPILATION ──
    function parseVal(v) {
        if (typeof v !== 'string') return v;
        const t = v.trim();
        if (!t || (t[0] !== '{' && t[0] !== '[')) return v;
        try { return JSON.parse(t); } catch (e) { return v; }
    }

    function normalizeDateIso(dateStr) {
        if (!dateStr) return '';
        const s = String(dateStr).trim();
        let m = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
        if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
        m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
        if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
        m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{2})$/);
        if (m) return `20${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
        return '';
    }

    function compareDateAsc(a, b) {
        const ia = normalizeDateIso(a);
        const ib = normalizeDateIso(b);
        if (!ia && !ib) return 0;
        if (!ia) return 1;
        if (!ib) return -1;
        return ia.localeCompare(ib);
    }

    function collectUserDataMap(username) {
        const u = (username || getActiveUser() || 'valam').trim().toLowerCase();
        const dataMap = {};
        const prefix = `u:${u}:`;

        // First pass: legacy unscoped keys (for 'valam')
        if (u === 'valam') {
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (!key) continue;
                if (key.startsWith('khata:') || key.startsWith('khata_') || key.startsWith('accounting_')) {
                    dataMap[key] = parseVal(localStorage.getItem(key));
                }
            }
        }

        // Second pass: user-scoped keys (u:<user>:<key>) take priority
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key || !key.startsWith(prefix)) continue;
            const cleanKey = key.slice(prefix.length);
            dataMap[cleanKey] = parseVal(localStorage.getItem(key));
        }
        return dataMap;
    }

    function buildClientSideWorkbook(dataMap = {}, dateFilter) {
        if (!window.XLSX) throw new Error('XLSX library not loaded');
        const XLSX = window.XLSX;
        const wb = XLSX.utils.book_new();
        const filter = dateFilter && (dateFilter.fromVal || dateFilter.toVal)
            ? { from: dateFilter.fromVal || '', to: dateFilter.toVal || '' }
            : null;

        // 1. Rojmel (Daily) - Date-wise
        const rojmelRows = [];
        const dayKeys = Object.keys(dataMap).filter(k => k.startsWith('khata:day:')).sort((a, b) => a.localeCompare(b));
        dayKeys.forEach(k => {
            const dateStr = k.replace('khata:day:', '');
            if (!isDateInRange(dateStr, filter)) return;
            const day = parseVal(dataMap[k]);
            if (!day || typeof day !== 'object') return;
            const normDate = normalizeDateIso(dateStr) || dateStr;
            (day.income || []).forEach(e => {
                rojmelRows.push({
                    'Date': normDate, 'Type': 'Aavak (Income)', 'Name': (e.name || '').trim(),
                    'Category': (e.category || '').trim(), 'Sub Category (Master)': (e.master || '').trim(),
                    'Amount (₹)': Number(e.amount) || 0, 'Note': (e.note || '').trim(),
                    'Pagar Type': (e.fixedLabel || e.pagarType || '').trim()
                });
            });
            (day.expense || []).forEach(e => {
                rojmelRows.push({
                    'Date': normDate, 'Type': 'Javak (Expense)', 'Name': (e.name || '').trim(),
                    'Category': (e.category || '').trim(), 'Sub Category (Master)': (e.master || '').trim(),
                    'Amount (₹)': Number(e.amount) || 0, 'Note': (e.note || '').trim(),
                    'Pagar Type': (e.fixedLabel || e.pagarType || '').trim()
                });
            });
        });
        rojmelRows.sort((a, b) => compareDateAsc(a['Date'], b['Date']));
        const wsRojmel = XLSX.utils.json_to_sheet(rojmelRows.length ? rojmelRows : [{ 'Info': 'No Rojmel entries' }]);
        XLSX.utils.book_append_sheet(wb, wsRojmel, 'Rojmel (Daily)');

        // 2. Khata Book - All accounts (accounts + masters + daily names + khata:acc:*), Date-wise
        const khataRows = [];
        const rawAccounts = parseVal(dataMap['khata:accounts']);
        const accounts = Array.isArray(rawAccounts) ? rawAccounts : [];
        const rawMasters = parseVal(dataMap['khata:master_entries']);
        const mastersList = Array.isArray(rawMasters) ? rawMasters : [];

        const accountMap = new Map();
        const ensureAccount = (name, id) => {
            const clean = String(name || '').trim();
            if (!clean) return null;
            const lower = clean.toLowerCase();
            if (!accountMap.has(lower)) {
                accountMap.set(lower, { name: clean, ids: new Set(['auto:' + lower]) });
            }
            const entry = accountMap.get(lower);
            if (id) entry.ids.add(String(id));
            return entry;
        };

        accounts.forEach(a => { if (a && a.name) ensureAccount(a.name, a.id); });
        mastersList.forEach(m => { if (m && m.name) ensureAccount(m.name); });
        dayKeys.forEach(k => {
            const day = parseVal(dataMap[k]);
            if (!day || typeof day !== 'object') return;
            (day.income || []).forEach(e => { if (e && e.name) ensureAccount(e.name); });
            (day.expense || []).forEach(e => { if (e && e.name) ensureAccount(e.name); });
        });
        Object.keys(dataMap).forEach(k => {
            if (!k.startsWith('khata:acc:')) return;
            const accId = k.slice('khata:acc:'.length);
            const acc = accounts.find(a => a && String(a.id) === accId);
            if (acc && acc.name) {
                ensureAccount(acc.name, accId);
            } else if (accId.startsWith('auto:')) {
                ensureAccount(accId.slice(5), accId);
            } else {
                ensureAccount(accId, accId);
            }
        });

        Array.from(accountMap.values()).sort((a, b) => a.name.localeCompare(b.name)).forEach(accInfo => {
            const accName = accInfo.name;
            const lower = accName.toLowerCase();
            dayKeys.forEach(k => {
                const dateStr = k.replace('khata:day:', '');
                if (!isDateInRange(dateStr, filter)) return;
                const day = parseVal(dataMap[k]);
                if (!day || typeof day !== 'object') return;
                const normDate = normalizeDateIso(dateStr) || dateStr;
                (day.income || []).forEach(e => {
                    if ((e.name || '').trim().toLowerCase() === lower) {
                        khataRows.push({
                            'Date': normDate, 'Account Name': accName, 'Type': 'Aavak (Income)',
                            'Aavak (₹)': Number(e.amount) || 0, 'Javak (₹)': 0,
                            'Note': (e.note || '').trim(), 'Sub Category': (e.master || e.category || '').trim(), 'Source': 'Rojmel Daily'
                        });
                    }
                });
                (day.expense || []).forEach(e => {
                    if ((e.name || '').trim().toLowerCase() === lower) {
                        khataRows.push({
                            'Date': normDate, 'Account Name': accName, 'Type': 'Javak (Expense)',
                            'Aavak (₹)': 0, 'Javak (₹)': Number(e.amount) || 0,
                            'Note': (e.note || '').trim(), 'Sub Category': (e.master || e.category || '').trim(), 'Source': 'Rojmel Daily'
                        });
                    }
                });
            });

            const seenManual = new Set();
            accInfo.ids.forEach(id => {
                const manualEntries = parseVal(dataMap['khata:acc:' + id]);
                if (!Array.isArray(manualEntries)) return;
                manualEntries.forEach(m => {
                    if (!m) return;
                    const sig = m.id ? ('id:' + m.id) : `${m.date || ''}|${m.aavak || 0}|${m.javak || 0}|${m.note || ''}`;
                    if (seenManual.has(sig)) return;
                    seenManual.add(sig);
                    if (!isDateInRange(m.date, filter)) return;
                    khataRows.push({
                        'Date': normalizeDateIso(m.date) || (m.date || ''),
                        'Account Name': accName,
                        'Type': (Number(m.aavak) > 0) ? 'Aavak (Income)' : 'Javak (Expense)',
                        'Aavak (₹)': Number(m.aavak) || 0, 'Javak (₹)': Number(m.javak) || 0,
                        'Note': (m.note || '').trim(), 'Sub Category': (m.master || '').trim(), 'Source': 'Khata Manual'
                    });
                });
            });
        });
        khataRows.sort((a, b) => compareDateAsc(a['Date'], b['Date']) || a['Account Name'].localeCompare(b['Account Name']));
        const wsKhata = XLSX.utils.json_to_sheet(khataRows.length ? khataRows : [{ 'Info': 'No Khata Book entries' }]);
        XLSX.utils.book_append_sheet(wb, wsKhata, 'Khata Book');

        // 3. Fix Workers
        const fixPagarRows = [];
        const activeYear = parseVal(dataMap['khata:active_year']) || String(new Date().getFullYear());
        const pagarKey = Object.keys(dataMap).find(k => k === `khata_pagar_data_${activeYear}`)
            || (dataMap['khata_pagar_data'] ? 'khata_pagar_data' : Object.keys(dataMap).find(k => k.startsWith('khata_pagar_data_')));
        const pagar = (pagarKey ? parseVal(dataMap[pagarKey]) : null) || {};
        const fixSlips = Array.isArray(pagar.fixSlipsData) ? pagar.fixSlipsData : [];
        fixSlips.forEach((slip, idx) => {
            if (!slip || !slip.name || slip.name.startsWith('Fix Worker #')) return;
            const salary = Number(slip.salary) || 0;
            const days = (slip.days === undefined || slip.days === '' || slip.days === null) ? 30 : Number(slip.days);
            let dutiesVal = 0;
            let dutiesPay = 0;
            let hasQtyFormat = false;
            (slip.duties || []).forEach(d => {
                if (d.qty !== undefined || d.rate !== undefined) {
                    hasQtyFormat = true;
                    dutiesVal += Number(d.qty) || 0;
                    dutiesPay += (Number(d.qty) || 0) * (Number(d.rate) || 0);
                } else {
                    dutiesVal += Number(d.val) || 0;
                }
            });
            const earned = hasQtyFormat
                ? (Math.round((salary / 30) * days) + dutiesPay)
                : (days > 0 ? Math.round((salary / days) * (dutiesVal || days)) : 0);
            let upadTotal = 0;
            (slip.upad || []).forEach(u => {
                if (filter && u.date && !isDateInRange(u.date, filter)) return;
                upadTotal += Math.abs(Number(u.amount !== undefined ? u.amount : u.amt) || 0);
            });
            fixPagarRows.push({
                'Slip No': slip.slipNo || (idx + 1), 'Worker Name': slip.name.trim(), 'Month': slip.month || '',
                'Monthly Salary (₹)': salary, 'Present Days': days, 'Extra Duties': dutiesVal,
                'Gross Salary (₹)': earned, 'Upad Taken (₹)': upadTotal, 'Net Payable (₹)': earned - upadTotal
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
            let earned = 0;
            let hasQtyFormat = false;
            (slip.duties || []).forEach(d => {
                if (d.qty !== undefined || d.rate !== undefined) {
                    hasQtyFormat = true;
                    dutiesTotal += Number(d.qty) || 0;
                    earned += (Number(d.qty) || 0) * (Number(d.rate) || 0);
                } else {
                    dutiesTotal += Number(d.val) || 0;
                }
            });
            let rate = (Array.isArray(pagar.ratesData) && pagar.ratesData[idx]) ? (Number(pagar.ratesData[idx].rate) || 0) : 0;
            if (!hasQtyFormat) earned = Math.round(dutiesTotal * rate);
            let upadTotal = 0;
            (slip.upad || []).forEach(u => {
                if (filter && u.date && !isDateInRange(u.date, filter)) return;
                upadTotal += Math.abs(Number(u.amount !== undefined ? u.amount : u.amt) || 0);
            });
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
        mastersList.forEach(m => {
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
    function getFilterDates() {
        const fromInp = document.getElementById('excel-filter-from-date');
        const toInp = document.getElementById('excel-filter-to-date');
        if (!fromInp || !toInp) return null;
        const from = (fromInp.value || '').trim();
        const to = (toInp.value || '').trim();
        if (!from && !to) return null;
        return { fromVal: from, toVal: to };
    }

    function isDateInRange(dateStr, filter) {
        if (!filter || (!filter.from && !filter.to)) return true;
        const iso = normalizeDateIso(dateStr);
        if (!iso) return false;
        if (filter.from && iso < filter.from) return false;
        if (filter.to && iso > filter.to) return false;
        return true;
    }

    function openExcelHubModal() {
        let overlay = document.getElementById('excel-hub-modal-overlay');
        const isVercelHost = window.location.hostname.includes('vercel.app');
        const activeUname = getActiveUser();
        const displayName = capitalize(activeUname);

        if (!overlay) {
            overlay = document.createElement('div');
            overlay.id = 'excel-hub-modal-overlay';
            overlay.style.cssText = 'position:fixed; inset:0; background:rgba(15, 23, 42, 0.65); backdrop-filter:blur(4px); z-index:100000; display:flex; align-items:center; justify-content:center; padding:16px;';
            document.body.appendChild(overlay);
        }

        overlay.innerHTML = `
            <div style="background:#FFFDF5; border:2px solid #16a34a; border-radius:20px; box-shadow:0 16px 40px rgba(0,0,0,0.25); width:100%; max-width:460px; padding:24px 22px; position:relative; font-family:'Inter', -apple-system, sans-serif;">
                <button id="excel-modal-close-btn" style="position:absolute; top:14px; right:18px; background:none; border:none; font-size:24px; cursor:pointer; color:#15803d; line-height:1;">✕</button>
                <div style="display:flex; align-items:center; gap:12px; margin-bottom:14px;">
                    <div style="width:44px; height:44px; border-radius:12px; background:#dcfce7; color:#15803d; display:flex; align-items:center; justify-content:center; font-size:24px;">📊</div>
                    <div>
                        <div style="font-size:22px; font-weight:800; color:#14532d; line-height:1.1;">Excel Management</div>
                        <div style="font-size:13px; color:#166534; font-weight:600; margin-top:2px;">Account: <span style="text-decoration:underline;">${escapeHtml(displayName)}</span> ${isVercelHost ? '(Cloud Mode)' : '(Local Mode)'}</div>
                    </div>
                </div>

                <div style="background:#fffbeb; border:1.5px solid #fcd34d; border-radius:12px; padding:12px 14px; margin-bottom:12px;">
                    <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px;">
                        <div style="font-size:13px; font-weight:700; color:#92400e;">📅 Date &amp; Month Filter (તારીખ / મહિનો)</div>
                        <div style="display:flex; gap:5px;">
                            <button id="excel-quick-thismonth" type="button" style="background:#fef3c7; border:1px solid #f59e0b; color:#92400e; border-radius:6px; padding:3px 8px; font-size:11px; font-weight:700; cursor:pointer;">This Month</button>
                            <button id="excel-quick-all" type="button" style="background:#fff; border:1px solid #d6d3d1; color:#57534e; border-radius:6px; padding:3px 8px; font-size:11px; font-weight:700; cursor:pointer;">All Data</button>
                        </div>
                    </div>
                    <div style="display:flex; gap:8px; align-items:center;">
                        <div style="flex:1;">
                            <label style="font-size:11px; font-weight:600; color:#78716c; display:block; margin-bottom:2px;">From Date (થી)</label>
                            <input id="excel-filter-from-date" type="date" style="width:100%; box-sizing:border-box; padding:6px 8px; border:1.5px solid #d6d3d1; border-radius:8px; font-size:13px; font-weight:600; background:#fff; cursor:pointer;">
                        </div>
                        <div style="font-size:16px; font-weight:900; color:#a8a29e; padding-top:14px;">→</div>
                        <div style="flex:1;">
                            <label style="font-size:11px; font-weight:600; color:#78716c; display:block; margin-bottom:2px;">To Date (સુધી)</label>
                            <input id="excel-filter-to-date" type="date" style="width:100%; box-sizing:border-box; padding:6px 8px; border:1.5px solid #d6d3d1; border-radius:8px; font-size:13px; font-weight:600; background:#fff; cursor:pointer;">
                        </div>
                    </div>
                    <div id="excel-filter-info" style="font-size:11.5px; color:#166534; font-weight:600; margin-top:7px; text-align:center;"></div>
                </div>

                <div style="background:#f0fdf4; border:1.5px solid #bbf7d0; border-radius:12px; padding:10px 14px; margin-bottom:14px; font-size:12.5px; color:#166534; line-height:1.45;">
                    ${isVercelHost
                ? '☁️ <strong>Cloud:</strong> Download date-wise Excel (.xlsx) directly to your device.'
                : '💻 <strong>Local:</strong> Excel auto-synced to <code>C:\\Expense_Data</code>. Download uses your selected dates.'}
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
                </div>

                <div style="margin-top:14px; font-size:12px; color:#64748b; text-align:center;">
                    Includes 5 Sheets (Date-wise): Rojmel Daily · Khata Book · Fix Workers · Operators · Master List
                </div>
            </div>
        `;

        overlay.style.display = 'flex';

        const fromDateEl = document.getElementById('excel-filter-from-date');
        const toDateEl = document.getElementById('excel-filter-to-date');

        function updateFilterInfo() {
            const info = document.getElementById('excel-filter-info');
            if (!info) return;
            const fv = fromDateEl ? fromDateEl.value : '';
            const tv = toDateEl ? toDateEl.value : '';
            if (!fv && !tv) {
                info.textContent = '📋 All data will be exported (Date-wise)';
                info.style.color = '#166534';
            } else {
                info.textContent = '✅ Excel will contain data from ' + (fv || 'Start') + ' to ' + (tv || 'Now') + ' (Date-wise)';
                info.style.color = '#b45309';
            }
        }

        fromDateEl?.addEventListener('change', updateFilterInfo);
        toDateEl?.addEventListener('change', updateFilterInfo);
        document.getElementById('excel-quick-thismonth')?.addEventListener('click', () => {
            const now = new Date();
            const ym = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
            const lastDay = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
            if (fromDateEl) fromDateEl.value = ym + '-01';
            if (toDateEl) toDateEl.value = ym + '-' + String(lastDay).padStart(2, '0');
            updateFilterInfo();
        });
        document.getElementById('excel-quick-all')?.addEventListener('click', () => {
            if (fromDateEl) fromDateEl.value = '';
            if (toDateEl) toDateEl.value = '';
            updateFilterInfo();
        });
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
    }

    // ── ACCOUNT WIDGET & MODAL INJECTION ──
    function renderAccountWidget() {
        if (typeof window !== 'undefined') {
            const p = (window.location.pathname || '').toLowerCase();
            if (p.includes('history') || p.includes('khata') || (document.title && (document.title.toLowerCase().includes('history') || document.title.toLowerCase().includes('khata'))) || document.querySelector('.hist-header') || document.querySelector('.accounts-view')) {
                return;
            }
        }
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

                <div id="modal-accounts-grid" style="display:grid; grid-template-columns:1fr 1fr; gap:10px; max-height:240px; overflow-y:auto; padding:2px;"></div>

                <div id="modal-security-bar" style="margin-top:14px; padding:12px; background:#f8f5eb; border:1.5px solid #dfd3a7; border-radius:12px; display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
                    <div style="min-width:0;">
                        <div style="font-size:13px; font-weight:800; color:#1a3a8a;">🔐 App Password &amp; Recovery</div>
                        <div id="modal-security-status" style="font-size:11.5px; color:#5a5030; margin-top:2px;">Checking lock status...</div>
                    </div>
                    <div id="modal-security-actions" style="display:flex; gap:6px; flex-wrap:wrap;"></div>
                </div>

                <div style="margin-top:12px; padding-top:10px; border-top:1px dashed #d9c98a; font-size:12.5px; color:#6b5d2a; text-align:center;">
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
            if (typeof refreshModalSecurityBar === 'function') refreshModalSecurityBar();
        }
    }

    function closeAccountModal() {
        const overlay = document.getElementById('account-modal-overlay');
        if (overlay) overlay.style.display = 'none';
        manageMode = false;
    }

    // ── INSTAGRAM-STYLE APP PASSWORD LOCK & RECOVERY (TRUSTED PER-DEVICE) ──
    function _getLockMetaKey(u) { return 'app_lock_meta:' + u; }
    function _getLockTrustKey(u) { return 'app_lock_trust:' + u; }
    function _getLockOfflineKey(u) { return 'app_lock_offline:' + u; }
    function _getLockDismissKey(u) { return 'app_lock_setup_dismissed:' + u; }

    function _readJsonLocal(k) {
        try {
            const raw = localStorage.getItem(k);
            return raw ? JSON.parse(raw) : null;
        } catch (e) { return null; }
    }

    function _readLockMeta(u) {
        return _readJsonLocal(_getLockMetaKey(u)) || { hasPassword: false, pwVersion: 1, phoneMask: '', emailMask: '' };
    }

    function _saveLockMeta(u, meta) {
        _safeLocalSet(_getLockMetaKey(u), JSON.stringify({
            hasPassword: Boolean(meta && meta.hasPassword),
            pwVersion: Number(meta && meta.pwVersion) || 1,
            phoneMask: (meta && meta.phoneMask) || '',
            emailMask: (meta && meta.emailMask) || ''
        }));
    }

    function _isDeviceTrustedForMeta(u, meta) {
        if (!meta || !meta.hasPassword) return true;
        const reqVer = Number(meta.pwVersion) || 1;
        const localTrust = _readJsonLocal(_getLockTrustKey(u));
        if (localTrust && localTrust.deviceId === deviceId && Number(localTrust.pwVersion) === reqVer) {
            return true;
        }
        try {
            const sessRaw = sessionStorage.getItem(_getLockTrustKey(u));
            if (sessRaw) {
                const st = JSON.parse(sessRaw);
                if (st && st.deviceId === deviceId && Number(st.pwVersion) === reqVer) return true;
            }
        } catch (e) { }
        return false;
    }

    function _trustCurrentDevice(u, pwVersion, remember = true) {
        const payload = JSON.stringify({ deviceId, pwVersion: Number(pwVersion) || 1, trustedAt: Date.now() });
        if (remember) {
            _safeLocalSet(_getLockTrustKey(u), payload);
        } else {
            try { localStorage.removeItem(_getLockTrustKey(u)); } catch (e) { }
        }
        try { sessionStorage.setItem(_getLockTrustKey(u), payload); } catch (e) { }
    }

    function _clearDeviceTrust(u) {
        try { localStorage.removeItem(_getLockTrustKey(u)); } catch (e) { }
        try { sessionStorage.removeItem(_getLockTrustKey(u)); } catch (e) { }
    }

    function _normPhoneSimple(p) { return String(p || '').replace(/\D/g, ''); }
    function _phoneMatchSimple(a, b) {
        const da = _normPhoneSimple(a), db = _normPhoneSimple(b);
        if (!da || !db) return false;
        if (da === db) return true;
        return da.length >= 10 && db.length >= 10 && da.slice(-10) === db.slice(-10);
    }
    function _maskPhoneClient(p) {
        const d = _normPhoneSimple(p);
        return d ? (d.length > 4 ? '••••••' + d.slice(-4) : '••••') : '';
    }
    function _maskEmailClient(e) {
        const s = String(e || '').trim().toLowerCase();
        if (!s || !s.includes('@')) return '';
        const [u, dom] = s.split('@');
        return (u.slice(0, 1) || '*') + '***@' + dom;
    }

    async function _offlineDigest(text, salt) {
        const raw = String(salt || '') + ':' + String(text || '');
        if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
            try {
                const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
                return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
            } catch (e) { }
        }
        let h = 2166136261;
        for (let i = 0; i < raw.length; i++) {
            h ^= raw.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return 'fnv_' + (h >>> 0).toString(16);
    }

    function _ensureLockOverlayElement() {
        let ov = document.getElementById('app-lock-overlay');
        if (ov) return ov;
        ov = document.createElement('div');
        ov.id = 'app-lock-overlay';
        ov.style.cssText = 'display:none; position:fixed; inset:0; z-index:9999999; background:rgba(245,243,238,0.96); backdrop-filter:blur(18px); -webkit-backdrop-filter:blur(18px); align-items:center; justify-content:center; padding:18px; font-family:"Inter",-apple-system,sans-serif;';
        document.body.appendChild(ov);
        return ov;
    }

    function _closeLockOverlay() {
        const ov = document.getElementById('app-lock-overlay');
        if (ov) ov.style.display = 'none';
    }

    let _activeResetToken = '';

    function openLockOverlay(mode = 'unlock', customMsg = '') {
        const u = getActiveUser();
        const disp = capitalize(u);
        const meta = _readLockMeta(u);
        const ov = _ensureLockOverlayElement();
        ov.style.display = 'flex';

        const inpCss = 'width:100%; box-sizing:border-box; padding:11px 13px; border:1.5px solid #d5ceb8; border-radius:10px; font-size:14.5px; font-weight:600; outline:none; background:#fff; color:#1A1A1A; font-family:inherit;';
        const btnPrimary = 'width:100%; padding:12px; border:none; border-radius:10px; background:#1A1A1A; color:#fff; font-size:14.5px; font-weight:800; cursor:pointer; margin-top:6px;';

        let bodyHtml = '';
        if (mode === 'checking') {
            bodyHtml = `
                <div style="text-align:center; padding:18px 8px;">
                    <div style="font-size:36px; margin-bottom:10px;">🔐</div>
                    <div style="font-size:18px; font-weight:800; color:#1A1A1A;">Checking Security Lock…</div>
                    <div style="font-size:13px; color:#5A5A5A; margin-top:6px;">Verifying ${escapeHtml(disp)} device access</div>
                </div>`;
        } else if (mode === 'setup' || mode === 'change') {
            const isChange = mode === 'change' && meta.hasPassword;
            if (!isChange) {
                bodyHtml = `
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                        <div style="font-size:20px; font-weight:800; color:#1A1A1A;">🔐 Set App Password</div>
                        ${(!meta.hasPassword || _isDeviceTrustedForMeta(u, meta)) ? '<button id="lock-close-btn" type="button" style="border:none; background:none; font-size:20px; cursor:pointer; color:#666;">✕</button>' : ''}
                    </div>
                    <div style="font-size:12.5px; color:#5A5A5A; margin-bottom:14px;">Add your password, mobile number &amp; email once for Forgot Password recovery. This device stays remembered.</div>
                    <div style="margin-bottom:10px;">
                        <label style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">PASSWORD (MIN 4 CHARS)</label>
                        <div style="position:relative;">
                            <input id="lock-new-pw" type="password" placeholder="Enter password" style="${inpCss}padding-right:42px;" autocomplete="new-password">
                            <button type="button" data-toggle-pw="lock-new-pw" style="position:absolute;right:10px;top:50%;transform:translateY(-50%);border:none;background:none;cursor:pointer;font-size:16px;">👁️</button>
                        </div>
                    </div>
                    <div style="margin-bottom:10px;">
                        <label style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">CONFIRM PASSWORD</label>
                        <input id="lock-conf-pw" type="password" placeholder="Re-enter password" style="${inpCss}" autocomplete="new-password">
                    </div>
                    <div style="margin-bottom:10px;">
                        <label style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">📱 MOBILE NUMBER (OPTIONAL FOR RECOVERY)</label>
                        <input id="lock-phone" type="tel" placeholder="e.g. 9876543210" style="${inpCss}">
                    </div>
                    <div style="margin-bottom:10px;">
                        <label style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">📧 EMAIL ADDRESS (REQUIRED FOR OTP)</label>
                        <input id="lock-email" type="email" placeholder="e.g. name@gmail.com" style="${inpCss}">
                    </div>
                    <div id="lock-err" style="display:none; color:#C24E1E; background:#FDF0EB; border:1px solid #f0b8a8; padding:8px 10px; border-radius:8px; font-size:12.5px; font-weight:700; margin-bottom:8px;"></div>
                    <button id="lock-setup-submit" type="button" style="${btnPrimary}">Save Password &amp; Remember This Device</button>
                    ${!meta.hasPassword ? '<div style="text-align:center; margin-top:10px;"><button id="lock-skip-btn" type="button" style="background:none;border:none;color:#666;font-size:12.5px;font-weight:600;cursor:pointer;text-decoration:underline;">Skip for now (set later in Account)</button></div>' : ''}`;
            } else {
                const savedParts = [];
                if (meta.phoneMask) savedParts.push('📱 ' + meta.phoneMask);
                if (meta.emailMask) savedParts.push('📧 ' + meta.emailMask);
                bodyHtml = `
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                        <div style="font-size:20px; font-weight:800; color:#1A1A1A;">🔐 Security &amp; Recovery</div>
                        ${_isDeviceTrustedForMeta(u, meta) ? '<button id="lock-close-btn" type="button" style="border:none; background:none; font-size:20px; cursor:pointer; color:#666;">✕</button>' : ''}
                    </div>
                    <div style="font-size:12.5px; color:#5A5A5A; margin-bottom:12px;">Choose what you want to update below.</div>
                    <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:14px; background:#F3EFE4; padding:4px; border-radius:12px;">
                        <button id="lock-tab-pw" type="button" style="padding:9px 8px; border:none; border-radius:9px; font-weight:700; font-size:12.5px; cursor:pointer; background:#0F172A; color:#fff;">🔑 Change Password</button>
                        <button id="lock-tab-rec" type="button" style="padding:9px 8px; border:none; border-radius:9px; font-weight:700; font-size:12.5px; cursor:pointer; background:transparent; color:#333;">📱 Email / Number</button>
                    </div>
                    <div id="lock-change-form-step">
                        <div style="margin-bottom:10px;">
                            <label style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">CURRENT PASSWORD</label>
                            <div style="position:relative;">
                                <input id="lock-cur-pw" type="password" placeholder="Enter current password" style="${inpCss}padding-right:42px;" autocomplete="current-password">
                                <button type="button" data-toggle-pw="lock-cur-pw" style="position:absolute;right:10px;top:50%;transform:translateY(-50%);border:none;background:none;cursor:pointer;font-size:16px;">👁️</button>
                            </div>
                        </div>
                        <div id="lock-pane-pw">
                            <div style="margin-bottom:10px;">
                                <label style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">NEW PASSWORD (MIN 4 CHARS)</label>
                                <div style="position:relative;">
                                    <input id="lock-new-pw" type="password" placeholder="Enter new password" style="${inpCss}padding-right:42px;" autocomplete="new-password">
                                    <button type="button" data-toggle-pw="lock-new-pw" style="position:absolute;right:10px;top:50%;transform:translateY(-50%);border:none;background:none;cursor:pointer;font-size:16px;">👁️</button>
                                </div>
                            </div>
                            <div style="margin-bottom:10px;">
                                <label style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">CONFIRM NEW PASSWORD</label>
                                <input id="lock-conf-pw" type="password" placeholder="Re-enter new password" style="${inpCss}" autocomplete="new-password">
                            </div>
                        </div>
                        <div id="lock-pane-rec" style="display:none;">
                            ${savedParts.length ? '<div style="background:#EDF4F0;border:1px solid #b7dfc8;color:#285e42;padding:7px 10px;border-radius:8px;font-size:12px;font-weight:700;margin-bottom:10px;">Saved: ' + escapeHtml(savedParts.join('  ·  ')) + '</div>' : ''}
                            <div style="margin-bottom:8px;">
                                <label style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">CHOOSE ONE TO UPDATE</label>
                                <div style="display:grid; grid-template-columns:1fr 1fr; gap:6px; background:#F3EFE4; padding:4px; border-radius:10px;">
                                    <button id="lock-pick-phone" type="button" style="padding:7px 6px; border:none; border-radius:7px; font-weight:700; font-size:12px; cursor:pointer; background:#fff; color:#0F172A; box-shadow:0 1px 3px rgba(0,0,0,0.08);">📱 Mobile Number</button>
                                    <button id="lock-pick-email" type="button" style="padding:7px 6px; border:none; border-radius:7px; font-weight:700; font-size:12px; cursor:pointer; background:transparent; color:#555;">📧 Email Address</button>
                                </div>
                            </div>
                            <div style="margin-bottom:10px;">
                                <label id="lock-rec-single-lbl" style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">📱 NEW MOBILE NUMBER</label>
                                <input id="lock-rec-single" type="tel" placeholder="${meta.phoneMask ? 'Current: ' + escapeHtml(meta.phoneMask) + ' — enter new number' : 'e.g. 9876543210'}" style="${inpCss}">
                            </div>
                        </div>
                        <div style="margin-bottom:10px;">
                            <label style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">SEND OTP ON (CHOOSE ONE)</label>
                            <div style="display:grid; grid-template-columns:1fr 1fr; gap:6px; background:#F3EFE4; padding:4px; border-radius:10px;">
                                <button id="lock-otp-ch-email" type="button" style="padding:7px 6px; border:none; border-radius:7px; font-weight:700; font-size:12px; cursor:pointer; background:#fff; color:#0F172A; box-shadow:0 1px 3px rgba(0,0,0,0.08);">📧 Email${meta.emailMask ? ' (' + escapeHtml(meta.emailMask) + ')' : ''}</button>
                                <button id="lock-otp-ch-sms" type="button" style="padding:7px 6px; border:none; border-radius:7px; font-weight:700; font-size:12px; cursor:pointer; background:transparent; color:#555;">📱 Mobile${meta.phoneMask ? ' (' + escapeHtml(meta.phoneMask) + ')' : ''}</button>
                            </div>
                        </div>
                        <button id="lock-change-send-otp-btn" type="button" style="${btnPrimary}">Send OTP &amp; Continue</button>
                    </div>
                    <div id="lock-change-otp-step" style="display:none;">
                        <div id="lock-change-otp-msg" style="background:#EDF4F0;color:#285e42;padding:8px 10px;border-radius:8px;font-size:12.5px;font-weight:700;margin-bottom:10px;">✓ 6-digit OTP sent.</div>
                        <div style="margin-bottom:10px;">
                            <label style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">🔢 ENTER 6-DIGIT OTP</label>
                            <input id="lock-change-otp-input" type="text" inputmode="numeric" maxlength="6" placeholder="123456" style="${inpCss}text-align:center;font-size:20px;font-weight:800;letter-spacing:6px;" autocomplete="one-time-code">
                        </div>
                        <button id="lock-change-verify-save-btn" type="button" style="${btnPrimary}">Verify OTP &amp; Save</button>
                        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:10px;">
                            <button id="lock-change-resend-btn" type="button" style="background:none;border:none;color:#1a3a8a;font-size:12.5px;font-weight:700;cursor:pointer;">↻ Resend OTP</button>
                            <button id="lock-change-back-btn" type="button" style="background:none;border:none;color:#5A5A5A;font-size:12px;font-weight:600;cursor:pointer;">← Edit Details</button>
                        </div>
                    </div>
                    <div id="lock-err" style="display:none; color:#C24E1E; background:#FDF0EB; border:1px solid #f0b8a8; padding:8px 10px; border-radius:8px; font-size:12.5px; font-weight:700; margin-top:8px;"></div>
                    <div style="text-align:center; margin-top:10px;"><button id="lock-disable-btn" type="button" style="background:none;border:none;color:#C24E1E;font-size:12px;font-weight:700;cursor:pointer;">Turn Off Password Lock</button></div>`;
            }
        } else if (mode === 'forgot') {
            const hintParts = [];
            if (meta.phoneMask) hintParts.push('📱 ' + meta.phoneMask);
            if (meta.emailMask) hintParts.push('📧 ' + meta.emailMask);
            bodyHtml = `
                <div style="font-size:20px; font-weight:800; color:#1A1A1A; margin-bottom:4px;">🔑 Forgot Password</div>
                <div style="font-size:12.5px; color:#5A5A5A; margin-bottom:12px;">Enter your registered mobile number <b>OR</b> email address to get a 6-digit OTP.</div>
                ${hintParts.length ? '<div style="background:#EDF4F0;border:1px solid #b7dfc8;color:#285e42;padding:7px 10px;border-radius:8px;font-size:12px;font-weight:700;margin-bottom:12px;">Registered: ' + escapeHtml(hintParts.join('  ·  ')) + '</div>' : ''}
                <div id="lock-forgot-step1">
                    <div style="margin-bottom:10px;">
                        <label style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">📱 MOBILE NUMBER OR 📧 EMAIL ADDRESS</label>
                        <input id="lock-rec-identifier" type="text" placeholder="Enter mobile number or email" style="${inpCss}" autocomplete="off">
                    </div>
                    <button id="lock-rec-send-otp-btn" type="button" style="${btnPrimary}">Send OTP</button>
                </div>
                <div id="lock-forgot-otp-step" style="display:none;">
                    <div id="lock-otp-sent-msg" style="background:#EDF4F0;color:#285e42;padding:8px 10px;border-radius:8px;font-size:12.5px;font-weight:700;margin-bottom:10px;">✓ 6-digit OTP sent.</div>
                    <div style="margin-bottom:10px;">
                        <label style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">🔢 ENTER 6-DIGIT OTP</label>
                        <input id="lock-otp-input" type="text" inputmode="numeric" maxlength="6" placeholder="123456" style="${inpCss}text-align:center;font-size:20px;font-weight:800;letter-spacing:6px;" autocomplete="one-time-code">
                    </div>
                    <button id="lock-otp-verify-btn" type="button" style="${btnPrimary}">Verify OTP &amp; Continue</button>
                    <div style="display:flex;justify-content:space-between;align-items:center;margin-top:10px;">
                        <button id="lock-otp-resend-btn" type="button" style="background:none;border:none;color:#1a3a8a;font-size:12.5px;font-weight:700;cursor:pointer;">↻ Resend OTP</button>
                        <button id="lock-otp-change-id-btn" type="button" style="background:none;border:none;color:#5A5A5A;font-size:12px;font-weight:600;cursor:pointer;">Change Number / Email</button>
                    </div>
                </div>
                <div id="lock-forgot-step2" style="display:none;">
                    <div style="background:#EDF4F0;color:#285e42;padding:8px 10px;border-radius:8px;font-size:12.5px;font-weight:700;margin-bottom:10px;">✓ OTP verified! Enter your new password below.</div>
                    <div style="margin-bottom:10px;">
                        <label style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">NEW PASSWORD</label>
                        <input id="lock-reset-pw" type="password" placeholder="Enter new password" style="${inpCss}" autocomplete="new-password">
                    </div>
                    <div style="margin-bottom:10px;">
                        <label style="display:block;font-size:11.5px;font-weight:700;color:#5A5A5A;margin-bottom:4px;">CONFIRM NEW PASSWORD</label>
                        <input id="lock-reset-conf" type="password" placeholder="Re-enter new password" style="${inpCss}" autocomplete="new-password">
                    </div>
                    <button id="lock-reset-submit" type="button" style="${btnPrimary}">Save New Password &amp; Unlock</button>
                </div>
                <div id="lock-err" style="display:none; color:#C24E1E; background:#FDF0EB; border:1px solid #f0b8a8; padding:8px 10px; border-radius:8px; font-size:12.5px; font-weight:700; margin-top:8px;"></div>
                <div style="text-align:center; margin-top:12px;">
                    <button id="lock-back-unlock" type="button" style="background:none;border:none;color:#1a3a8a;font-size:13px;font-weight:700;cursor:pointer;">← Back to Password</button>
                </div>`;
        } else {
            bodyHtml = `
                <div style="text-align:center; margin-bottom:14px;">
                    <div style="width:52px;height:52px;border-radius:14px;background:#0F172A;color:#fff;font-size:22px;font-weight:800;display:inline-flex;align-items:center;justify-content:center;margin-bottom:8px;">${escapeHtml(disp.charAt(0).toUpperCase())}</div>
                    <div style="font-size:20px; font-weight:800; color:#1A1A1A;">${escapeHtml(disp)} · Enter Password</div>
                    <div style="font-size:12.5px; color:#5A5A5A; margin-top:3px;">Enter password once to keep this device logged in.</div>
                </div>
                ${customMsg ? '<div style="background:#EDF4F0;color:#285e42;padding:8px 10px;border-radius:8px;font-size:12.5px;font-weight:700;margin-bottom:10px;">' + escapeHtml(customMsg) + '</div>' : ''}
                <div style="margin-bottom:10px;">
                    <div style="position:relative;">
                        <input id="lock-unlock-pw" type="password" placeholder="Enter password" style="${inpCss}padding-right:42px;" autocomplete="current-password">
                        <button type="button" data-toggle-pw="lock-unlock-pw" style="position:absolute;right:10px;top:50%;transform:translateY(-50%);border:none;background:none;cursor:pointer;font-size:16px;">👁️</button>
                    </div>
                </div>
                <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:600;color:#333;margin-bottom:10px;cursor:pointer;">
                    <input id="lock-remember-chk" type="checkbox" checked style="width:16px;height:16px;accent-color:#3D7A5A;">
                    <span>Remember this device (don't ask again here)</span>
                </label>
                <div id="lock-err" style="display:none; color:#C24E1E; background:#FDF0EB; border:1px solid #f0b8a8; padding:8px 10px; border-radius:8px; font-size:12.5px; font-weight:700; margin-bottom:8px;"></div>
                <button id="lock-unlock-submit" type="button" style="${btnPrimary}">🔓 Unlock</button>
                <div style="text-align:center; margin-top:12px;">
                    <button id="lock-forgot-btn" type="button" style="background:none;border:none;color:#1a3a8a;font-size:13px;font-weight:700;cursor:pointer;">Forgot Password?</button>
                </div>`;
        }

        ov.innerHTML = `<div style="background:#FFFFFF; border:1.5px solid #dfd7c4; border-radius:20px; padding:24px; width:min(420px, 95vw); max-height:92vh; overflow-y:auto; box-shadow:0 24px 70px rgba(0,0,0,0.22);">${bodyHtml}</div>`;

        const showErr = (msg) => {
            const el = document.getElementById('lock-err');
            if (el) { el.textContent = msg; el.style.display = 'block'; }
        };

        ov.querySelectorAll('[data-toggle-pw]').forEach(btn => {
            btn.addEventListener('click', () => {
                const target = document.getElementById(btn.getAttribute('data-toggle-pw'));
                if (target) target.type = target.type === 'password' ? 'text' : 'password';
            });
        });

        const closeBtn = document.getElementById('lock-close-btn');
        if (closeBtn) closeBtn.addEventListener('click', _closeLockOverlay);

        const skipBtn = document.getElementById('lock-skip-btn');
        if (skipBtn) skipBtn.addEventListener('click', () => {
            _safeLocalSet(_getLockDismissKey(u), '1');
            _closeLockOverlay();
        });

        if (mode === 'setup' || mode === 'change') {
            const isChange = mode === 'change' && meta.hasPassword;
            setTimeout(() => {
                const first = document.getElementById('lock-cur-pw') || document.getElementById('lock-new-pw');
                if (first) first.focus();
            }, 40);

            if (!isChange) {
                const submitSetup = async () => {
                    const newPw = (document.getElementById('lock-new-pw')?.value || '').trim();
                    const confPw = (document.getElementById('lock-conf-pw')?.value || '').trim();
                    const phone = (document.getElementById('lock-phone')?.value || '').trim();
                    const email = (document.getElementById('lock-email')?.value || '').trim().toLowerCase();
                    if (newPw.length < 4) return showErr('Password must be at least 4 characters.');
                    if (newPw !== confPw) return showErr('Passwords do not match.');
                    const hasPhone = _normPhoneSimple(phone).length >= 6;
                    const hasEmail = Boolean(email && email.includes('@') && email.includes('.'));
                    if (!hasEmail) return showErr('Please enter a valid email address (used for Forgot Password OTP).');
                    if (phone && !hasPhone) return showErr('Please enter a valid mobile number.');

                    if (isBackendActive) {
                        try {
                            const res = await fetch(API_BASE + '/api/auth/lock/setup', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ username: u, currentPassword: '', newPassword: newPw, phone, email })
                            });
                            const d = await res.json();
                            if (!res.ok || !d.success) return showErr(d.error || 'Could not save password.');
                            if (d.token) _safeLocalSet(TOKEN_KEY, d.token);
                            _saveLockMeta(u, d);
                            _trustCurrentDevice(u, d.pwVersion, true);
                        } catch (e) { return showErr('Network error saving password.'); }
                    } else {
                        const salt = 'off_' + Date.now();
                        const pwVersion = 2;
                        const offRec = {
                            salt,
                            pwHashHex: await _offlineDigest(newPw, salt),
                            phone,
                            email,
                            pwVersion,
                            phoneMask: _maskPhoneClient(phone),
                            emailMask: _maskEmailClient(email)
                        };
                        _safeLocalSet(_getLockOfflineKey(u), JSON.stringify(offRec));
                        _saveLockMeta(u, { hasPassword: true, pwVersion, phoneMask: offRec.phoneMask, emailMask: offRec.emailMask });
                        _trustCurrentDevice(u, pwVersion, true);
                    }
                    updateHeaderLockBtn();
                    _closeLockOverlay();
                    showNotificationToast('🔐 Password saved & this device remembered!');
                };
                document.getElementById('lock-setup-submit')?.addEventListener('click', submitSetup);
            } else {
                const tabPw = document.getElementById('lock-tab-pw');
                const tabRec = document.getElementById('lock-tab-rec');
                const panePw = document.getElementById('lock-pane-pw');
                const paneRec = document.getElementById('lock-pane-rec');
                const pickPhone = document.getElementById('lock-pick-phone');
                const pickEmail = document.getElementById('lock-pick-email');
                const recLbl = document.getElementById('lock-rec-single-lbl');
                const recSingle = document.getElementById('lock-rec-single');
                const chEmailBtn = document.getElementById('lock-otp-ch-email');
                const chSmsBtn = document.getElementById('lock-otp-ch-sms');
                const formStep = document.getElementById('lock-change-form-step');
                const otpStep = document.getElementById('lock-change-otp-step');
                const sendOtpBtn = document.getElementById('lock-change-send-otp-btn');
                const verifySaveBtn = document.getElementById('lock-change-verify-save-btn');
                const resendOtpBtn = document.getElementById('lock-change-resend-btn');
                const backEditBtn = document.getElementById('lock-change-back-btn');

                let activeTab = 'pw';
                let recField = 'phone';
                let otpChannel = 'email';

                const setSegStyle = (btn, active) => {
                    if (!btn) return;
                    if (active) {
                        btn.style.background = '#fff'; btn.style.color = '#0F172A';
                        btn.style.boxShadow = '0 1px 3px rgba(0,0,0,0.08)';
                    } else {
                        btn.style.background = 'transparent'; btn.style.color = '#555';
                        btn.style.boxShadow = 'none';
                    }
                };
                const switchTab = (tab) => {
                    activeTab = tab;
                    const errEl = document.getElementById('lock-err');
                    if (errEl) errEl.style.display = 'none';
                    if (tab === 'pw') {
                        tabPw.style.background = '#0F172A'; tabPw.style.color = '#fff';
                        tabRec.style.background = 'transparent'; tabRec.style.color = '#333';
                        panePw.style.display = 'block'; paneRec.style.display = 'none';
                    } else {
                        tabRec.style.background = '#0F172A'; tabRec.style.color = '#fff';
                        tabPw.style.background = 'transparent'; tabPw.style.color = '#333';
                        paneRec.style.display = 'block'; panePw.style.display = 'none';
                    }
                };
                const switchRecField = (field) => {
                    recField = field;
                    const errEl = document.getElementById('lock-err');
                    if (errEl) errEl.style.display = 'none';
                    setSegStyle(pickPhone, field === 'phone');
                    setSegStyle(pickEmail, field === 'email');
                    if (recSingle) recSingle.value = '';
                    if (field === 'phone') {
                        if (recLbl) recLbl.textContent = '📱 NEW MOBILE NUMBER';
                        if (recSingle) {
                            recSingle.type = 'tel';
                            recSingle.placeholder = meta.phoneMask ? ('Current: ' + meta.phoneMask + ' — enter new number') : 'e.g. 9876543210';
                        }
                    } else {
                        if (recLbl) recLbl.textContent = '📧 NEW EMAIL ADDRESS';
                        if (recSingle) {
                            recSingle.type = 'email';
                            recSingle.placeholder = meta.emailMask ? ('Current: ' + meta.emailMask + ' — enter new email') : 'e.g. name@gmail.com';
                        }
                    }
                };
                const switchOtpChannel = (ch) => {
                    otpChannel = ch;
                    const errEl = document.getElementById('lock-err');
                    if (errEl) errEl.style.display = 'none';
                    setSegStyle(chEmailBtn, ch === 'email');
                    setSegStyle(chSmsBtn, ch === 'sms');
                };

                tabPw?.addEventListener('click', () => switchTab('pw'));
                tabRec?.addEventListener('click', () => switchTab('rec'));
                pickPhone?.addEventListener('click', () => switchRecField('phone'));
                pickEmail?.addEventListener('click', () => switchRecField('email'));
                chEmailBtn?.addEventListener('click', () => switchOtpChannel('email'));
                chSmsBtn?.addEventListener('click', () => switchOtpChannel('sms'));

                const validateChangeInputs = () => {
                    const curPw = (document.getElementById('lock-cur-pw')?.value || '').trim();
                    if (!curPw) return { error: 'Enter your current password.' };
                    if (activeTab === 'pw') {
                        const newPw = (document.getElementById('lock-new-pw')?.value || '').trim();
                        const confPw = (document.getElementById('lock-conf-pw')?.value || '').trim();
                        if (newPw.length < 4) return { error: 'New password must be at least 4 characters.' };
                        if (newPw !== confPw) return { error: 'New passwords do not match.' };
                        return { curPw, newPw };
                    }
                    const val = (recSingle?.value || '').trim();
                    if (recField === 'phone') {
                        if (_normPhoneSimple(val).length < 6) return { error: 'Please enter a valid mobile number.' };
                        return { curPw, phone: val, email: '' };
                    }
                    const normEmail = val.toLowerCase();
                    if (!normEmail || !normEmail.includes('@') || !normEmail.includes('.')) {
                        return { error: 'Please enter a valid email address.' };
                    }
                    return { curPw, phone: '', email: normEmail };
                };

                const requestChangeOtp = async () => {
                    const parsed = validateChangeInputs();
                    if (parsed.error) return showErr(parsed.error);
                    if (!isBackendActive) {
                        return showErr('Cannot send OTP while offline. Please connect to internet/server.');
                    }
                    if (sendOtpBtn) { sendOtpBtn.disabled = true; sendOtpBtn.textContent = 'Sending OTP...'; }
                    if (resendOtpBtn) { resendOtpBtn.disabled = true; resendOtpBtn.textContent = 'Sending...'; }
                    try {
                        const res = await fetch(API_BASE + '/api/auth/lock/send-change-otp', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                username: u,
                                currentPassword: parsed.curPw,
                                channel: otpChannel,
                                newEmail: parsed.email || '',
                                newPhone: parsed.phone || ''
                            })
                        });
                        const d = await res.json();
                        if (!res.ok || !d.success) return showErr(d.error || 'Could not send OTP.');
                        const errEl = document.getElementById('lock-err');
                        if (errEl) errEl.style.display = 'none';
                        if (formStep) formStep.style.display = 'none';
                        if (otpStep) otpStep.style.display = 'block';
                        const msgEl = document.getElementById('lock-change-otp-msg');
                        if (msgEl) {
                            const via = d.channel === 'sms' ? 'mobile' : 'email';
                            msgEl.textContent = `✓ 6-digit OTP sent to your ${via} ${d.destinationMask || ''} (valid ${d.expiresInMinutes || 10} min)`;
                        }
                        setTimeout(() => document.getElementById('lock-change-otp-input')?.focus(), 40);
                    } catch (e) {
                        return showErr('Network error sending OTP.');
                    } finally {
                        if (sendOtpBtn) { sendOtpBtn.disabled = false; sendOtpBtn.textContent = 'Send OTP & Continue'; }
                        if (resendOtpBtn) { resendOtpBtn.disabled = false; resendOtpBtn.textContent = '↻ Resend OTP'; }
                    }
                };

                const submitChangeWithOtp = async () => {
                    const parsed = validateChangeInputs();
                    if (parsed.error) return showErr(parsed.error);
                    const otp = (document.getElementById('lock-change-otp-input')?.value || '').replace(/\D/g, '');
                    if (otp.length !== 6) return showErr('Please enter the 6-digit OTP.');
                    if (verifySaveBtn) { verifySaveBtn.disabled = true; verifySaveBtn.textContent = 'Verifying & Saving...'; }
                    try {
                        if (activeTab === 'pw') {
                            const res = await fetch(API_BASE + '/api/auth/lock/setup', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                    username: u,
                                    currentPassword: parsed.curPw,
                                    newPassword: parsed.newPw,
                                    keepRecovery: true,
                                    otp
                                })
                            });
                            const d = await res.json();
                            if (!res.ok || !d.success) return showErr(d.error || 'Could not change password.');
                            if (d.token) _safeLocalSet(TOKEN_KEY, d.token);
                            _saveLockMeta(u, d);
                            _trustCurrentDevice(u, d.pwVersion, true);
                            updateHeaderLockBtn();
                            _closeLockOverlay();
                            showNotificationToast('🔑 Password changed successfully!');
                        } else {
                            const res = await fetch(API_BASE + '/api/auth/lock/update-recovery', {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                    username: u,
                                    currentPassword: parsed.curPw,
                                    phone: parsed.phone,
                                    email: parsed.email,
                                    otp
                                })
                            });
                            const d = await res.json();
                            if (!res.ok || !d.success) return showErr(d.error || 'Could not update detail.');
                            _saveLockMeta(u, d);
                            _closeLockOverlay();
                            showNotificationToast(recField === 'phone' ? '📱 Mobile number updated!' : '📧 Email address updated!');
                        }
                    } catch (e) {
                        return showErr('Network error saving change.');
                    } finally {
                        if (verifySaveBtn) { verifySaveBtn.disabled = false; verifySaveBtn.textContent = 'Verify OTP & Save'; }
                    }
                };

                sendOtpBtn?.addEventListener('click', requestChangeOtp);
                resendOtpBtn?.addEventListener('click', requestChangeOtp);
                verifySaveBtn?.addEventListener('click', submitChangeWithOtp);
                backEditBtn?.addEventListener('click', () => {
                    const errEl = document.getElementById('lock-err');
                    if (errEl) errEl.style.display = 'none';
                    if (otpStep) otpStep.style.display = 'none';
                    if (formStep) formStep.style.display = 'block';
                });
                document.getElementById('lock-change-otp-input')?.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') { e.preventDefault(); submitChangeWithOtp(); }
                });
            }

            document.getElementById('lock-disable-btn')?.addEventListener('click', async () => {
                const curPw = (document.getElementById('lock-cur-pw')?.value || '').trim();
                if (!curPw) return showErr('Enter current password first to turn off lock.');
                if (isBackendActive) {
                    try {
                        const res = await fetch(API_BASE + '/api/auth/lock/disable', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ username: u, currentPassword: curPw })
                        });
                        const d = await res.json();
                        if (!res.ok || !d.success) return showErr(d.error || 'Incorrect password.');
                        _saveLockMeta(u, d);
                    } catch (e) { return showErr('Network error.'); }
                } else {
                    const off = _readJsonLocal(_getLockOfflineKey(u));
                    if (off && off.pwHashHex && (await _offlineDigest(curPw, off.salt)) !== off.pwHashHex) return showErr('Incorrect password.');
                    try { localStorage.removeItem(_getLockOfflineKey(u)); } catch (e) { }
                    _saveLockMeta(u, { hasPassword: false, pwVersion: 1, phoneMask: '', emailMask: '' });
                }
                _clearDeviceTrust(u);
                updateHeaderLockBtn();
                _closeLockOverlay();
                showNotificationToast('🔓 Password lock turned off.');
            });
        } else if (mode === 'forgot') {
            setTimeout(() => document.getElementById('lock-rec-identifier')?.focus(), 40);
            document.getElementById('lock-back-unlock')?.addEventListener('click', () => openLockOverlay('unlock'));
            let lastIdentifier = '';
            const sendOtpToEmail = async (isResend = false) => {
                const identifier = isResend ? lastIdentifier : (document.getElementById('lock-rec-identifier')?.value || '').trim();
                if (!identifier) return showErr('Enter your mobile number or email.');
                if (!isBackendActive) {
                    return showErr('Cannot send Email OTP while offline. Please connect to internet/server.');
                }
                const sendBtn = document.getElementById('lock-rec-send-otp-btn');
                const resendBtn = document.getElementById('lock-otp-resend-btn');
                if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = 'Sending OTP...'; }
                if (resendBtn) { resendBtn.disabled = true; resendBtn.textContent = 'Sending...'; }
                try {
                    const res = await fetch(API_BASE + '/api/auth/lock/send-otp', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ username: u, identifier })
                    });
                    const d = await res.json();
                    if (!res.ok || !d.success) {
                        return showErr(d.error || 'Could not send OTP to your email.');
                    }
                    lastIdentifier = identifier;
                    document.getElementById('lock-err').style.display = 'none';
                    document.getElementById('lock-forgot-step1').style.display = 'none';
                    document.getElementById('lock-forgot-otp-step').style.display = 'block';
                    const sentMsgEl = document.getElementById('lock-otp-sent-msg');
                    if (sentMsgEl) {
                        const dest = d.destinationMask || d.emailMask || '';
                        if (d.channel === 'sms') {
                            sentMsgEl.textContent = `✓ 6-digit SMS OTP sent to mobile ${dest} (valid ${d.expiresInMinutes || 10} min)`;
                        } else if (d.smsFallback) {
                            sentMsgEl.textContent = `✓ Mobile SMS not enabled on server — 6-digit OTP sent to email ${dest} instead (valid ${d.expiresInMinutes || 10} min)`;
                        } else {
                            sentMsgEl.textContent = `✓ 6-digit OTP sent to ${dest || 'your email'} (valid ${d.expiresInMinutes || 10} min)`;
                        }
                    }
                    setTimeout(() => document.getElementById('lock-otp-input')?.focus(), 40);
                } catch (e) {
                    return showErr('Network error sending OTP.');
                } finally {
                    if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = 'Send OTP'; }
                    if (resendBtn) { resendBtn.disabled = false; resendBtn.textContent = '↻ Resend OTP'; }
                }
            };
            const verifyEmailOtp = async () => {
                const otp = (document.getElementById('lock-otp-input')?.value || '').replace(/\D/g, '');
                if (otp.length !== 6) return showErr('Please enter the 6-digit OTP from your email.');
                const verifyBtn = document.getElementById('lock-otp-verify-btn');
                if (verifyBtn) { verifyBtn.disabled = true; verifyBtn.textContent = 'Verifying...'; }
                try {
                    const res = await fetch(API_BASE + '/api/auth/lock/verify-otp', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ username: u, otp })
                    });
                    const d = await res.json();
                    if (!res.ok || !d.success || !d.resetToken) {
                        return showErr(d.error || 'Invalid OTP.');
                    }
                    _activeResetToken = d.resetToken;
                    document.getElementById('lock-err').style.display = 'none';
                    document.getElementById('lock-forgot-otp-step').style.display = 'none';
                    document.getElementById('lock-forgot-step2').style.display = 'block';
                    setTimeout(() => document.getElementById('lock-reset-pw')?.focus(), 40);
                } catch (e) {
                    return showErr('Network error verifying OTP.');
                } finally {
                    if (verifyBtn) { verifyBtn.disabled = false; verifyBtn.textContent = 'Verify OTP & Continue'; }
                }
            };
            document.getElementById('lock-rec-send-otp-btn')?.addEventListener('click', () => sendOtpToEmail(false));
            document.getElementById('lock-rec-identifier')?.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); sendOtpToEmail(false); }
            });
            document.getElementById('lock-otp-verify-btn')?.addEventListener('click', verifyEmailOtp);
            document.getElementById('lock-otp-resend-btn')?.addEventListener('click', () => sendOtpToEmail(true));
            document.getElementById('lock-otp-change-id-btn')?.addEventListener('click', () => {
                document.getElementById('lock-err').style.display = 'none';
                document.getElementById('lock-forgot-otp-step').style.display = 'none';
                document.getElementById('lock-forgot-step1').style.display = 'block';
                setTimeout(() => document.getElementById('lock-rec-identifier')?.focus(), 40);
            });
            document.getElementById('lock-otp-input')?.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); verifyEmailOtp(); }
            });

            document.getElementById('lock-reset-submit')?.addEventListener('click', async () => {
                const newPw = (document.getElementById('lock-reset-pw')?.value || '').trim();
                const confPw = (document.getElementById('lock-reset-conf')?.value || '').trim();
                if (newPw.length < 4) return showErr('Password must be at least 4 characters.');
                if (newPw !== confPw) return showErr('Passwords do not match.');
                if (isBackendActive) {
                    try {
                        const res = await fetch(API_BASE + '/api/auth/lock/reset', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ username: u, resetToken: _activeResetToken, newPassword: newPw })
                        });
                        const d = await res.json();
                        if (!res.ok || !d.success) return showErr(d.error || 'Reset failed.');
                        if (d.token) _safeLocalSet(TOKEN_KEY, d.token);
                        _saveLockMeta(u, d);
                        _trustCurrentDevice(u, d.pwVersion, true);
                    } catch (e) { return showErr('Network error resetting password.'); }
                } else {
                    const off = _readJsonLocal(_getLockOfflineKey(u)) || {};
                    const salt = 'off_' + Date.now();
                    off.salt = salt;
                    off.pwHashHex = await _offlineDigest(newPw, salt);
                    off.pwVersion = (Number(off.pwVersion) || 1) + 1;
                    _safeLocalSet(_getLockOfflineKey(u), JSON.stringify(off));
                    _saveLockMeta(u, { hasPassword: true, pwVersion: off.pwVersion, phoneMask: off.phoneMask || '', emailMask: off.emailMask || '' });
                    _trustCurrentDevice(u, off.pwVersion, true);
                }
                _activeResetToken = '';
                updateHeaderLockBtn();
                _closeLockOverlay();
                showNotificationToast('✅ Password reset & this device unlocked!');
            });
        } else if (mode === 'unlock') {
            setTimeout(() => document.getElementById('lock-unlock-pw')?.focus(), 40);
            const doUnlock = async () => {
                const pw = (document.getElementById('lock-unlock-pw')?.value || '').trim();
                const remember = Boolean(document.getElementById('lock-remember-chk')?.checked);
                if (!pw) return showErr('Please enter your password.');
                if (isBackendActive) {
                    try {
                        const res = await fetch(API_BASE + '/api/auth/lock/unlock', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ username: u, password: pw })
                        });
                        const d = await res.json();
                        if (!res.ok || !d.success) return showErr(d.error || 'Incorrect password.');
                        if (d.token) _safeLocalSet(TOKEN_KEY, d.token);
                        _saveLockMeta(u, d);
                        _trustCurrentDevice(u, d.pwVersion, remember);
                    } catch (e) {
                        const off = _readJsonLocal(_getLockOfflineKey(u));
                        if (off && off.pwHashHex && (await _offlineDigest(pw, off.salt)) === off.pwHashHex) {
                            _trustCurrentDevice(u, off.pwVersion || meta.pwVersion, remember);
                        } else {
                            return showErr('Incorrect password or server unreachable.');
                        }
                    }
                } else {
                    const off = _readJsonLocal(_getLockOfflineKey(u));
                    if (!off || (await _offlineDigest(pw, off.salt)) !== off.pwHashHex) {
                        return showErr('Incorrect password.');
                    }
                    _trustCurrentDevice(u, off.pwVersion || meta.pwVersion, remember);
                }
                updateHeaderLockBtn();
                _closeLockOverlay();
                showNotificationToast(remember ? '🔓 Unlocked & device remembered!' : '🔓 Unlocked for this session!');
            };
            document.getElementById('lock-unlock-submit')?.addEventListener('click', doUnlock);
            document.getElementById('lock-unlock-pw')?.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); doUnlock(); }
            });
            document.getElementById('lock-forgot-btn')?.addEventListener('click', () => openLockOverlay('forgot'));
        }
    }

    function enforceInitialLockShield() {
        const u = getActiveUser();
        const rawMeta = localStorage.getItem(_getLockMetaKey(u));
        if (!rawMeta) {
            // Fresh device / cleared browser storage: hold shield until server tells us if a password exists
            openLockOverlay('checking');
            return;
        }
        const meta = _readLockMeta(u);
        if (meta.hasPassword && !_isDeviceTrustedForMeta(u, meta)) {
            openLockOverlay('unlock');
        }
    }

    async function syncServerLockStatus() {
        const u = getActiveUser();
        if (isBackendActive) {
            try {
                const res = await fetchWithTimeout(API_BASE + '/api/auth/lock/status?username=' + encodeURIComponent(u) + '&_t=' + Date.now(), { cache: 'no-store' }, 8000);
                if (res.ok) {
                    const d = await res.json();
                    if (d && d.success) {
                        _saveLockMeta(u, d);
                        if (d.hasPassword) {
                            if (!_isDeviceTrustedForMeta(u, d)) {
                                openLockOverlay('unlock');
                            } else {
                                _closeLockOverlay();
                            }
                            updateHeaderLockBtn();
                            return;
                        }
                    }
                }
            } catch (e) { }
        }
        const meta = _readLockMeta(u);
        if (meta.hasPassword && !_isDeviceTrustedForMeta(u, meta)) {
            openLockOverlay('unlock');
        } else if (!meta.hasPassword && !localStorage.getItem(_getLockDismissKey(u))) {
            // On true first visit (no password configured yet), show setup once cleanly:
            openLockOverlay('setup');
        } else {
            _closeLockOverlay();
        }
        updateHeaderLockBtn();
    }

    function lockThisDevice() {
        const u = getActiveUser();
        const meta = _readLockMeta(u);
        closeAccountModal();
        if (!meta.hasPassword) {
            openLockOverlay('setup');
            return;
        }
        _clearDeviceTrust(u);
        openLockOverlay('unlock');
    }

    function ensureHeaderLockBtn() {
        if (document.getElementById('app-lock-header-btn')) return;
        const container = document.getElementById('account-actions') || document.querySelector('.top-right');
        if (!container) return;
        const btn = document.createElement('button');
        btn.id = 'app-lock-header-btn';
        btn.type = 'button';
        btn.style.cssText = 'background:#FDF5E6; border:1.5px solid #d4b97c; border-radius:999px; padding:5px 12px; cursor:pointer; color:#7c5210; font-family:"Inter",sans-serif; font-size:13px; font-weight:700; display:inline-flex; align-items:center; gap:4px; white-space:nowrap;';
        btn.addEventListener('click', () => {
            const u = getActiveUser();
            const meta = _readLockMeta(u);
            if (meta.hasPassword) lockThisDevice();
            else openLockOverlay('setup');
        });
        container.appendChild(btn);
        updateHeaderLockBtn();
    }

    function updateHeaderLockBtn() {
        const btn = document.getElementById('app-lock-header-btn');
        if (!btn) return;
        const u = getActiveUser();
        const meta = _readLockMeta(u);
        if (meta.hasPassword) {
            btn.textContent = '🔒 Lock';
            btn.title = 'Lock this device (require password on next open)';
        } else {
            btn.textContent = '🔐 Password';
            btn.title = 'Set App Password & Recovery Number/Email';
        }
    }

    function refreshModalSecurityBar() {
        const u = getActiveUser();
        const meta = _readLockMeta(u);
        const st = document.getElementById('modal-security-status');
        const act = document.getElementById('modal-security-actions');
        if (!st || !act) return;
        if (meta.hasPassword) {
            const hint = [meta.phoneMask, meta.emailMask].filter(Boolean).join(' · ');
            st.textContent = '✅ Password active (this device remembered)' + (hint ? ' — ' + hint : '');
            act.innerHTML = `
                <button id="sec-change-btn" type="button" style="background:#fff;border:1.5px solid #1a3a8a;color:#1a3a8a;border-radius:8px;padding:6px 10px;font-size:12px;font-weight:700;cursor:pointer;">🔑 Change</button>
                <button id="sec-lock-btn" type="button" style="background:#1A1A1A;border:none;color:#fff;border-radius:8px;padding:6px 10px;font-size:12px;font-weight:700;cursor:pointer;">🔒 Lock Now</button>`;
            document.getElementById('sec-change-btn')?.addEventListener('click', () => { closeAccountModal(); openLockOverlay('change'); });
            document.getElementById('sec-lock-btn')?.addEventListener('click', lockThisDevice);
        } else {
            st.textContent = '⚠️ No password set yet — add password, mobile & email';
            act.innerHTML = `<button id="sec-setup-btn" type="button" style="background:#3D7A5A;border:none;color:#fff;border-radius:8px;padding:6px 12px;font-size:12px;font-weight:700;cursor:pointer;">🔐 Set Password</button>`;
            document.getElementById('sec-setup-btn')?.addEventListener('click', () => { closeAccountModal(); openLockOverlay('setup'); });
        }
    }

    // Expose helpers globally
    window.openAccountModal = openAccountModal;
    window.closeAccountModal = closeAccountModal;
    window.openLockModal = openLockOverlay;
    window.lockThisDevice = lockThisDevice;
    window.AppAPI = AppAPI;

    // Auto-init
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => AppAPI.init());
    } else {
        AppAPI.init();
    }

})(window);
