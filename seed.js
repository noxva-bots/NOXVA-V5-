'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR || __dirname;
const USERS_FILE = path.join(DATA_DIR, 'users.json');

function hashPass(pass, salt) { return crypto.scryptSync(pass, salt, 64).toString('hex'); }

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

let users = {};
if (fs.existsSync(USERS_FILE)) {
  try { users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch {}
}

const adminUser = process.env.SEED_USER || 'admin';
const adminPass = process.env.SEED_PASS || 'noxva123';

if (!users[adminUser]) {
  const salt = crypto.randomBytes(16).toString('hex');
  const exp = new Date(); exp.setFullYear(exp.getFullYear() + 3);
  users[adminUser] = {
    hash: hashPass(adminPass, salt),
    salt,
    role: 'admin',
    limit: 100,
    used: 0,
    expiry: exp.toISOString().split('T')[0]
  };
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
  console.log(`[SEED] Admin created: ${adminUser} / ${adminPass}`);
} else {
  console.log(`[SEED] User ${adminUser} already exists, skipped.`);
}
