// api/index.js — Vercel Serverless Function (Express Backend)
// Handles dynamic API requests: Cloud Auth, Accounts, Rojmel, Khata, Payroll.
// Static files (HTML, CSS, JS) are served directly by Vercel CDN.

'use strict';

const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const XLSX = require('xlsx');
const excelSync = require('../excelSync');

const app = express();

// ── Middleware ──
app.use(cors());
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));
app.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    next();
});

// ── Security & Password Utilities (No external dependencies) ──
const AUTH_SECRET = process.env.JWT_SECRET || process.env.SESSION_SECRET || 'expense-management-cloud-secret-2026';

function hashPassword(password, salt) {
    return crypto.pbkdf2Sync(String(password), String(salt), 10000, 64, 'sha512').toString('hex');
}

function generateToken(username) {
    const payload = `${username}:${Date.now()}:${crypto.randomBytes(16).toString('hex')}`;
    const signature = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('hex');
    return Buffer.from(`${payload}:${signature}`).toString('base64');
}

function verifyToken(token) {
    if (!token) return null;
    try {
        const raw = Buffer.from(token, 'base64').toString('utf8');
        const parts = raw.split(':');
        if (parts.length < 4) return null;
        const username = parts[0];
        const timestamp = parts[1];
        const random = parts[2];
        const signature = parts[3];
        const payload = `${username}:${timestamp}:${random}`;
        const expectedSig = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('hex');
        if (crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSig))) {
            return username.toLowerCase();
        }
    } catch (e) {
        return null;
    }
    return null;
}

// ── MongoDB Schemas & Models ──
const accountSchema = new mongoose.Schema({
    username: { type: String, required: true, unique: true, trim: true, lowercase: true },
    displayName: { type: String, trim: true },
    passwordHash: { type: String, default: '' },
    salt: { type: String, default: '' },
    phone: { type: String, default: '' },
    email: { type: String, default: '' },
    pwVersion: { type: Number, default: 1 },
    otpHash: { type: String, default: '' },
    otpExpiresAt: { type: Number, default: 0 },
    otpAttempts: { type: Number, default: 0 },
    createdAt: { type: Date, default: Date.now },
    lastLogin: { type: Date }
});

const userDataSchema = new mongoose.Schema({
    username: { type: String, required: true, trim: true, lowercase: true, index: true },
    key: { type: String, required: true, trim: true, index: true },
    value: { type: mongoose.Schema.Types.Mixed, default: null },
    updatedAt: { type: Date, default: Date.now, index: true }
});
userDataSchema.index({ username: 1, key: 1 }, { unique: true });

const Account = mongoose.models.Account || mongoose.model('Account', accountSchema);
const UserData = mongoose.models.UserData || mongoose.model('UserData', userDataSchema);

function getMongoUri() {
    return (
        process.env.MONGO_URI ||
        process.env.MONGODB_URI ||
        process.env.MONGO_URL ||
        process.env.MONGODB_URL ||
        process.env.DATABASE_URL ||
        ''
    ).trim();
}

// ── Database Connection with Serverless Caching & Auto-Reconnect ──
let cachedPromise = null;

mongoose.connection.on('disconnected', () => { cachedPromise = null; });
mongoose.connection.on('error', () => { cachedPromise = null; });

async function connectDB() {
    const state = mongoose.connection.readyState;
    if (state === 1) {
        return mongoose.connection;
    }

    const MONGO_URI = getMongoUri();
    if (!MONGO_URI) {
        return null;
    }

    // Only reuse cachedPromise if actively connecting (readyState === 2)
    if (state !== 2 || !cachedPromise) {
        cachedPromise = mongoose.connect(MONGO_URI, {
            bufferCommands: false,
            serverSelectionTimeoutMS: 9000,
            connectTimeoutMS: 9000,
            socketTimeoutMS: 20000,
            maxPoolSize: 10
        }).then(m => {
            if (mongoose.connection.readyState !== 1) cachedPromise = null;
            return m;
        }).catch(err => {
            console.warn('[MongoDB Connect Warning]', err.message);
            cachedPromise = null;
            return null;
        });
    }

    return cachedPromise;
}

function isDbOnline() {
    return mongoose.connection && mongoose.connection.readyState === 1;
}

// ── In-Memory Cloud Storage Fallback (Guarantees 100% functionality on Vercel) ──
const memoryAccounts = [{ username: 'valam', displayName: 'Valam', createdAt: new Date() }];
const memoryData = {}; // memoryData[username][key] = value

function getMemoryDataForUser(u) {
    if (!memoryData[u]) memoryData[u] = {};
    return memoryData[u];
}

// Optional DB connection attempt middleware (never blocks with 503)
async function ensureDbAttempt(req, res, next) {
    if (!isDbOnline() && getMongoUri()) {
        try { await connectDB(); } catch (e) { }
    }
    next();
}

// ── Authentication & Isolation Middleware ──
function getAuthUser(req) {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
        const token = authHeader.slice(7).trim();
        const u = verifyToken(token);
        if (u) return u;
    }
    const headerUser = (req.headers['x-auth-user'] || '').trim().toLowerCase();
    if (headerUser) return headerUser;
    return null;
}

function requireUserAccess(req, res, next) {
    const targetUser = (req.params.username || '').trim().toLowerCase();
    const authUser = getAuthUser(req);
    if (authUser && targetUser && authUser !== targetUser) {
        return res.status(403).json({ success: false, error: 'Access denied: unauthorized account data' });
    }
    next();
}

// ── API Router ──
const router = express.Router();

// Health Check — Always returns 200 OK with accurate database state
router.get('/health', async (req, res) => {
    const isConfigured = Boolean(getMongoUri());
    let dbStatus = isConfigured ? 'disconnected' : 'not_configured';

    if (mongoose.connection.readyState === 1) {
        dbStatus = 'connected';
    } else if (isConfigured) {
        try {
            await connectDB();
            if (mongoose.connection.readyState === 1) dbStatus = 'connected';
        } catch (e) { }
    }

    res.status(200).json({
        status: 'ok',
        database: dbStatus,
        configured: isConfigured,
        hasMongoUri: isConfigured,
        isVercel: true,
        uptime: process.uptime()
    });
});

// ── 1-Click Multi-Account selection / instant passwordless authentication ──
router.post('/auth/select', ensureDbAttempt, async (req, res) => {
    try {
        const rawUname = (req.body.username || '').trim();
        if (!rawUname) return res.status(400).json({ success: false, error: 'Username is required' });
        const lower = rawUname.toLowerCase();
        const dispName = rawUname.charAt(0).toUpperCase() + rawUname.slice(1);

        if (isDbOnline()) {
            try {
                let acc = await Account.findOne({ username: lower });
                if (!acc) {
                    acc = await Account.create({
                        username: lower,
                        displayName: dispName,
                        createdAt: new Date(),
                        lastLogin: new Date()
                    });
                } else {
                    acc.lastLogin = new Date();
                    await acc.save();
                }
            } catch (e) {
                console.warn('[DB select fallback to memory]', e.message);
            }
        }

        // Always update memory storage too
        if (!memoryAccounts.some(a => a.username.toLowerCase() === lower)) {
            memoryAccounts.push({ username: lower, displayName: dispName, createdAt: new Date() });
        }

        const token = generateToken(lower);
        res.json({
            success: true,
            token: token,
            user: {
                username: lower,
                displayName: dispName
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Get Accounts
router.get('/auth/accounts', ensureDbAttempt, async (req, res) => {
    try {
        if (isDbOnline()) {
            try {
                const hasValam = await Account.findOne({ username: 'valam' });
                if (!hasValam) {
                    try { await Account.create({ username: 'valam', displayName: 'Valam' }); } catch (e) { }
                }
                const accounts = await Account.find({}).sort({ createdAt: 1 });
                if (accounts && accounts.length > 0) {
                    return res.json({
                        success: true,
                        accounts: accounts.map(a => ({
                            username: a.displayName || a.username,
                            createdAt: a.createdAt
                        }))
                    });
                }
            } catch (e) { }
        }

        // Memory fallback
        if (!memoryAccounts.some(a => a.username.toLowerCase() === 'valam')) {
            memoryAccounts.unshift({ username: 'valam', displayName: 'Valam', createdAt: new Date() });
        }
        res.json({
            success: true,
            accounts: memoryAccounts.map(a => ({
                username: a.displayName || a.username,
                createdAt: a.createdAt
            }))
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.delete('/auth/accounts/:username', ensureDbAttempt, async (req, res) => {
    try {
        const lower = (req.params.username || '').trim().toLowerCase();
        if (lower === 'valam') return res.status(400).json({ success: false, error: 'Valam is default account and cannot be deleted.' });

        if (isDbOnline()) {
            try {
                await Account.deleteOne({ username: lower });
                await UserData.deleteMany({ username: lower });
            } catch (e) { }
        }

        const idx = memoryAccounts.findIndex(a => a.username.toLowerCase() === lower);
        if (idx !== -1) memoryAccounts.splice(idx, 1);
        delete memoryData[lower];

        res.json({ success: true, message: `Account ${lower} deleted` });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.get('/accounts', ensureDbAttempt, async (req, res) => {
    // Alias to /auth/accounts
    if (isDbOnline()) {
        try {
            const hasValam = await Account.findOne({ username: 'valam' });
            if (!hasValam) {
                try { await Account.create({ username: 'valam', displayName: 'Valam' }); } catch (e) { }
            }
            const accounts = await Account.find({}).sort({ createdAt: 1 });
            return res.json({
                success: true,
                accounts: accounts.map(a => ({
                    username: a.displayName || a.username,
                    hasPassword: Boolean(a.passwordHash)
                }))
            });
        } catch (e) { }
    }

    res.json({
        success: true,
        accounts: memoryAccounts.map(a => ({
            username: a.displayName || a.username,
            hasPassword: false
        }))
    });
});

router.post('/accounts', ensureDbAttempt, async (req, res) => {
    try {
        const rawUname = (req.body.username || '').trim();
        if (!rawUname) return res.status(400).json({ success: false, error: 'Username is required' });
        const lower = rawUname.toLowerCase();
        const disp = rawUname.charAt(0).toUpperCase() + rawUname.slice(1);

        if (!memoryAccounts.some(a => a.username.toLowerCase() === lower)) {
            memoryAccounts.push({ username: lower, displayName: disp, createdAt: new Date() });
        }

        if (isDbOnline()) {
            try {
                let acc = await Account.findOne({ username: lower });
                if (!acc) {
                    acc = await Account.create({
                        username: lower,
                        displayName: disp,
                        createdAt: new Date()
                    });
                }
            } catch (e) { }
        }

        res.status(201).json({
            success: true,
            account: { username: disp, hasPassword: false }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.delete('/accounts/:username', ensureDbAttempt, requireUserAccess, async (req, res) => {
    const lower = (req.params.username || '').trim().toLowerCase();
    if (lower === 'valam') return res.status(400).json({ success: false, error: 'Valam cannot be deleted.' });

    if (isDbOnline()) {
        try {
            await Account.deleteOne({ username: lower });
            await UserData.deleteMany({ username: lower });
        } catch (e) { }
    }

    const idx = memoryAccounts.findIndex(a => a.username.toLowerCase() === lower);
    if (idx !== -1) memoryAccounts.splice(idx, 1);
    delete memoryData[lower];

    res.json({ success: true, message: `Account ${lower} deleted` });
});

// ── App Password Lock & Recovery (Phone + Email) ──
function normLockPhone(p) { return String(p || '').replace(/\D/g, ''); }
function phoneMatchesLock(a, b) {
    const da = normLockPhone(a), db = normLockPhone(b);
    if (!da || !db) return false;
    if (da === db) return true;
    return da.length >= 10 && db.length >= 10 && da.slice(-10) === db.slice(-10);
}
function normLockEmail(e) { return String(e || '').trim().toLowerCase(); }
function maskLockPhone(p) {
    const d = normLockPhone(p);
    if (!d) return '';
    return d.length > 4 ? '••••••' + d.slice(-4) : '••••';
}
function maskLockEmail(e) {
    const s = normLockEmail(e);
    if (!s || !s.includes('@')) return '';
    const [u, dom] = s.split('@');
    return (u.slice(0, 1) || '*') + '***@' + dom;
}
function generateResetToken(username, pwVersion) {
    const exp = Date.now() + 10 * 60 * 1000;
    const payload = `rst:${username}:${pwVersion}:${exp}:${crypto.randomBytes(8).toString('hex')}`;
    const sig = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('hex');
    return Buffer.from(`${payload}:${sig}`).toString('base64');
}
function verifyResetToken(token, username, pwVersion) {
    if (!token) return false;
    try {
        const raw = Buffer.from(token, 'base64').toString('utf8');
        const parts = raw.split(':');
        if (parts.length !== 6 || parts[0] !== 'rst') return false;
        const [kind, u, ver, expStr, rnd, sig] = parts;
        if (u !== username || Number(ver) !== Number(pwVersion) || Date.now() > Number(expStr)) return false;
        const payload = `${kind}:${u}:${ver}:${expStr}:${rnd}`;
        const expected = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('hex');
        return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
    } catch (e) { return false; }
}
function hashLockOtp(username, otp) {
    return crypto.createHmac('sha256', AUTH_SECRET).update(`otp:${username}:${String(otp).trim()}`).digest('hex');
}
function getGmailOtpCreds() {
    let user = (process.env.GMAIL_USER || process.env.EMAIL_USER || '').trim().replace(/^["']|["']$/g, '');
    if (user && !user.includes('@')) user += '@gmail.com';
    const pass = String(
        process.env.GMAIL_APP_PASSWORD ||
        process.env.GMAIL_PASSWORD ||
        process.env.GMAIL_PASS ||
        process.env.EMAIL_APP_PASSWORD ||
        process.env.EMAIL_PASS ||
        ''
    ).trim().replace(/^["']|["']$/g, '').replace(/\s+/g, '');
    return (user && pass) ? { user, pass } : null;
}
function isOtpEmailConfigured() {
    if (process.env.RESEND_API_KEY && process.env.RESEND_API_KEY.trim()) return true;
    if (getGmailOtpCreds()) return true;
    if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) return true;
    return false;
}
async function sendLockOtpEmail(toEmail, otp, dispName) {
    const appLabel = dispName || 'Rojmel';
    const subject = `${appLabel} Password Reset OTP: ${otp}`;
    const text = `Your ${appLabel} password reset OTP is ${otp}.\n\nThis code is valid for 10 minutes. If you did not request a password reset, please ignore this email.`;
    const html = `<div style="font-family:Arial,sans-serif;max-width:460px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:14px;background:#ffffff;color:#1e293b;">
        <h2 style="margin:0 0 8px;font-size:20px;color:#0f172a;">Password Reset OTP</h2>
        <p style="margin:0 0 18px;font-size:14px;color:#475569;">Use the 6-digit code below to reset the password for <strong>${appLabel}</strong>:</p>
        <div style="font-size:30px;font-weight:800;letter-spacing:8px;text-align:center;padding:16px;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:10px;color:#0f172a;margin-bottom:18px;">${otp}</div>
        <p style="margin:0;font-size:12px;color:#64748b;">This OTP expires in 10 minutes. If you did not request this, you can safely ignore this email.</p>
    </div>`;

    if (process.env.RESEND_API_KEY && process.env.RESEND_API_KEY.trim()) {
        const fromAddr = (process.env.RESEND_FROM || process.env.EMAIL_FROM || 'Rojmel App <onboarding@resend.dev>').trim();
        const resp = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${process.env.RESEND_API_KEY.trim()}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ from: fromAddr, to: [toEmail], subject, html, text })
        });
        if (!resp.ok) {
            const errBody = await resp.text().catch(() => '');
            throw new Error(`Resend email failed (${resp.status}): ${errBody.slice(0, 180)}`);
        }
        return true;
    }

    let transporter;
    let fromAddr;
    const gmailCreds = getGmailOtpCreds();
    if (gmailCreds) {
        transporter = nodemailer.createTransport({
            host: 'smtp.gmail.com',
            port: 465,
            secure: true,
            auth: { user: gmailCreds.user, pass: gmailCreds.pass }
        });
        fromAddr = (process.env.EMAIL_FROM || `"${appLabel} App" <${gmailCreds.user}>`).trim();
    } else if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
        const port = Number(process.env.SMTP_PORT || 587);
        transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST.trim(),
            port,
            secure: port === 465,
            auth: { user: process.env.SMTP_USER.trim(), pass: process.env.SMTP_PASS }
        });
        fromAddr = (process.env.EMAIL_FROM || process.env.SMTP_USER.trim()).trim();
    } else {
        throw new Error('No email provider configured.');
    }

    try {
        await transporter.sendMail({ from: fromAddr, to: toEmail, subject, text, html });
    } catch (mailErr) {
        const msg = String(mailErr && mailErr.message || '');
        if (msg.includes('535') || msg.includes('BadCredentials') || msg.includes('Invalid login')) {
            const who = gmailCreds ? gmailCreds.user : (process.env.SMTP_USER || 'SMTP user');
            throw new Error(`Gmail rejected login for "${who}" (535). Check GMAIL_USER and 16-letter GMAIL_APP_PASSWORD in Vercel Environment Variables, then Redeploy.`);
        }
        throw mailErr;
    }
    return true;
}
function isOtpSmsConfigured() {
    if (process.env.FAST2SMS_API_KEY && process.env.FAST2SMS_API_KEY.trim()) return true;
    if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_PHONE_NUMBER) return true;
    return false;
}
async function sendLockOtpSms(toPhone, otp, dispName) {
    const digits = normLockPhone(toPhone);
    if (process.env.FAST2SMS_API_KEY && process.env.FAST2SMS_API_KEY.trim()) {
        const local10 = digits.length > 10 ? digits.slice(-10) : digits;
        const resp = await fetch('https://www.fast2sms.com/dev/bulkV2', {
            method: 'POST',
            headers: {
                'authorization': process.env.FAST2SMS_API_KEY.trim(),
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                route: 'q',
                message: `Your ${dispName || 'Rojmel'} OTP is ${otp}. Valid for 10 minutes.`,
                language: 'english',
                flash: 0,
                numbers: local10
            })
        });
        if (!resp.ok) {
            const errBody = await resp.text().catch(() => '');
            throw new Error(`SMS failed (${resp.status}): ${errBody.slice(0, 150)}`);
        }
        return true;
    }
    if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_PHONE_NUMBER) {
        const sid = process.env.TWILIO_ACCOUNT_SID.trim();
        const auth = Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN.trim()}`).toString('base64');
        const toE164 = digits.length === 10 ? `+91${digits}` : `+${digits}`;
        const form = new URLSearchParams({
            To: toE164,
            From: process.env.TWILIO_PHONE_NUMBER.trim(),
            Body: `Your ${dispName || 'Rojmel'} OTP is ${otp}. Valid for 10 minutes.`
        });
        const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
            method: 'POST',
            headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            body: form.toString()
        });
        if (!resp.ok) {
            const errBody = await resp.text().catch(() => '');
            throw new Error(`Twilio SMS failed (${resp.status}): ${errBody.slice(0, 150)}`);
        }
        return true;
    }
    throw new Error('SMS OTP is not configured.');
}
async function verifyAndConsumeLockOtp(acc, rawOtp, saveFn) {
    const otp = String(rawOtp || '').replace(/\D/g, '');
    if (!acc.otpHash || !acc.otpExpiresAt) {
        return { ok: false, status: 400, error: 'Please request an OTP first.' };
    }
    if (Date.now() > Number(acc.otpExpiresAt)) {
        acc.otpHash = ''; acc.otpExpiresAt = 0; acc.otpAttempts = 0;
        await saveFn();
        return { ok: false, status: 401, error: 'OTP expired. Please request a new OTP.' };
    }
    if (Number(acc.otpAttempts || 0) >= 5) {
        acc.otpHash = ''; acc.otpExpiresAt = 0; acc.otpAttempts = 0;
        await saveFn();
        return { ok: false, status: 429, error: 'Too many wrong OTP attempts. Please request a new OTP.' };
    }
    const expected = hashLockOtp(acc.username, otp);
    const matches = otp.length === 6 && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(acc.otpHash));
    if (!matches) {
        acc.otpAttempts = Number(acc.otpAttempts || 0) + 1;
        await saveFn();
        return { ok: false, status: 401, error: 'Invalid OTP. Please check the 6-digit code.' };
    }
    acc.otpHash = ''; acc.otpExpiresAt = 0; acc.otpAttempts = 0;
    await saveFn();
    return { ok: true };
}
async function getOrCreateLockAccountVercel(rawU) {
    const lower = String(rawU || 'valam').trim().toLowerCase() || 'valam';
    const disp = lower.charAt(0).toUpperCase() + lower.slice(1);
    if (isDbOnline()) {
        let acc = await Account.findOne({ username: lower });
        if (!acc) {
            acc = await Account.create({ username: lower, displayName: disp, pwVersion: 1, createdAt: new Date() });
        }
        return { acc, isMem: false };
    }
    let acc = memoryAccounts.find(a => a.username.toLowerCase() === lower);
    if (!acc) {
        acc = { username: lower, displayName: disp, passwordHash: '', salt: '', phone: '', email: '', pwVersion: 1, otpHash: '', otpExpiresAt: 0, otpAttempts: 0, createdAt: new Date() };
        memoryAccounts.push(acc);
    }
    return { acc, isMem: true };
}

router.get('/auth/lock/status', ensureDbAttempt, async (req, res) => {
    try {
        const u = (req.query.username || 'valam').trim().toLowerCase() || 'valam';
        const { acc } = await getOrCreateLockAccountVercel(u);
        res.json({
            success: true,
            username: acc.username,
            hasPassword: Boolean(acc.passwordHash),
            pwVersion: Number(acc.pwVersion) || 1,
            phoneMask: maskLockPhone(acc.phone),
            emailMask: maskLockEmail(acc.email)
        });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

router.post('/auth/lock/setup', ensureDbAttempt, async (req, res) => {
    try {
        const u = (req.body.username || 'valam').trim().toLowerCase() || 'valam';
        const currentPassword = String(req.body.currentPassword || '');
        const newPassword = String(req.body.newPassword || '').trim();
        const keepRecovery = Boolean(req.body.keepRecovery);
        const phone = String(req.body.phone || '').trim();
        const email = normLockEmail(req.body.email);

        if (newPassword.length < 4) return res.status(400).json({ success: false, error: 'Password must be at least 4 characters.' });

        const { acc, isMem } = await getOrCreateLockAccountVercel(u);
        const saveAcc = () => isMem ? Promise.resolve() : acc.save();
        if (acc.passwordHash) {
            const curOk = currentPassword && hashPassword(currentPassword, acc.salt) === acc.passwordHash;
            if (!curOk) return res.status(401).json({ success: false, error: 'Current password is incorrect.' });
            const otpCheck = await verifyAndConsumeLockOtp(acc, req.body.otp, saveAcc);
            if (!otpCheck.ok) return res.status(otpCheck.status).json({ success: false, error: otpCheck.error });
        }

        if (!keepRecovery) {
            const hasPhone = normLockPhone(phone).length >= 6;
            const hasEmail = Boolean(email && email.includes('@') && email.includes('.'));
            if (!hasEmail) return res.status(400).json({ success: false, error: 'Please enter a valid email address (used for Forgot Password OTP).' });
            if (phone && !hasPhone) return res.status(400).json({ success: false, error: 'Please enter a valid mobile number.' });
            acc.phone = phone;
            acc.email = email;
        }

        const salt = crypto.randomBytes(16).toString('hex');
        acc.salt = salt;
        acc.passwordHash = hashPassword(newPassword, salt);
        acc.pwVersion = (Number(acc.pwVersion) || 1) + 1;
        if (!isMem) await acc.save();

        res.json({
            success: true,
            token: generateToken(acc.username),
            hasPassword: true,
            pwVersion: acc.pwVersion,
            phoneMask: maskLockPhone(acc.phone),
            emailMask: maskLockEmail(acc.email)
        });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

router.post('/auth/lock/update-recovery', ensureDbAttempt, async (req, res) => {
    try {
        const u = (req.body.username || 'valam').trim().toLowerCase() || 'valam';
        const currentPassword = String(req.body.currentPassword || '');
        const phone = String(req.body.phone || '').trim();
        const email = normLockEmail(req.body.email);

        if (!phone && !email) {
            return res.status(400).json({ success: false, error: 'Please enter a new mobile number or email address.' });
        }
        if (phone && normLockPhone(phone).length < 6) {
            return res.status(400).json({ success: false, error: 'Please enter a valid mobile number.' });
        }
        if (email && (!email.includes('@') || !email.includes('.'))) {
            return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
        }

        const { acc, isMem } = await getOrCreateLockAccountVercel(u);
        if (!acc.passwordHash) return res.status(400).json({ success: false, error: 'No password is set for this account.' });
        const curOk = currentPassword && hashPassword(currentPassword, acc.salt) === acc.passwordHash;
        if (!curOk) return res.status(401).json({ success: false, error: 'Current password is incorrect.' });
        const saveAcc = () => isMem ? Promise.resolve() : acc.save();
        const otpCheck = await verifyAndConsumeLockOtp(acc, req.body.otp, saveAcc);
        if (!otpCheck.ok) return res.status(otpCheck.status).json({ success: false, error: otpCheck.error });

        if (phone) acc.phone = phone;
        if (email) acc.email = email;
        if (!acc.email) {
            return res.status(400).json({ success: false, error: 'Please enter a valid email address (used for Forgot Password OTP).' });
        }

        if (!isMem) await acc.save();

        res.json({
            success: true,
            hasPassword: true,
            pwVersion: Number(acc.pwVersion) || 1,
            phoneMask: maskLockPhone(acc.phone),
            emailMask: maskLockEmail(acc.email)
        });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

router.post('/auth/lock/unlock', ensureDbAttempt, async (req, res) => {
    try {
        const u = (req.body.username || 'valam').trim().toLowerCase() || 'valam';
        const password = String(req.body.password || '').trim();
        const { acc } = await getOrCreateLockAccountVercel(u);
        if (!acc.passwordHash) {
            return res.json({ success: true, token: generateToken(acc.username), hasPassword: false, pwVersion: Number(acc.pwVersion) || 1 });
        }
        if (!password || hashPassword(password, acc.salt) !== acc.passwordHash) {
            return res.status(401).json({ success: false, error: 'Incorrect password.' });
        }
        res.json({
            success: true,
            token: generateToken(acc.username),
            hasPassword: true,
            pwVersion: Number(acc.pwVersion) || 1,
            phoneMask: maskLockPhone(acc.phone),
            emailMask: maskLockEmail(acc.email)
        });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

router.post('/auth/lock/send-otp', ensureDbAttempt, async (req, res) => {
    try {
        const u = (req.body.username || 'valam').trim().toLowerCase() || 'valam';
        const identifier = String(req.body.identifier || req.body.phone || req.body.email || '').trim();
        const { acc, isMem } = await getOrCreateLockAccountVercel(u);
        if (!acc.passwordHash) return res.status(400).json({ success: false, error: 'No password is set for this account.' });

        const phoneOk = Boolean(acc.phone && phoneMatchesLock(identifier, acc.phone));
        const emailOk = Boolean(acc.email && normLockEmail(identifier) === normLockEmail(acc.email));
        if (!phoneOk && !emailOk) {
            return res.status(401).json({ success: false, error: 'Mobile number or email does not match.' });
        }

        const otp = String(crypto.randomInt(100000, 1000000));
        let channel = 'email';
        let smsFallback = false;
        let destinationMask = '';

        if (phoneOk && !emailOk && isOtpSmsConfigured()) {
            await sendLockOtpSms(acc.phone, otp, acc.displayName || 'Valam');
            channel = 'sms';
            destinationMask = maskLockPhone(acc.phone);
        } else {
            const targetEmail = normLockEmail(acc.email);
            if (!targetEmail || !targetEmail.includes('@') || !targetEmail.includes('.')) {
                return res.status(400).json({ success: false, error: 'No email address is saved on this account for Email OTP.' });
            }
            if (!isOtpEmailConfigured()) {
                return res.status(503).json({
                    success: false,
                    emailNotConfigured: true,
                    error: 'Email OTP is not configured on the server yet. Add GMAIL_USER + GMAIL_APP_PASSWORD (or RESEND_API_KEY) in Vercel Environment Variables.'
                });
            }
            await sendLockOtpEmail(targetEmail, otp, acc.displayName || 'Valam');
            channel = 'email';
            smsFallback = Boolean(phoneOk && !emailOk);
            destinationMask = maskLockEmail(targetEmail);
        }

        acc.otpHash = hashLockOtp(acc.username, otp);
        acc.otpExpiresAt = Date.now() + 10 * 60 * 1000;
        acc.otpAttempts = 0;
        if (!isMem) await acc.save();

        res.json({ success: true, channel, smsFallback, destinationMask, emailMask: channel === 'email' ? destinationMask : '', expiresInMinutes: 10 });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message || 'Failed to send OTP email.' });
    }
});

router.post('/auth/lock/send-change-otp', ensureDbAttempt, async (req, res) => {
    try {
        const u = (req.body.username || 'valam').trim().toLowerCase() || 'valam';
        const currentPassword = String(req.body.currentPassword || '');
        const channel = String(req.body.channel || 'email').toLowerCase() === 'sms' ? 'sms' : 'email';
        const { acc, isMem } = await getOrCreateLockAccountVercel(u);
        if (!acc.passwordHash) return res.status(400).json({ success: false, error: 'No password is set for this account.' });
        const curOk = currentPassword && hashPassword(currentPassword, acc.salt) === acc.passwordHash;
        if (!curOk) return res.status(401).json({ success: false, error: 'Current password is incorrect.' });

        const otp = String(crypto.randomInt(100000, 1000000));
        let destinationMask = '';
        if (channel === 'sms') {
            const targetPhone = String(acc.phone || req.body.newPhone || '').trim();
            if (normLockPhone(targetPhone).length < 6) {
                return res.status(400).json({ success: false, error: 'No mobile number is saved on this account for SMS OTP.' });
            }
            if (!isOtpSmsConfigured()) {
                return res.status(503).json({
                    success: false,
                    smsNotConfigured: true,
                    error: 'SMS OTP is not configured on the server yet (needs FAST2SMS_API_KEY or Twilio keys in Vercel). Choose Email OTP instead.'
                });
            }
            await sendLockOtpSms(targetPhone, otp, acc.displayName || 'Valam');
            destinationMask = maskLockPhone(targetPhone);
        } else {
            const targetEmail = normLockEmail(acc.email || req.body.newEmail);
            if (!targetEmail || !targetEmail.includes('@') || !targetEmail.includes('.')) {
                return res.status(400).json({ success: false, error: 'No email address is saved on this account for Email OTP.' });
            }
            if (!isOtpEmailConfigured()) {
                return res.status(503).json({
                    success: false,
                    emailNotConfigured: true,
                    error: 'Email OTP is not configured on the server yet. Add GMAIL_USER + GMAIL_APP_PASSWORD (or RESEND_API_KEY) in Vercel Environment Variables.'
                });
            }
            await sendLockOtpEmail(targetEmail, otp, acc.displayName || 'Valam');
            destinationMask = maskLockEmail(targetEmail);
        }

        acc.otpHash = hashLockOtp(acc.username, otp);
        acc.otpExpiresAt = Date.now() + 10 * 60 * 1000;
        acc.otpAttempts = 0;
        if (!isMem) await acc.save();

        res.json({ success: true, channel, destinationMask, expiresInMinutes: 10 });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message || 'Failed to send OTP.' });
    }
});

router.post('/auth/lock/verify-otp', ensureDbAttempt, async (req, res) => {
    try {
        const u = (req.body.username || 'valam').trim().toLowerCase() || 'valam';
        const { acc, isMem } = await getOrCreateLockAccountVercel(u);
        if (!acc.passwordHash) return res.status(400).json({ success: false, error: 'No password is set for this account.' });
        const saveAcc = () => isMem ? Promise.resolve() : acc.save();
        const check = await verifyAndConsumeLockOtp(acc, req.body.otp, saveAcc);
        if (!check.ok) return res.status(check.status).json({ success: false, error: check.error });

        const resetToken = generateResetToken(acc.username, Number(acc.pwVersion) || 1);
        res.json({ success: true, resetToken });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

router.post('/auth/lock/reset', ensureDbAttempt, async (req, res) => {
    try {
        const u = (req.body.username || 'valam').trim().toLowerCase() || 'valam';
        const resetToken = String(req.body.resetToken || '');
        const newPassword = String(req.body.newPassword || '').trim();
        if (newPassword.length < 4) return res.status(400).json({ success: false, error: 'Password must be at least 4 characters.' });

        const { acc, isMem } = await getOrCreateLockAccountVercel(u);
        if (!verifyResetToken(resetToken, acc.username, Number(acc.pwVersion) || 1)) {
            return res.status(401).json({ success: false, error: 'Verification expired. Please verify number & email again.' });
        }
        const salt = crypto.randomBytes(16).toString('hex');
        acc.salt = salt;
        acc.passwordHash = hashPassword(newPassword, salt);
        acc.pwVersion = (Number(acc.pwVersion) || 1) + 1;
        if (!isMem) await acc.save();

        res.json({
            success: true,
            token: generateToken(acc.username),
            hasPassword: true,
            pwVersion: acc.pwVersion,
            phoneMask: maskLockPhone(acc.phone),
            emailMask: maskLockEmail(acc.email)
        });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

router.post('/auth/lock/disable', ensureDbAttempt, async (req, res) => {
    try {
        const u = (req.body.username || 'valam').trim().toLowerCase() || 'valam';
        const currentPassword = String(req.body.currentPassword || '').trim();
        const { acc, isMem } = await getOrCreateLockAccountVercel(u);
        if (acc.passwordHash) {
            if (!currentPassword || hashPassword(currentPassword, acc.salt) !== acc.passwordHash) {
                return res.status(401).json({ success: false, error: 'Current password is incorrect.' });
            }
        }
        acc.passwordHash = '';
        acc.salt = '';
        acc.pwVersion = (Number(acc.pwVersion) || 1) + 1;
        if (!isMem) await acc.save();
        res.json({ success: true, hasPassword: false, pwVersion: acc.pwVersion });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// ── User Data Endpoints (Cloud Sync) ──

function checkDbRequired(res) {
    if (getMongoUri() && !isDbOnline()) {
        res.status(503).json({ success: false, dbOffline: true, error: 'Database unavailable, please retry' });
        return false;
    }
    return true;
}

// Keys
router.get('/data/:username/keys', ensureDbAttempt, requireUserAccess, async (req, res) => {
    try {
        if (!checkDbRequired(res)) return;
        const u = (req.params.username || '').trim().toLowerCase();
        if (isDbOnline()) {
            const records = await UserData.find({ username: u }).select('key updatedAt').lean();
            return res.json({
                success: true,
                keys: records.map(r => r.key),
                items: records.map(r => ({ key: r.key, updatedAt: r.updatedAt }))
            });
        }

        const mem = getMemoryDataForUser(u);
        const keys = Object.keys(mem);
        res.json({
            success: true,
            keys: keys,
            items: keys.map(k => ({ key: k, updatedAt: new Date() }))
        });
    } catch (err) {
        res.status(503).json({ success: false, dbOffline: true, error: err.message });
    }
});

// Delta sync (includes active key list so remote deletions propagate immediately)
router.get('/data/:username/sync', ensureDbAttempt, requireUserAccess, async (req, res) => {
    try {
        if (!checkDbRequired(res)) return;
        const u = (req.params.username || '').trim().toLowerCase();
        if (isDbOnline()) {
            const filter = { username: u };
            if (req.query.since) {
                const sinceDate = new Date(req.query.since);
                if (!isNaN(sinceDate.getTime())) {
                    // 5-second safety overlap prevents missing concurrent/in-flight writes
                    const safeTime = new Date(Math.max(0, sinceDate.getTime() - 5000));
                    filter.updatedAt = { $gte: safeTime };
                }
            }
            const [records, keyDocs] = await Promise.all([
                UserData.find(filter).lean(),
                UserData.find({ username: u }).select('key').lean()
            ]);
            const dataMap = {};
            records.forEach(r => { dataMap[r.key] = r.value; });
            return res.json({
                success: true,
                data: dataMap,
                allKeys: keyDocs.map(r => r.key),
                count: records.length,
                serverTime: new Date().toISOString()
            });
        }

        const mem = getMemoryDataForUser(u);
        res.json({
            success: true,
            data: mem,
            allKeys: Object.keys(mem),
            count: Object.keys(mem).length,
            serverTime: new Date().toISOString()
        });
    } catch (err) {
        res.status(503).json({ success: false, dbOffline: true, error: err.message });
    }
});

// Full user data
router.get('/data/:username', ensureDbAttempt, requireUserAccess, async (req, res) => {
    try {
        if (!checkDbRequired(res)) return;
        const u = (req.params.username || '').trim().toLowerCase();
        if (isDbOnline()) {
            const records = await UserData.find({ username: u }).lean();
            const dataMap = {};
            records.forEach(r => { dataMap[r.key] = r.value; });
            return res.json({ success: true, data: dataMap, serverTime: new Date().toISOString() });
        }

        const mem = getMemoryDataForUser(u);
        res.json({ success: true, data: mem, serverTime: new Date().toISOString() });
    } catch (err) {
        res.status(503).json({ success: false, dbOffline: true, error: err.message });
    }
});

// Get specific key
router.get('/data/:username/:key', ensureDbAttempt, requireUserAccess, async (req, res) => {
    try {
        if (!checkDbRequired(res)) return;
        const u = (req.params.username || '').trim().toLowerCase();
        const k = req.params.key;

        if (isDbOnline()) {
            const record = await UserData.findOne({ username: u, key: k }).lean();
            return res.json({ success: true, value: record ? record.value : null });
        }

        const mem = getMemoryDataForUser(u);
        res.json({ success: true, value: mem[k] !== undefined ? mem[k] : null });
    } catch (err) {
        res.status(503).json({ success: false, dbOffline: true, error: err.message });
    }
});

// Batch save multiple keys (and optional deletedKeys array)
router.post('/data/:username/batch', ensureDbAttempt, requireUserAccess, async (req, res) => {
    try {
        if (!checkDbRequired(res)) return;
        const u = (req.params.username || '').trim().toLowerCase();
        const items = req.body.items || {};
        const deletedKeys = Array.isArray(req.body.deletedKeys) ? req.body.deletedKeys : [];
        const now = new Date();

        if (isDbOnline()) {
            const ops = Object.keys(items).map(k => ({
                updateOne: {
                    filter: { username: u, key: k },
                    update: { $set: { username: u, key: k, value: items[k], updatedAt: now } },
                    upsert: true
                }
            }));
            deletedKeys.forEach(dk => {
                if (dk) ops.push({ deleteOne: { filter: { username: u, key: dk } } });
            });
            if (ops.length > 0) {
                await UserData.bulkWrite(ops);
            }
            return res.json({ success: true, count: ops.length, serverTime: now.toISOString() });
        }

        const mem = getMemoryDataForUser(u);
        Object.keys(items).forEach(k => { mem[k] = items[k]; });
        deletedKeys.forEach(dk => { if (dk) delete mem[dk]; });

        res.json({ success: true, count: Object.keys(items).length + deletedKeys.length, serverTime: now.toISOString() });
    } catch (err) {
        res.status(503).json({ success: false, dbOffline: true, error: err.message });
    }
});

// Save specific key
router.post('/data/:username/:key', ensureDbAttempt, requireUserAccess, async (req, res) => {
    try {
        if (!checkDbRequired(res)) return;
        const u = (req.params.username || '').trim().toLowerCase();
        const k = req.params.key;
        const val = req.body.value !== undefined ? req.body.value : null;
        const now = new Date();

        if (isDbOnline()) {
            await UserData.findOneAndUpdate(
                { username: u, key: k },
                { $set: { username: u, key: k, value: val, updatedAt: now } },
                { upsert: true, new: true }
            );
            return res.json({ success: true, serverTime: now.toISOString() });
        }

        const mem = getMemoryDataForUser(u);
        mem[k] = val;
        res.json({ success: true, serverTime: now.toISOString() });
    } catch (err) {
        res.status(503).json({ success: false, dbOffline: true, error: err.message });
    }
});

// Delete specific key
router.delete('/data/:username/:key', ensureDbAttempt, requireUserAccess, async (req, res) => {
    try {
        if (!checkDbRequired(res)) return;
        const u = (req.params.username || '').trim().toLowerCase();
        const k = req.params.key;

        if (isDbOnline()) {
            await UserData.deleteOne({ username: u, key: k });
            return res.json({ success: true, serverTime: new Date().toISOString() });
        }

        const mem = getMemoryDataForUser(u);
        delete mem[k];
        res.json({ success: true, serverTime: new Date().toISOString() });
    } catch (err) {
        res.status(503).json({ success: false, dbOffline: true, error: err.message });
    }
});

// ── EXCEL MANAGEMENT & CLOUD DOWNLOAD APIS ──

// Handler to generate and stream Excel spreadsheet (.xlsx) directly to browser
async function handleExcelDownload(req, res) {
    try {
        let u = (req.query.username || (req.body && req.body.username) || '').trim().toLowerCase();
        if (!u) {
            const authH = req.headers.authorization || '';
            const token = authH.replace('Bearer ', '') || req.query.token;
            if (token) {
                const verified = verifyToken(token);
                if (verified) u = verified;
            }
        }
        if (!u) u = 'valam';

        let dataMap = {};
        if (isDbOnline()) {
            try {
                const records = await UserData.find({ username: u }).lean();
                if (records && records.length) {
                    records.forEach(r => { dataMap[r.key] = r.value; });
                }
            } catch (e) {
                console.warn('[Excel Download DB read error]', e.message);
            }
        }

        // Fallback to memory store if DB empty/offline
        if (Object.keys(dataMap).length === 0) {
            dataMap = getMemoryDataForUser(u) || {};
        }

        const fromDate = (req.query.from || (req.body && req.body.from) || '').trim();
        const toDate = (req.query.to || (req.body && req.body.to) || '').trim();
        const dateFilter = (fromDate || toDate) ? { from: fromDate, to: toDate } : null;

        const wb = excelSync.buildWorkbookFromDataMap(dataMap, dateFilter);
        const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

        const suffix = dateFilter ? `_${fromDate || 'all'}_to_${toDate || 'all'}` : '';
        const filename = `Expense_Management_${u}${suffix}.xlsx`;
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.send(buffer);
    } catch (err) {
        console.error('[Excel Download Error]', err);
        res.status(500).json({ success: false, error: err.message });
    }
}

router.get('/excel/download', handleExcelDownload);
router.post('/excel/download', handleExcelDownload);

router.get('/excel/status', (req, res) => {
    res.json({
        success: true,
        isVercel: true,
        isLocal: false,
        folder: null,
        file: null,
        message: 'Running on Vercel Cloud Server. Use /api/excel/download to download Excel file.'
    });
});

router.post('/excel/sync-now', async (req, res) => {
    try {
        const u = (req.body && req.body.username) ? req.body.username : 'valam';
        let dataMap = {};
        if (isDbOnline()) {
            try {
                const records = await UserData.find({ username: u }).lean();
                if (records && records.length) {
                    records.forEach(r => { dataMap[r.key] = r.value; });
                }
            } catch (e) { }
        }
        if (Object.keys(dataMap).length === 0) {
            dataMap = getMemoryDataForUser(u) || {};
        }

        const result = await excelSync.generateExcel(dataMap, u);
        res.json({ success: true, isVercel: true, ...result });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/excel/open-folder', (req, res) => {
    res.json({
        success: false,
        isVercel: true,
        message: 'Direct folder opening is not available on Cloud (Vercel). Please click Download Excel.'
    });
});

router.post('/excel/open-file', (req, res) => {
    res.json({
        success: false,
        isVercel: true,
        message: 'Direct file opening is not available on Cloud (Vercel). Please click Download Excel.'
    });
});

// Mount router on both '/api' and '/' for bulletproof Vercel routing
app.use('/api', router);
app.use('/', router);

// Catch-all 404 for unknown API endpoints
app.use((req, res) => {
    res.status(404).json({ success: false, error: `Endpoint not found: ${req.method} ${req.url}` });
});

// Global Express Error Handler
app.use((err, req, res, next) => {
    console.error('[API Unhandled Error]', err);
    res.status(500).json({ success: false, error: err.message || 'Internal server error' });
});

module.exports = app;
