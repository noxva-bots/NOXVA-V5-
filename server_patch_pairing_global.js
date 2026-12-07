/*
=====================================================================
NOXVA v4 — PAIRING CODE/QR + GLOBAL WHITELIST PATCH
=====================================================================
A. TAMBAH 1 baris ini di dekat deklarasi Map (biasanya setelah
   `const qrCodes = new Map();`):

     const pairingState = new Map();

B. GANTI handler POST /api/pair (yang ada di server_patch_sender.js
   atau server.js) dengan SECTION E di bawah.

C. TAMBAH SECTION F (GET /api/pair/status) sebelum fallback
   `serveStatic(res, pathname);`.

D. Di dalam handler /api/bug (SECTION C server_patch_sender.js),
   TAMBAH 2 baris deklarasi ini di bagian atas file (sekali saja):

     const GLOBAL_PRIVATE_WHITELIST = ['blank.js', 'delay.js', 'crash.js'];
     function isGroupBugFile(n) { const s = String(n).toLowerCase(); return s.includes('grup') || s.includes('gb'); }

   Lalu TAMBAH blok "WHITELIST" di bawah TEPAT SETELAH baris
   `if (u.globalUsedToday >= limit) return ...` dan SEBELUM
   `const onlineSenders = ...`.
=====================================================================
*/

/* ==================== SECTION E — Pairing ==================== */
if (method === 'POST' && pathname === '/api/pair') {
    return readBody(req, async (err, data) => {
        if (err) return json(res, 400, { error: 'Bad JSON' });
        const number = String(data.number || '').replace(/\D/g, '');
        const pairMethod = data.method === 'qr' ? 'qr' : 'code';
        if (!number || number.length < 10) return json(res, 400, { error: 'Nomor tidak valid' });

        // Cek kalau sudah online
        const existing = activeSenders.get(number);
        if (existing && existing.status === 'online') {
            return json(res, 200, { ok: true, method: pairMethod, already: true });
        }

        // Daftarkan ke user
        const users = getUsers();
        const u = ensureUserSenderFields(users[authUser.username]);
        if (!u.senders.includes(number)) {
            u.senders.push(number);
            saveUsers(users);
        }

        // Bersihkan QR lama
        qrCodes.delete(number);

        // Start bot
        const sock = await startBot(number);
        if (!sock) return json(res, 500, { error: 'Gagal start bot' });

        // Set pairing state
        pairingState.set(number, {
            method: pairMethod,
            code: null,
            status: pairMethod === 'qr' ? 'waiting_qr' : 'connecting',
            owner: authUser.username,
            startedAt: Date.now()
        });

        if (pairMethod === 'code') {
            try {
                // Tunggu socket ready
                await new Promise(r => setTimeout(r, 2500));
                const st = activeSenders.get(number);
                if (st && st.sock) {
                    const code = await st.sock.requestPairingCode(number);
                    const ps = pairingState.get(number);
                    if (ps) { ps.code = code; ps.status = 'waiting_code'; }
                    return json(res, 200, { ok: true, method: 'code', code });
                }
            } catch (e) {
                // Lanjut polling
            }
        }

        return json(res, 200, { ok: true, method: pairMethod });
    });
}

/* ==================== SECTION F — Status polling ==================== */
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

    // Kalau sudah connected, update pairing state
    if (isConnected && ps) {
        ps.status = 'connected';
        setTimeout(() => { if (pairingState.get(number) && pairingState.get(number).status === 'connected') pairingState.delete(number); }, 60000);
    }

    return json(res, 200, {
        connected: !!isConnected,
        status,
        qr,
        code,
        botStatus: st ? st.status : 'offline'
    });
}

/* ==================== WHITELIST — tempel di dalam /api/bug ====================
   Setelah baris:
       if (u.globalUsedToday >= limit) return json(res, 403, {...});

   Tambahkan:
   ---------------------------------------------------------------------------
   const isGroupTarget = /chat\.whatsapp\.com/i.test(target);
   const lowerFeature = String(feature).toLowerCase();
   if (isGroupTarget) {
       if (!isGroupBugFile(lowerFeature)) return json(res, 403, { error: 'Target grup hanya bisa pakai bug grup (nama file harus mengandung "grup" atau "gb")' });
   } else {
       if (!GLOBAL_PRIVATE_WHITELIST.includes(lowerFeature)) return json(res, 403, { error: 'Global private hanya: blank.js, delay.js, crash.js' });
   }
   ---------------------------------------------------------------------------
   ======================================================================== */
