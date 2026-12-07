'use strict';
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const AdmZip = require('adm-zip');

const GITHUB_TOKEN    = process.env.GITHUB_TOKEN || '';
const GITHUB_OWNER    = process.env.GITHUB_OWNER || '';
const GITHUB_REPO     = process.env.GITHUB_REPO || '';
const GITHUB_WORKFLOW = process.env.GITHUB_WORKFLOW || 'build.yml';
const GITHUB_BRANCH   = process.env.GITHUB_BRANCH || 'main';
const API = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}`;

const HEADERS = {
    'Authorization': `Bearer ${GITHUB_TOKEN}`,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'NOXVA-Builder'
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function triggerWorkflow(inputs, correlationId) {
    const body = {
        ref: GITHUB_BRANCH,
        inputs: {
            apkName: inputs.apkName,
            apkUrl: inputs.apkUrl,
            apkVersion: inputs.apkVersion || '1.0.0',
            iconBase64: inputs.iconBase64 || '',
            correlationId: correlationId
        }
    };
    const res = await fetch(`${API}/actions/workflows/${GITHUB_WORKFLOW}/dispatches`, {
        method: 'POST',
        headers: { ...HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    if (!res.ok) {
        const txt = await res.text();
        throw new Error(`Trigger workflow gagal: ${res.status} ${txt}`);
    }
}

async function waitForRun(correlationId, maxWaitMs = 15 * 60 * 1000) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
        await sleep(5000);
        const res = await fetch(`${API}/actions/runs?event=workflow_dispatch&branch=${GITHUB_BRANCH}&per_page=20`, { headers: HEADERS });
        const data = await res.json();
        const runs = data.workflow_runs || [];
        const target = runs.find(r => (r.display_title || '').includes(correlationId) || (r.name || '').includes(correlationId));
        if (!target) continue;
        if (target.status === 'completed') {
            if (target.conclusion === 'success') return target.id;
            throw new Error(`Workflow selesai dengan status: ${target.conclusion}`);
        }
    }
    throw new Error('Timeout menunggu workflow (15 menit)');
}

async function downloadArtifact(runId, correlationId) {
    const res = await fetch(`${API}/actions/runs/${runId}/artifacts`, { headers: HEADERS });
    const data = await res.json();
    const wanted = `noxva-apk-${correlationId}`;
    const artifact = (data.artifacts || []).find(a => a.name === wanted) || (data.artifacts || [])[0];
    if (!artifact) throw new Error('Artifact APK tidak ditemukan di run ini');

    const dl = await fetch(`${API}/actions/artifacts/${artifact.id}/zip`, {
        headers: { 'Authorization': `Bearer ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json' }
    });
    if (!dl.ok) throw new Error(`Download artifact gagal: ${dl.status}`);
    const buffer = Buffer.from(await dl.arrayBuffer());

    const tmpDir = path.join(__dirname, '..', 'tmp', correlationId);
    fs.mkdirSync(tmpDir, { recursive: true });
    new AdmZip(buffer).extractAllTo(tmpDir, true);

    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) { const r = walk(full); if (r) return r; }
            else if (e.name.endsWith('.apk')) return full;
        }
        return null;
    };
    const found = walk(tmpDir);
    if (!found) throw new Error('File .apk tidak ada di dalam artifact');
    const out = { buffer: fs.readFileSync(found), filename: path.basename(found) };

    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch(e) {}
    return out;
}

module.exports = async function buildApk({ apkName, apkUrl, apkVersion, iconBase64 }) {
    if (!GITHUB_TOKEN || !GITHUB_OWNER || !GITHUB_REPO) {
        throw new Error('GITHUB_TOKEN / GITHUB_OWNER / GITHUB_REPO belum diset di .env');
    }
    if (!apkName || !apkUrl) throw new Error('apkName dan apkUrl wajib');
    const correlationId = crypto.randomUUID();
    await triggerWorkflow({ apkName, apkUrl, apkVersion, iconBase64 }, correlationId);
    const runId = await waitForRun(correlationId);
    const result = await downloadArtifact(runId, correlationId);
    return { ...result, correlationId, runId };
};
