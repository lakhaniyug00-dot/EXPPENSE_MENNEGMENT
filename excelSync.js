const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const XLSX = require('xlsx');

const IS_LOCAL_WIN = process.platform === 'win32' && !process.env.VERCEL;
const EXCEL_DIR = 'C:\\Expense_Data';
const EXCEL_FILE = path.join(EXCEL_DIR, 'Expense_Management.xlsx');
const EXCEL_FALLBACK = path.join(EXCEL_DIR, 'Expense_Management_Latest.xlsx');

// Ensure directory exists on local Windows machine
if (IS_LOCAL_WIN) {
    try {
        if (!fs.existsSync(EXCEL_DIR)) {
            fs.mkdirSync(EXCEL_DIR, { recursive: true });
        }
    } catch (e) {
        console.error('[ExcelSync] Directory initialization error:', e.message);
    }
}

let syncTimeout = null;
let lastSavedTime = null;

/**
 * Schedule a debounced Excel sync
 */
function scheduleSync(UserData, username = 'valam') {
    if (syncTimeout) clearTimeout(syncTimeout);
    syncTimeout = setTimeout(() => {
        generateExcel(UserData, username).catch(err => {
            console.error('[ExcelSync] Error generating Excel:', err.message);
        });
    }, 350);
}

/**
 * Auto-fit column widths based on cell content length
 */
function autoFitColumns(rows, defaultWidth = 15) {
    if (!rows || rows.length === 0) return [];
    const keys = Object.keys(rows[0]);
    return keys.map(k => {
        let maxLen = k.length;
        rows.forEach(r => {
            const valStr = String(r[k] !== undefined && r[k] !== null ? r[k] : '');
            if (valStr.length > maxLen) maxLen = valStr.length;
        });
        return { wch: Math.min(Math.max(maxLen + 3, defaultWidth), 45) };
    });
}

/**
 * Safely parse JSON string values from storage/DB
 */
function parseVal(v) {
    if (typeof v !== 'string') return v;
    const t = v.trim();
    if (!t || (t[0] !== '{' && t[0] !== '[')) return v;
    try { return JSON.parse(t); } catch (e) { return v; }
}

/**
 * Normalize date strings (YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY, DD/MM/YY) to YYYY-MM-DD
 */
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

function isDateInRange(dateStr, filter) {
    if (!filter || (!filter.from && !filter.to)) return true;
    const iso = normalizeDateIso(dateStr);
    if (!iso) return false;
    if (filter.from && iso < filter.from) return false;
    if (filter.to && iso > filter.to) return false;
    return true;
}

function compareDateAsc(a, b) {
    const ia = normalizeDateIso(a);
    const ib = normalizeDateIso(b);
    if (!ia && !ib) return 0;
    if (!ia) return 1;
    if (!ib) return -1;
    return ia.localeCompare(ib);
}

/**
 * Compile dataMap dictionary into a multi-sheet XLSX workbook
 */
function buildWorkbookFromDataMap(dataMap = {}, dateFilter = null) {
    const wb = XLSX.utils.book_new();
    const filter = dateFilter && (dateFilter.from || dateFilter.to || dateFilter.fromVal || dateFilter.toVal)
        ? {
            from: dateFilter.from || (dateFilter.fromVal && dateFilter.fromVal.length === 7 ? dateFilter.fromVal + '-01' : dateFilter.fromVal || ''),
            to: dateFilter.to || (dateFilter.toVal || '')
        }
        : null;

    // ── 1. ROJMEL (DAILY ENTRIES) ──
    const rojmelRows = [];
    const dayKeys = Object.keys(dataMap)
        .filter(k => k.startsWith('khata:day:'))
        .sort((a, b) => a.localeCompare(b)); // Date-wise ascending

    dayKeys.forEach(k => {
        const dateStr = k.replace('khata:day:', '');
        if (!isDateInRange(dateStr, filter)) return;
        const day = parseVal(dataMap[k]);
        if (!day || typeof day !== 'object') return;

        (day.income || []).forEach(e => {
            rojmelRows.push({
                'Date': normalizeDateIso(dateStr) || dateStr,
                'Type': 'Aavak (Income)',
                'Name': (e.name || '').trim(),
                'Category': (e.category || '').trim(),
                'Sub Category (Master)': (e.master || '').trim(),
                'Amount (₹)': Number(e.amount) || 0,
                'Note': (e.note || '').trim(),
                'Pagar Type': (e.fixedLabel || e.pagarType || '').trim()
            });
        });

        (day.expense || []).forEach(e => {
            rojmelRows.push({
                'Date': normalizeDateIso(dateStr) || dateStr,
                'Type': 'Javak (Expense)',
                'Name': (e.name || '').trim(),
                'Category': (e.category || '').trim(),
                'Sub Category (Master)': (e.master || '').trim(),
                'Amount (₹)': Number(e.amount) || 0,
                'Note': (e.note || '').trim(),
                'Pagar Type': (e.fixedLabel || e.pagarType || '').trim()
            });
        });
    });

    rojmelRows.sort((a, b) => compareDateAsc(a['Date'], b['Date']));

    const wsRojmel = XLSX.utils.json_to_sheet(rojmelRows.length ? rojmelRows : [{ 'Info': 'No Rojmel entries yet' }]);
    if (rojmelRows.length) wsRojmel['!cols'] = autoFitColumns(rojmelRows, 14);
    XLSX.utils.book_append_sheet(wb, wsRojmel, 'Rojmel (Daily)');

    // ── 2. KHATA BOOK (ACCOUNTS & LEDGERS) ──
    const khataRows = [];
    const yInfoObj = parseVal(dataMap['khata:active_year_info']);
    const activeYId = (yInfoObj && yInfoObj.id) ? String(yInfoObj.id) : String(dataMap['khata:active_year'] || '');
    const rawAccounts = parseVal((activeYId && dataMap[`khata:accounts_${activeYId}`]) || dataMap['khata:accounts']);
    const accounts = Array.isArray(rawAccounts) ? rawAccounts : [];
    const rawMasters = parseVal((activeYId && dataMap[`khata:master_entries_${activeYId}`]) || dataMap['khata:master_entries']);
    const mastersList = Array.isArray(rawMasters) ? rawMasters : [];

    // Build complete account map (matches khata.html getAllKhataNames + all khata:acc:* keys)
    const accountMap = new Map(); // lowerName -> { name, ids: Set }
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

    const sortedAccounts = Array.from(accountMap.values()).sort((a, b) => a.name.localeCompare(b.name));
    sortedAccounts.forEach(accInfo => {
        const accName = accInfo.name;
        const lower = accName.toLowerCase();

        // Rojmel day entries for this account
        dayKeys.forEach(k => {
            const dateStr = k.replace('khata:day:', '');
            if (!isDateInRange(dateStr, filter)) return;
            const day = parseVal(dataMap[k]);
            if (!day || typeof day !== 'object') return;
            const normDate = normalizeDateIso(dateStr) || dateStr;
            (day.income || []).forEach(e => {
                if ((e.name || '').trim().toLowerCase() === lower) {
                    khataRows.push({
                        'Date': normDate,
                        'Account Name': accName,
                        'Type': 'Aavak (Income)',
                        'Aavak (₹)': Number(e.amount) || 0,
                        'Javak (₹)': 0,
                        'Note': (e.note || '').trim(),
                        'Sub Category': (e.master || e.category || '').trim(),
                        'Source': 'Rojmel Daily'
                    });
                }
            });
            (day.expense || []).forEach(e => {
                if ((e.name || '').trim().toLowerCase() === lower) {
                    khataRows.push({
                        'Date': normDate,
                        'Account Name': accName,
                        'Type': 'Javak (Expense)',
                        'Aavak (₹)': 0,
                        'Javak (₹)': Number(e.amount) || 0,
                        'Note': (e.note || '').trim(),
                        'Sub Category': (e.master || e.category || '').trim(),
                        'Source': 'Rojmel Daily'
                    });
                }
            });
        });

        // Khata manual entries across all matching keys (accId + auto:name), deduplicated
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
                    'Aavak (₹)': Number(m.aavak) || 0,
                    'Javak (₹)': Number(m.javak) || 0,
                    'Note': (m.note || '').trim(),
                    'Sub Category': (m.master || '').trim(),
                    'Source': 'Khata Manual'
                });
            });
        });
    });

    // Sort all Khata Book entries strictly date-wise ascending
    khataRows.sort((a, b) => compareDateAsc(a['Date'], b['Date']) || a['Account Name'].localeCompare(b['Account Name']));

    const wsKhata = XLSX.utils.json_to_sheet(khataRows.length ? khataRows : [{ 'Info': 'No Khata Book entries yet' }]);
    if (khataRows.length) wsKhata['!cols'] = autoFitColumns(khataRows, 15);
    XLSX.utils.book_append_sheet(wb, wsKhata, 'Khata Book');

    // ── 3. PAGAR - FIX WORKERS ──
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
        const netPayable = earned - upadTotal;

        fixPagarRows.push({
            'Slip No': slip.slipNo || (idx + 1),
            'Worker Name': slip.name.trim(),
            'Month': slip.month || '',
            'Monthly Salary (₹)': salary,
            'Present Days': days,
            'Extra Duties': dutiesVal,
            'Gross Salary (₹)': earned,
            'Upad Taken (₹)': upadTotal,
            'Net Payable (₹)': netPayable
        });
    });

    const wsFixPagar = XLSX.utils.json_to_sheet(fixPagarRows.length ? fixPagarRows : [{ 'Info': 'No Fix Worker slips' }]);
    if (fixPagarRows.length) wsFixPagar['!cols'] = autoFitColumns(fixPagarRows, 14);
    XLSX.utils.book_append_sheet(wb, wsFixPagar, 'Pagar - Fix Workers');

    // ── 4. PAGAR - DAILY OPERATORS ──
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
        let rate = 0;
        if (Array.isArray(pagar.ratesData) && pagar.ratesData[idx]) {
            rate = Number(pagar.ratesData[idx].rate) || 0;
        }
        if (!hasQtyFormat) {
            earned = Math.round(dutiesTotal * rate);
        }
        let upadTotal = 0;
        (slip.upad || []).forEach(u => {
            if (filter && u.date && !isDateInRange(u.date, filter)) return;
            upadTotal += Math.abs(Number(u.amount !== undefined ? u.amount : u.amt) || 0);
        });
        const netPayable = earned - upadTotal;

        opPagarRows.push({
            'Slip No': slip.slipNo || (idx + 1),
            'Operator Name': slip.name.trim(),
            'Month': slip.month || '',
            'Rate (₹)': rate,
            'Total Duties': dutiesTotal,
            'Gross Earned (₹)': earned,
            'Upad Taken (₹)': upadTotal,
            'Net Payable (₹)': netPayable
        });
    });

    const wsOpPagar = XLSX.utils.json_to_sheet(opPagarRows.length ? opPagarRows : [{ 'Info': 'No Operator slips' }]);
    if (opPagarRows.length) wsOpPagar['!cols'] = autoFitColumns(opPagarRows, 14);
    XLSX.utils.book_append_sheet(wb, wsOpPagar, 'Pagar - Daily Operators');

    // ── 5. MASTER ENTRIES LIST ──
    const masterRows = [];
    mastersList.forEach(m => {
        if (!m || !m.name) return;
        masterRows.push({
            'Name': (m.name || '').trim(),
            'Category': (m.category || '').trim(),
            'Sub Category / Master': (m.master || '').trim(),
            'Pagar Type': (m.pagarType || m.fixedLabel || '').trim(),
            'Salary / Rate (₹)': Number(m.amount || m.pagarAmount) || 0,
            'Note': (m.note || '').trim()
        });
    });

    const wsMasters = XLSX.utils.json_to_sheet(masterRows.length ? masterRows : [{ 'Info': 'No Master entries' }]);
    if (masterRows.length) wsMasters['!cols'] = autoFitColumns(masterRows, 15);
    XLSX.utils.book_append_sheet(wb, wsMasters, 'Master List');

    return wb;
}

/**
 * Compile MongoDB data into a multi-sheet Excel file.
 * Saves to C:\Expense_Data\ on local Windows, or returns workbook for download on Cloud.
 */
async function generateExcel(UserDataOrMap, username = 'valam') {
    const u = (username || 'valam').trim().toLowerCase();
    let dataMap = {};

    if (UserDataOrMap && typeof UserDataOrMap.find === 'function') {
        // Mongoose Model
        const records = await UserDataOrMap.find({ username: u }).lean();
        if (records && records.length) {
            records.forEach(r => { dataMap[r.key] = r.value; });
        }
    } else if (Array.isArray(UserDataOrMap)) {
        // Records array
        UserDataOrMap.forEach(r => { dataMap[r.key] = r.value; });
    } else if (UserDataOrMap && typeof UserDataOrMap === 'object') {
        // Already a dataMap dictionary
        dataMap = UserDataOrMap;
    }

    const wb = buildWorkbookFromDataMap(dataMap);

    // If on Cloud (Vercel) or not Windows, do not attempt local filesystem write
    if (!IS_LOCAL_WIN) {
        lastSavedTime = new Date().toISOString();
        return { success: true, isLocal: false, time: lastSavedTime, wb };
    }

    // ── WRITE FILE TO C:\Expense_Data (Local Windows only) ──
    try {
        XLSX.writeFile(wb, EXCEL_FILE);
        lastSavedTime = new Date().toISOString();
        console.log(`[ExcelSync] 💾 Successfully saved to: ${EXCEL_FILE} (${new Date().toLocaleTimeString()})`);
        return { success: true, isLocal: true, file: EXCEL_FILE, time: lastSavedTime, wb };
    } catch (err) {
        // If file is open in Microsoft Excel, write to fallback file
        console.warn(`[ExcelSync] Primary file locked (likely open in Excel). Writing to fallback: ${EXCEL_FALLBACK}`);
        try {
            XLSX.writeFile(wb, EXCEL_FALLBACK);
            lastSavedTime = new Date().toISOString();
            return { success: true, isLocal: true, file: EXCEL_FALLBACK, time: lastSavedTime, warning: 'Primary file was open in Excel', wb };
        } catch (e2) {
            console.error('[ExcelSync] Critical write error:', e2.message);
            return { success: false, isLocal: true, error: e2.message, wb };
        }
    }
}

/**
 * Open C:\Expense_Data folder in Windows File Explorer
 */
function openExcelFolder() {
    return new Promise((resolve, reject) => {
        if (!IS_LOCAL_WIN) {
            return reject(new Error('Folder opening only supported on local Windows machine'));
        }
        exec(`explorer.exe "${EXCEL_DIR}"`, (err) => {
            if (err) return reject(err);
            resolve(true);
        });
    });
}

/**
 * Open the Excel file directly in default application
 */
function openExcelFile() {
    return new Promise((resolve, reject) => {
        if (!IS_LOCAL_WIN) {
            return reject(new Error('File opening only supported on local Windows machine'));
        }
        const fileToOpen = fs.existsSync(EXCEL_FILE) ? EXCEL_FILE : EXCEL_FALLBACK;
        exec(`start "" "${fileToOpen}"`, (err) => {
            if (err) return reject(err);
            resolve(true);
        });
    });
}

function getStatus() {
    const isLocal = IS_LOCAL_WIN;
    const exists = isLocal && fs.existsSync(EXCEL_FILE);
    let size = 0;
    let modified = null;
    if (exists) {
        try {
            const stats = fs.statSync(EXCEL_FILE);
            size = stats.size;
            modified = stats.mtime.toISOString();
        } catch (e) { }
    }
    return {
        isLocal,
        folder: isLocal ? EXCEL_DIR : null,
        file: isLocal ? EXCEL_FILE : null,
        exists,
        size,
        lastModified: modified || lastSavedTime
    };
}

module.exports = {
    scheduleSync,
    buildWorkbookFromDataMap,
    generateExcel,
    openExcelFolder,
    openExcelFile,
    getStatus,
    IS_LOCAL_WIN,
    EXCEL_DIR,
    EXCEL_FILE
};
