const fs = require('fs');
const vm = require('vm');

const toCRLF = s => s.replace(/\r?\n/g, '\r\n');

// ==========================================
// 1. UPDATE pagar.html
// ==========================================
let pagar = fs.readFileSync('pagar.html', 'utf8');

// Add getCompanyTitle function above loadLocalStorageState
const oldAboveLoad = toCRLF(`        let globalCompanyName = 'TAPU FAB';
        let globalMonthLabel = (() => { const mn = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]; const now = new Date(); return \`\${mn[now.getMonth()]} \${getActiveYear()} पगार\`; })();`);

const newAboveLoad = toCRLF(`        let globalCompanyName = 'TAPU FAB';
        let globalMonthLabel = (() => { const mn = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]; const now = new Date(); return \`\${mn[now.getMonth()]} \${getActiveYear()} पगार\`; })();

        function getCompanyTitle() {
            if (globalCompanyName && globalCompanyName.trim() && globalCompanyName.trim() !== 'TAPU FAB') {
                return globalCompanyName.trim();
            }
            const u = getAuthUser();
            const stored = (u ? localStorage.getItem('u:' + u + ':khata:company_name') : null) ||
                           localStorage.getItem('khata:company_name') ||
                           (u ? localStorage.getItem('u:' + u + ':company_name') : null) ||
                           localStorage.getItem('company_name');
            if (stored && stored.trim() && stored.trim() !== 'TAPU FAB') {
                globalCompanyName = stored.trim();
                return globalCompanyName;
            }
            try {
                const curY = getActiveYear();
                const rawPagar = (u ? localStorage.getItem('u:' + u + ':khata_pagar_data_' + curY) : null) ||
                                 localStorage.getItem('khata_pagar_data_' + curY) ||
                                 (u ? localStorage.getItem('u:' + u + ':khata_pagar_data') : null) ||
                                 localStorage.getItem('khata_pagar_data');
                if (rawPagar) {
                    const p = JSON.parse(rawPagar);
                    if (p && p.globalCompanyName && p.globalCompanyName.trim() && p.globalCompanyName.trim() !== 'TAPU FAB') {
                        globalCompanyName = p.globalCompanyName.trim();
                        return globalCompanyName;
                    }
                }
            } catch (e) { }
            return globalCompanyName || 'TAPU FAB';
        }`);

if (!pagar.includes(oldAboveLoad)) {
    throw new Error('oldAboveLoad not found in pagar.html');
}
pagar = pagar.replace(oldAboveLoad, newAboveLoad);

// Replace slip template occurrences of company title in Op slips & Fix slips
const oldSlipTitle = `<span style="text-decoration:underline;">\${globalCompanyName || slip.company || 'TAPU FAB'}</span>`;
const newSlipTitle = `<span style="text-decoration:underline;">\${getCompanyTitle()}</span>`;

if (!pagar.includes(oldSlipTitle)) {
    throw new Error('oldSlipTitle not found in pagar.html');
}
// Replace all occurrences in pagar.html
pagar = pagar.replaceAll(oldSlipTitle, newSlipTitle);

// Ensure renderOpSlips and renderFixSlips are called on sync & storage events
const oldSyncBlock = toCRLF(`            if (ev.data.type === 'company-updated' || ev.data.type === 'day-updated') {
                if (ev.data.company && ev.data.company.trim()) {
                    globalCompanyName = ev.data.company.trim();
                    opSlipsData.forEach(s => s.company = globalCompanyName);
                    fixSlipsData.forEach(s => s.company = globalCompanyName);
                }
                await loadLocalStorageState();
                await syncAllKhataData();
                if (currentTab === 'op_slips') renderOpSlips();
                else if (currentTab === 'fix_slips') renderFixSlips();
                else if (currentTab === 'op_total') renderOpTotalTable();
                else if (currentTab === 'fix_total') renderFixTotalTable();
            }
        });

        window.addEventListener('storage', async (ev) => {
            if (ev.key && (ev.key.includes('company_name') || ev.key.includes('khata_pagar_data'))) {
                await loadLocalStorageState();
                if (currentTab === 'op_slips') renderOpSlips();
                else if (currentTab === 'fix_slips') renderFixSlips();
                else if (currentTab === 'op_total') renderOpTotalTable();
                else if (currentTab === 'fix_total') renderFixTotalTable();
            }
        });`);

const newSyncBlock = toCRLF(`            if (ev.data.type === 'company-updated' || ev.data.type === 'day-updated') {
                if (ev.data.company && ev.data.company.trim()) {
                    globalCompanyName = ev.data.company.trim();
                    opSlipsData.forEach(s => s.company = globalCompanyName);
                    fixSlipsData.forEach(s => s.company = globalCompanyName);
                }
                await loadLocalStorageState();
                await syncAllKhataData();
                renderOpSlips();
                renderFixSlips();
                if (currentTab === 'op_total') renderOpTotalTable();
                else if (currentTab === 'fix_total') renderFixTotalTable();
            }
        });

        window.addEventListener('storage', async (ev) => {
            if (ev.key && (ev.key.includes('company_name') || ev.key.includes('khata_pagar_data'))) {
                await loadLocalStorageState();
                renderOpSlips();
                renderFixSlips();
                if (currentTab === 'op_total') renderOpTotalTable();
                else if (currentTab === 'fix_total') renderFixTotalTable();
            }
        });`);

if (!pagar.includes(oldSyncBlock)) {
    throw new Error('oldSyncBlock not found in pagar.html');
}
pagar = pagar.replace(oldSyncBlock, newSyncBlock);

// Window focus event in pagar.html: re-render slips as well
const oldFocusBlock = toCRLF(`        window.addEventListener('focus', async () => {
            // Skip re-render if user is currently typing in an input / textarea
            const active = document.activeElement;
            if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT')) return;
            await loadLocalStorageState();
            await syncAllKhataData();
            if (currentTab === 'op_slips') renderOpSlips();
            else if (currentTab === 'fix_slips') renderFixSlips();
            else if (currentTab === 'op_total') renderOpTotalTable();
            else if (currentTab === 'fix_total') renderFixTotalTable();
        });`);

const newFocusBlock = toCRLF(`        window.addEventListener('focus', async () => {
            // Skip re-render if user is currently typing in an input / textarea
            const active = document.activeElement;
            if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT')) return;
            await loadLocalStorageState();
            await syncAllKhataData();
            renderOpSlips();
            renderFixSlips();
            if (currentTab === 'op_total') renderOpTotalTable();
            else if (currentTab === 'fix_total') renderFixTotalTable();
        });`);

if (!pagar.includes(oldFocusBlock)) {
    throw new Error('oldFocusBlock not found in pagar.html');
}
pagar = pagar.replace(oldFocusBlock, newFocusBlock);

fs.writeFileSync('pagar.html', pagar, 'utf8');
console.log('pagar.html updated');

// ==========================================
// 2. UPDATE dilyex.html
// ==========================================
let dilyex = fs.readFileSync('dilyex.html', 'utf8');

// A. Update saveGlobalCompanyName in dilyex.html to set all keys
const oldDilyexSave = toCRLF(`        async function saveGlobalCompanyName(newComp) {
            const comp = (newComp || '').trim() || 'TAPU FAB';
            try {
                await storageSet('khata:company_name', comp);
                localStorage.setItem(getUserStorageKey('khata:company_name'), comp);
                localStorage.setItem('khata:company_name', comp);

                // Get active year to also update year-specific pagar key
                const curY = localStorage.getItem('khata:active_year') || String(new Date().getFullYear());

                // Update BOTH the generic and year-specific pagar data keys
                // pagar.html reads from khata_pagar_data_YEAR (year-specific) first
                const keysToUpdate = [\`khata_pagar_data_\${curY}\`, 'khata_pagar_data'];
                for (const pagarKey of keysToUpdate) {
                    let pagarData = {};
                    const rawPagar = await storageGet(pagarKey) || localStorage.getItem(getUserStorageKey(pagarKey)) || localStorage.getItem(pagarKey);
                    if (!rawPagar && pagarKey !== 'khata_pagar_data') continue; // skip if year-key has no data yet
                    if (rawPagar) {
                        try { pagarData = JSON.parse(rawPagar); } catch (e) { }
                    }
                    pagarData.globalCompanyName = comp;
                    if (pagarData.opSlipsData && Array.isArray(pagarData.opSlipsData)) {
                        pagarData.opSlipsData.forEach(s => s.company = comp);
                    }
                    if (pagarData.fixSlipsData && Array.isArray(pagarData.fixSlipsData)) {
                        pagarData.fixSlipsData.forEach(s => s.company = comp);
                    }
                    await storageSet(pagarKey, JSON.stringify(pagarData));
                    localStorage.setItem(getUserStorageKey(pagarKey), JSON.stringify(pagarData));
                    localStorage.setItem(pagarKey, JSON.stringify(pagarData));
                }

                try { syncChannel.postMessage({ type: 'company-updated', company: comp }); } catch (e) { }
                setStatus(\`✅ Company "\${comp}" saved — all pagar slips updated!\`, false);
            } catch (e) { console.error(e); }
        }`);

const newDilyexSave = toCRLF(`        async function saveGlobalCompanyName(newComp) {
            const comp = (newComp || '').trim() || 'TAPU FAB';
            try {
                await storageSet('khata:company_name', comp);
                userLocalSet('khata:company_name', comp);
                localStorage.setItem(getUserStorageKey('khata:company_name'), comp);
                localStorage.setItem('khata:company_name', comp);
                localStorage.setItem(getUserStorageKey('company_name'), comp);
                localStorage.setItem('company_name', comp);

                // Get active year to also update year-specific pagar key
                const curY = localStorage.getItem('khata:active_year') || String(new Date().getFullYear());

                // Update BOTH the generic and year-specific pagar data keys
                const keysToUpdate = [\`khata_pagar_data_\${curY}\`, 'khata_pagar_data'];
                for (const pagarKey of keysToUpdate) {
                    let pagarData = {};
                    const rawPagar = await storageGet(pagarKey) || localStorage.getItem(getUserStorageKey(pagarKey)) || localStorage.getItem(pagarKey);
                    if (rawPagar) {
                        try { pagarData = JSON.parse(rawPagar); } catch (e) { }
                    }
                    pagarData.globalCompanyName = comp;
                    if (pagarData.opSlipsData && Array.isArray(pagarData.opSlipsData)) {
                        pagarData.opSlipsData.forEach(s => s.company = comp);
                    }
                    if (pagarData.fixSlipsData && Array.isArray(pagarData.fixSlipsData)) {
                        pagarData.fixSlipsData.forEach(s => s.company = comp);
                    }
                    await storageSet(pagarKey, JSON.stringify(pagarData));
                    localStorage.setItem(getUserStorageKey(pagarKey), JSON.stringify(pagarData));
                    localStorage.setItem(pagarKey, JSON.stringify(pagarData));
                }

                try { syncChannel.postMessage({ type: 'company-updated', company: comp }); } catch (e) { }
                setStatus(\`✅ Company "\${comp}" saved — all pagar slips updated!\`, false);
            } catch (e) { console.error(e); }
        }`);

if (!dilyex.includes(oldDilyexSave)) {
    throw new Error('oldDilyexSave not found in dilyex.html');
}
dilyex = dilyex.replace(oldDilyexSave, newDilyexSave);

// B. In dilyex.html, add input & change event listener to masterCompanyName
const oldDilyexBtn = toCRLF(`        if ($('saveCompanyNameBtn')) {
            $('saveCompanyNameBtn').addEventListener('click', async () => {`);

const newDilyexBtn = toCRLF(`        if ($('masterCompanyName')) {
            $('masterCompanyName').addEventListener('input', e => {
                const val = (e.target.value || '').trim();
                if (val) saveGlobalCompanyName(val);
            });
            $('masterCompanyName').addEventListener('change', e => {
                const val = (e.target.value || '').trim();
                if (val) saveGlobalCompanyName(val);
            });
        }

        if ($('saveCompanyNameBtn')) {
            $('saveCompanyNameBtn').addEventListener('click', async () => {`);

if (!dilyex.includes(oldDilyexBtn)) {
    throw new Error('oldDilyexBtn not found in dilyex.html');
}
dilyex = dilyex.replace(oldDilyexBtn, newDilyexBtn);

fs.writeFileSync('dilyex.html', dilyex, 'utf8');
console.log('dilyex.html updated');

// ==========================================
// 3. UPDATE khata.html
// ==========================================
let khata = fs.readFileSync('khata.html', 'utf8');

// Ensure khata.html input listener is present
const oldKhataInput = toCRLF(`        if ($('masterCompanyName')) {
            $('masterCompanyName').addEventListener('change', async (e) => {
                const val = (e.target.value || '').trim();
                if (val) await saveGlobalCompanyName(val);
            });
        }`);

const newKhataInput = toCRLF(`        if ($('masterCompanyName')) {
            $('masterCompanyName').addEventListener('input', e => {
                const val = (e.target.value || '').trim();
                if (val) saveGlobalCompanyName(val);
            });
            $('masterCompanyName').addEventListener('change', e => {
                const val = (e.target.value || '').trim();
                if (val) saveGlobalCompanyName(val);
            });
        }`);

if (khata.includes(oldKhataInput)) {
    khata = khata.replace(oldKhataInput, newKhataInput);
    fs.writeFileSync('khata.html', khata, 'utf8');
    console.log('khata.html updated');
}

// ==========================================
// VALIDATE ALL SCRIPTS
// ==========================================
[
    { name: 'pagar.html', content: fs.readFileSync('pagar.html', 'utf8') },
    { name: 'dilyex.html', content: fs.readFileSync('dilyex.html', 'utf8') },
    { name: 'khata.html', content: fs.readFileSync('khata.html', 'utf8') }
].forEach(f => {
    const scripts = f.content.match(/<script[\s\S]*?<\/script>/gi) || [];
    scripts.forEach((s, idx) => {
        const code = s.replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '');
        new vm.Script(code, { filename: f.name + '_script_' + idx });
    });
    console.log(f.name, 'ALL SCRIPTS VALIDATED OK');
});

