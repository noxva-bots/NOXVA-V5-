/*
============================================================
NOXVA v4 — CORE PATCH (Sender, Pairing, Global Whitelist)
============================================================
1. HAPUS patch lama yang berkaitan dengan sender/pairing.
2. TAMBAH blok SECTION A di atas (setelah getUsers/saveUsers).
3. GANTI handler /api/status dengan SECTION B.
4. GANTI handler /api/pair dengan SECTION C.
5. GANTI handler /api/senders dengan SECTION D.
6. GANTI handler /api/bug dengan SECTION E.
7. TAMBAH SECTION F (pair status) sebelum fallback serveStatic.
============================================================
*/

/* ==================== SECTION A ==================== */
const GLOBAL_LIMITS = { harian: 0, fullup: 2, seller: 4, admin: 8 };
const GLOBAL_PRIVATE_WHITELIST = ['blank.js', 'delay.js', 'crash.js'];
const pairingState = new Map();

function ensureUserSenderFields(user) {
    let changed = false;
    if (!user.senders) { user.senders = []; changed = true; }
    if (user.globalUsedToday === undefined) { user.globalUsedToday = 0; changed = true; }
    
    const today = new Date().toISOString().split('T')[0];
    if (!user.lastGlobalReset || user.lastGlobalReset !== today) {
        user.globalUsedToday = 0;
        user.lastGlobalReset = today;
        changed = true;
    }
    return { user, changed };
}

function isGroupBugFile(n) { const s = String(n).toLowerCase(); return s.includes('grup') || s.includes('gb'); }
function isGlobalEligible(n) { return GLOBAL_PRIVATE_WHITELIST.includes(String(n).toLowerCase()); }

/* ==================== SECTION B ==================== */
if (method === 'GET' && pathname === '/api/status') {
    const users = getUsers();
    const uObj = users[authUser.username] || {};
    const { user: u, changed } = ensureUserSenderFields(uObj);
    if (changed && users[authUser.username]) saveUsers(users);

    const myPrivateSenders = Array.from(activeSenders.entries())
        .filter(([num, data]) => (u.senders || []).includes(num))
        .map(([num, data]) => ({ number: num, status: data.status }));

    const globalOnline = Array.from(activeSenders.values()).filter(s => s.status === 'online');
    
    return json(res, 200, {
        role: authUser.role,
        limit: GLOBAL_LIMITS[authUser.role] || 0,
        used: u.globalUsedToday || 0,
        expiry: authUser.expiry,
        online: countOnlineUsers(),
        privateSenders: myPrivateSenders,
        globalCount: globalOnline.length
    });
}

/* ==================== SECTION C ==================== */
if (method === 'POST' && pathname === '/api/pair') {
    return readBody(req, async (err, data) => {
        if (err) return json(res, 400, { error: 'Bad JSON' });
        const number = String(data.number || '').replace(/\D/g, '');
        const pairMethod = data.method === 'qr' ? 'qr' : 'code';
        if (!number || number.length < 10) return json(res, 400, { error: 'Nomor tidak valid' });

        const users = getUsers();
        const uObj = users[authUser.username];
        if (!uObj) return json(res, 404, { error: 'User tidak ditemukan' });
        
        const { user: u } = ensureUserSenderFields(uObj);
        if (!u.senders.includes(number)) {
            u.senders.push(number);
            saveUsers(users); // PAKSA SIMPAN
        }

        const existing = activeSenders.get(number);
        if (existing && existing.status === 'online') {
            return json(res, 200, { ok: true, method: pairMethod, already: true });
        }

        qrCodes.delete(number);
        pairingState.set(number, {
            method: pairMethod, code: null, 
            status: pairMethod === 'qr' ? 'waiting_qr' : 'connecting',
            owner: authUser.username, startedAt: Date.now()
        });

        const sock = await startBot(number);
        if (!sock) return json(res, 500, { error: 'Gagal start bot' });

        if (pairMethod === 'code') {
            try {
                await new Promise(r => setTimeout(r, 2500));
                const st = activeSenders.get(number);
                if (st && st.sock) {
                    const code = await st.sock.requestPairingCode(number);
                    const ps = pairingState.get(number);
                    if (ps) { ps.code = code; ps.status = 'waiting_code'; }
                    return json(res, 200, { ok: true, method: 'code', code });
                }
            } catch (e) {}
        }
        return json(res, 200, { ok: true, method: pairMethod });
    });
}

/* ==================== SECTION D ==================== */
if (method === 'GET' && pathname === '/api/senders') {
    const users = getUsers();
    const uObj = users[authUser.username] || {};
    const { user: u } = ensureUserSenderFields(uObj);
    const list = (u.senders || []).map(num => {
        const s = activeSenders.get(num);
        return { number: num, status: s ? s.status : 'offline' };
    });
    return json(res, 200, list);
}

if (method === 'DELETE' && pathname.startsWith('/api/senders/')) {
    const number = decodeURIComponent(pathname.split('/').pop());
    const users = getUsers();
    const uObj = users[authUser.username];
    if (uObj) {
        const { user: u } = ensureUserSenderFields(uObj);
        u.senders = u.senders.filter(n => n !== number);
        saveUsers(users);
    }
    return json(res, 200, { ok: true });
}

/* ==================== SECTION E ==================== */
if (method === 'POST' && pathname === '/api/bug') {
    return readBody(req, async (err, data) => {
        if (err) return json(res, 400, { error: 'Bad JSON' });
        const { target, feature, senderType, privateSender, customText } = data;
        
        const users = getUsers();
        const { user: u } = ensureUserSenderFields(users[authUser.username] || {});
        if (!u) return json(res, 401, { error: 'User tidak ditemukan' });
        
        let sock = null;

        if (senderType === 'private') {
            if (!privateSender) return json(res, 400, { error: 'Pilih sender privat' });
            if (!(u.senders || []).includes(privateSender)) return json(res, 403, { error: 'Sender ini bukan milik Anda' });
            if (!activeSenders.has(privateSender)) return json(res, 404, { error: 'Sender tidak aktif' });
            sock = activeSenders.get(privateSender).sock;
        } 
        else if (senderType === 'global') {
            const limit = GLOBAL_LIMITS[authUser.role] || 0;
            if (limit === 0) return json(res, 403, { error: 'Role Anda tidak dapat menggunakan sender global' });
            if (u.globalUsedToday >= limit) return json(res, 403, { error: 'Limit harian global Anda habis (' + limit + ')' });
            
            // WHITELIST GLOBAL
            const isGroupTarget = /chat\.whatsapp\.com/i.test(target);
            const lowerFeature = String(feature).toLowerCase();
            if (isGroupTarget) {
                if (!isGroupBugFile(lowerFeature)) return json(res, 403, { error: 'Target grup hanya bisa pakai bug grup' });
            } else {
                if (!isGlobalEligible(lowerFeature)) return json(res, 403, { error: 'Global private hanya: blank.js, delay.js, crash.js' });
            }
            
            const onlineSenders = Array.from(activeSenders.entries()).filter(([n, s]) => s.status === 'online');
            if (onlineSenders.length === 0) return json(res, 500, { error: 'Tidak ada sender global yang online' });
            
            const picked = onlineSenders[Math.floor(Math.random() * onlineSenders.length)];
            sock = picked[1].sock;
            
            u.globalUsedToday += 1;
            saveUsers(users);
        } else {
            return json(res, 400, { error: 'Sender type tidak valid' });
        }

        try {
            const safeFeature = path.basename(feature);
            const bugPath = path.join(BUGS_DIR, safeFeature);
            if (!fs.existsSync(bugPath)) return json(res, 404, { error: 'Payload tidak ditemukan' });
            
            const code = fs.readFileSync(bugPath, 'utf8');
            const func = new Function('sock', 'target', 'customText', 'require', 'sleep', 'proto', 'generateWAMessageFromContent', code);
            await func(sock, target, customText, require, global.sleep, global.proto, global.generateWAMessageFromContent);
            
            json(res, 200, { ok: true, message: 'Payload dieksekusi' });
        } catch (e) {
            json(res, 500, { error: 'Gagal eksekusi: ' + e.message });
        }
    });
}

/* ==================== SECTION F ==================== */
if (method === 'GET' && pathname === '/api/pair/status') {
    const number = url.searchParams.get('number');
    if (!number) return json(res, 400, { error: 'number required' });

    const st = activeSenders.get(number);
    const ps = pairingState.get(number) || null;
    const isConnected = st && st.status === 'online';
    const qr = qrCodes.get(number) || null;
    const code = ps ? ps.code : null;

    let status = 'idle';
    if (isConnected) status = 'connected';
    else if (qr) status = 'waiting_qr';
    else if (code) status = 'waiting_code';
    else if (ps) status = ps.status;
    else if (st) status = st.status;

    if (isConnected && ps) ps.status = 'connected';

    return json(res, 200, {
        connected: !!isConnected, status, qr, code, botStatus: st ? st.status : 'offline'
    });
}
