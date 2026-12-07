/*
============================================================
NOXVA v4 — SENDER & LIMIT PATCH
============================================================
Tempel SECTION A di atas, setelah fungsi getUsers/saveUsers.
Ganti isi handler /api/status dengan SECTION B.
Ganti isi handler /api/bug dengan SECTION C.
Tambahkan SECTION D (endpoint /api/senders, /api/pair) di bawahnya.
============================================================
*/

/* ==================== SECTION A ==================== */
const GLOBAL_LIMITS = { harian: 0, fullup: 2, seller: 4, admin: 8 };

function ensureUserSenderFields(user) {
    if (!user.senders) user.senders = [];
    if (user.globalUsedToday === undefined) user.globalUsedToday = 0;
    const today = new Date().toISOString().split('T')[0];
    if (!user.lastGlobalReset || user.lastGlobalReset !== today) {
        user.globalUsedToday = 0;
        user.lastGlobalReset = today;
    }
    return user;
}

/* ==================== SECTION B ==================== */
// GANTI handler /api/status dengan ini:
if (method === 'GET' && pathname === '/api/status') {
    const users = getUsers();
    const u = ensureUserSenderFields(users[authUser.username] || {});
    if (users[authUser.username]) saveUsers(users);

    const myPrivateSenders = Array.from(activeSenders.entries())
        .filter(([num, data]) => u.senders.includes(num))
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
// GANTI handler /api/bug dengan ini:
if (method === 'POST' && pathname === '/api/bug') {
    return readBody(req, async (err, data) => {
        if (err) return json(res, 400, { error: 'Bad JSON' });
        const { target, feature, senderType, privateSender, customText } = data;
        
        const users = getUsers();
        const u = ensureUserSenderFields(users[authUser.username]);
        if (!u) return json(res, 401, { error: 'User tidak ditemukan' });
        
        let sock = null;

        if (senderType === 'private') {
            if (!privateSender) return json(res, 400, { error: 'Pilih sender privat' });
            if (!u.senders.includes(privateSender)) return json(res, 403, { error: 'Sender ini bukan milik Anda' });
            if (!activeSenders.has(privateSender)) return json(res, 404, { error: 'Sender tidak aktif' });
            sock = activeSenders.get(privateSender).sock;
        } 
        else if (senderType === 'global') {
            const limit = GLOBAL_LIMITS[authUser.role] || 0;
            if (limit === 0) return json(res, 403, { error: 'Role Anda tidak dapat menggunakan sender global' });
            if (u.globalUsedToday >= limit) return json(res, 403, { error: 'Limit harian global Anda habis (' + limit + ')' });
            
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
            // Validasi path traversal
            const safeFeature = path.basename(feature);
            const bugPath = path.join(BUGS_DIR, safeFeature);
            if (!fs.existsSync(bugPath)) return json(res, 404, { error: 'Payload tidak ditemukan' });
            
            // Sandbox Execution
            const code = fs.readFileSync(bugPath, 'utf8');
            const func = new Function('sock', 'target', 'customText', 'require', 'sleep', 'proto', 'generateWAMessageFromContent', code);
            await func(sock, target, customText, require, global.sleep, global.proto, global.generateWAMessageFromContent);
            
            json(res, 200, { ok: true, message: 'Payload dieksekusi' });
        } catch (e) {
            json(res, 500, { error: 'Gagal eksekusi: ' + e.message });
        }
    });
}

/* ==================== SECTION D ==================== */
// TAMBAH endpoint ini sebelum serveStatic fallback:
if (method === 'GET' && pathname === '/api/senders') {
    const users = getUsers();
    const u = ensureUserSenderFields(users[authUser.username] || {});
    const list = u.senders.map(num => {
        const s = activeSenders.get(num);
        return { number: num, status: s ? s.status : 'offline' };
    });
    return json(res, 200, list);
}

if (method === 'POST' && pathname === '/api/pair') {
    return readBody(req, async (err, data) => {
        if (err) return json(res, 400, { error: 'Bad JSON' });
        const number = String(data.number || '').replace(/\D/g, '');
        if (!number || number.length < 10) return json(res, 400, { error: 'Nomor tidak valid' });
        
        const users = getUsers();
        const u = ensureUserSenderFields(users[authUser.username]);
        if (!u.senders.includes(number)) {
            u.senders.push(number);
            saveUsers(users);
        }
        
        await startBot(number);
        json(res, 200, { ok: true, message: 'Pairing dimulai' });
    });
}

if (method === 'DELETE' && pathname.startsWith('/api/senders/')) {
    const number = decodeURIComponent(pathname.split('/').pop());
    const users = getUsers();
    const u = ensureUserSenderFields(users[authUser.username]);
    if (u.senders) {
        u.senders = u.senders.filter(n => n !== number);
        saveUsers(users);
    }
    return json(res, 200, { ok: true });
}
