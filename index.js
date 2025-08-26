import 'dotenv/config';
import expressLayouts from 'express-ejs-layouts';
import fetch from 'node-fetch';
import twilioPkg from 'twilio';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import express from 'express';
import http from 'http';
import { Server as SocketIO } from 'socket.io';
import bodyParser from 'body-parser';
import session from 'express-session';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const server = http.createServer(app);
const io = new SocketIO(server);

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(expressLayouts);
app.set('layout', 'layout');
app.use(express.static(path.join(__dirname, 'public')));
app.use(bodyParser.urlencoded({ extended: false }));

app.use(
    session({
        name: 'am.sid',
        secret: process.env.ADMIN_SESSION_SECRET || 'change-this-secret',
        resave: false,
        saveUninitialized: false,
        cookie: {
            httpOnly: true,
            sameSite: 'lax',
            secure: process.env.NODE_ENV === 'production',
            maxAge: 1000 * 60 * 60 * 8,
        },
    })
);

function isAuthed(req) {
    return !!(req.session && req.session.adminUser);
}
function requireAdmin(req, res, next) {
    if (isAuthed(req)) return next();
    const nextUrl = encodeURIComponent(req.originalUrl || '/accounts');
    return res.redirect(`/login?next=${nextUrl}`);
}

const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN  = process.env.TWILIO_AUTH_TOKEN;
const FROM_PHONE         = process.env.FROM_PHONE || '+10000000000';
const client = twilioPkg(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

const EVENT_DIR_URL = process.env.EVENT_DIR_URL || 'http://71.31.147.31/alarm-logs/';

const DATA_DIR           = path.join(__dirname, 'data');
const STATE_FILE         = path.join(DATA_DIR, 'alarm_state.json'); // { watermark:number, handledFiles:string[] }
const ACCOUNTS_FILE      = path.join(DATA_DIR, 'accounts.json');    // { accounts: [ {id,name,toPhones[],enabled,options} ] }

const RECENT_FILE = path.join(DATA_DIR, 'recent_events.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

let handledFiles = new Set();
let watermark = null;  // seconds.millis
let initialized = false;

let recentEvents = [];

function loadRecent() {
    if (!fs.existsSync(RECENT_FILE)) return;
    try {
        recentEvents = JSON.parse(fs.readFileSync(RECENT_FILE, 'utf8')) || [];
    } catch {
        recentEvents = [];
    }
}

function saveRecent() {
    fs.writeFileSync(RECENT_FILE, JSON.stringify(recentEvents, null, 2));
}

function pushRecent(ev) {
    recentEvents.push(ev);
    if (recentEvents.length > 500) {
        recentEvents.splice(0, recentEvents.length - 500);
    }
    saveRecent();
}

function loadState() {
    if (fs.existsSync(STATE_FILE)) {
        try {
            const obj = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
            handledFiles = new Set(obj.handledFiles || []);
            watermark = typeof obj.watermark === 'number' ? obj.watermark : null;
        } catch { console.warn('[state] failed to load, starting fresh'); }
    }
}
function saveState() {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ handledFiles: [...handledFiles], watermark }, null, 2));
}

function loadAccounts() {
    if (!fs.existsSync(ACCOUNTS_FILE)) {
        const seed = { accounts: [] };
        fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(seed, null, 2));
        return seed;
    }
    try {
        return JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
    } catch {
        const seed = { accounts: [] };
        fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(seed, null, 2));
        return seed;
    }
}
function saveAccounts(obj) {
    fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(obj, null, 2));
}

function getAccountById(id) {
    const db = loadAccounts();
    const acct = db.accounts.find(a => a.id === id);
    if (acct && !acct.zones) acct.zones = {};
    return acct;
}

function parseZoneAliases(text) {
    const zones = {};
    (text || '')
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(Boolean)
        .forEach(line => {
            // "160=Bedroom Pull Station" or "160: Bedroom Pull Station"
            const m = line.match(/^(\d+)\s*[:=]\s*(.+)$/);
            if (m) zones[String(parseInt(m[1], 10))] = m[2].trim();
        });
    return zones;
}

function zonesToTextarea(zones) {
    return Object.entries(zones || {})
        .sort((a,b) => Number(a[0]) - Number(b[0]))
        .map(([k,v]) => `${k}=${v}`)
        .join('\n');
}

const FILE_REGEX = /href="(event_(\d+\.\d+)-[a-z0-9]+\.json)"/gi;

function extractEventFiles(html) {
    const out = [];
    for (const m of html.matchAll(FILE_REGEX)) {
        const filename = m[1];
        const ts = Number(m[2]);
        if (!Number.isFinite(ts)) continue;
        out.push({ filename, ts });
    }
    return out;
}

const eventMap = {
    110: "Fire Alarm", 115: "Fire Alarm",
    300: "NAC Sync Fault", 301: "AC Fault", 302: "Low Battery",
    308: "System Off Normal", 310: "Ground Fault", 311: "No Battery",
    321: "NAC 1 Fault", 322: "NAC 2 Fault", 326: "NAC 3 Fault", 327: "NAC 4 Fault",
    330: "ANN BUS",
    380: "Zone Fault",
    570: "Zone Disable",
    600: "Drill", 604: "Drill",
    602: "24 Hour Test", 608: "24 Hour Test Abnormal",
};

function parseEvent(raw) {
    const id = raw.slice(0, 4);       // Ademco account number
    const q  = raw.slice(4, 7);       // qualifier
    const e  = raw.slice(7, 10);      // event code
    const zRaw = raw.slice(10, -1);   // zone, drop checksum char
    const z = String(parseInt(zRaw, 10));
    const description = eventMap[parseInt(e, 10)] || "Unknown Event";
    const status = q === '181' ? "TRIGGERED" : (q === '183' ? "RESTORED" : "UNKNOWN");
    return { id, q, e, z, description, status, raw };
}

async function makeCallsForAccount(account, message) {
    const list = Array.isArray(account.toPhones) && account.toPhones.length
        ? account.toPhones
        : [];
    for (const to of list) {
        try {
            const twiml = `<Response><Say voice="alice">${message}</Say><Pause length="1"/><Say voice="alice">${message}</Say></Response>`;
            await client.calls.create({ twiml, to, from: FROM_PHONE });
            console.log(`[call] ${account.id} -> ${to}: OK`);
        } catch (err) {
            console.error(`[call] ${account.id} -> ${to}: ${err.message}`);
        }
    }
}

async function sendTextsForAccount(account, message) {
    const list = Array.isArray(account.textNumbers) ? account.textNumbers : [];
    for (const to of list) {
        try {
            await client.messages.create({
                to,
                from: FROM_PHONE,
                body: message,
            });
            console.log(`[sms] ${account.id} -> ${to}: OK`);
        } catch (err) {
            console.error(`[sms] ${account.id} -> ${to}: ${err.message}`);
        }
    }
}

async function postDiscordWebhook(url, message) {
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ content: message }),
        });
        if (!res.ok) {
            const t = await res.text().catch(() => '');
            throw new Error(`HTTP ${res.status} ${t.slice(0,120)}`);
        }
        console.log(`[webhook] OK`);
    } catch (err) {
        console.error(`[webhook] ${err.message}`);
    }
}

async function checkForNewEvents() {
    try {
        const res = await fetch(EVENT_DIR_URL);
        const html = await res.text();

        const files = extractEventFiles(html);
        if (files.length === 0) return;

        if (!initialized) {
            if (watermark == null) {
                watermark = Math.max(...files.map(f => f.ts));
                saveState();
                console.log(`[init] watermark -> ${watermark} (skip old files)`);
            }
            initialized = true;
        }

        files.sort((a, b) => a.ts - b.ts);

        for (const { filename, ts } of files) {
            if (watermark != null && ts <= watermark) continue;
            if (handledFiles.has(filename)) continue;

            const url = EVENT_DIR_URL + filename;
            const payload = await fetch(url).then(r => r.json());

            for (const raw of payload.events || []) {
                const evt = parseEvent(raw);
                if (evt.description === 'Unknown Event') continue;

                const acct = getAccountById(evt.id);
                if (!acct || acct.enabled !== true) {
                    const evBlocked = { ...evt, allowed: false, zoneAlias: null, ts };
                    io.emit('event', evBlocked);
                    pushRecent(evBlocked);
                    continue;
                }

                const onlyTriggered = acct.options?.onlyTriggered === true;
                if (onlyTriggered && evt.status !== 'TRIGGERED') {
                    const evBlocked = { ...evt, allowed: false, zoneAlias: null, ts };
                    io.emit('event', evBlocked);
                    pushRecent(evBlocked);
                    continue;
                }

                const zoneAlias = acct?.zones?.[evt.z];
                const zoneLabel = zoneAlias ? `${zoneAlias} (Zone ${evt.z})` : `Zone ${evt.z}`;
                const message = `Account ${evt.id}: ${evt.description} ${evt.status}. ${zoneLabel}.`;

                const evAllowed = { ...evt, allowed: true, zoneAlias: zoneAlias || null, ts };
                io.emit('event', evAllowed);
                pushRecent(evAllowed);

                const notify = acct.notify || {};
                if (notify.callEnabled) {
                    await makeCallsForAccount(acct, message);
                }
                if (notify.smsEnabled) {
                    await sendTextsForAccount(acct, message);
                }
                if (notify.webhookEnabled && typeof notify.webhookUrl === 'string' && notify.webhookUrl.trim()) {
                    await postDiscordWebhook(notify.webhookUrl.trim(), message);
                }
            }

            handledFiles.add(filename);
            if (watermark == null || ts > watermark) watermark = ts;
            saveState();
        }
    } catch (err) {
        console.error('[poll] error:', err.message);
    }
}

app.get('/', (req, res) => {
    res.render('index', { title: 'Live Events', admin: isAuthed(req) });
});

app.get('/login', (req, res) => {
    if (isAuthed(req)) {
        const next = req.query.next ? String(req.query.next) : '/accounts';
        return res.redirect(next);
    }

    const data = {
        title: 'Admin Login',
        next: String(req.query.next || '/accounts'),
        error: String(req.query.error || ''),
    };
    try {
        return res.render('login', data);
    } catch {
        res.status(200).send(`
      <html><head><title>Admin Login</title></head><body>
        <h1>Admin Login</h1>
        ${data.error ? `<p style="color:red">${data.error}</p>` : ''}
        <form method="post" action="/login">
          <input type="hidden" name="next" value="${data.next}">
          <div><label>Username <input name="username" autocomplete="username"></label></div>
          <div><label>Password <input name="password" type="password" autocomplete="current-password"></label></div>
          <button type="submit">Sign in</button>
        </form>
      </body></html>
    `);
    }
});

app.post('/login', (req, res) => {
    const adminUser = process.env.ADMIN_USER || 'admin';
    const adminPass = process.env.ADMIN_PASS || 'change-me';
    const { username = '', password = '', next = '/accounts' } = req.body || {};

    if (String(username) === adminUser && String(password) === adminPass) {
        req.session.adminUser = adminUser;
        return res.redirect(next || '/accounts');
    }
    const err = encodeURIComponent('Invalid username or password');
    const nxt = encodeURIComponent(next || '/accounts');
    return res.redirect(`/login?error=${err}&next=${nxt}`);
});

app.post('/logout', (req, res) => {
    req.session.destroy(() => res.redirect('/'));
});

app.use('/accounts', requireAdmin);

app.get('/accounts', (req, res) => {
    const db = loadAccounts();
    res.render('accounts', { accounts: db.accounts, title: 'Accounts', admin: true });
});

app.get('/accounts/new', (req, res) => {
    res.render('account_edit', {
        account: {
            id: '',
            name: '',
            enabled: true,
            toPhones: [''],
            textNumbers: [''],
            options: { onlyTriggered: true },
            zones: {},
            notify: { callEnabled: true, smsEnabled: false, webhookEnabled: false, webhookUrl: '' }
        },
        isNew: true,
        title: 'New Account', admin: true
    });
});

app.get('/accounts/:id', (req, res) => {
    const acct = getAccountById(req.params.id);
    if (!acct) return res.status(404).send('Account not found');
    res.render('account_edit', {
        account: {
            ...acct,
            zones: acct.zones || {},
            textNumbers: Array.isArray(acct.textNumbers) ? acct.textNumbers : [],
            notify: {
                callEnabled: !!(acct.notify && acct.notify.callEnabled),
                smsEnabled: !!(acct.notify && acct.notify.smsEnabled),
                webhookEnabled: !!(acct.notify && acct.notify.webhookEnabled),
                webhookUrl: (acct.notify && acct.notify.webhookUrl) || ''
            }
        },
        isNew: false,
        title: `Edit ${acct.id}`, admin: true
    });
});

app.post('/accounts/save', (req, res) => {
    const db = loadAccounts();
    const id = String((req.body.id || '').trim());
    if (!id || id.length !== 4 || !/^\d{4}$/.test(id)) {
        return res.status(400).send('Account number must be exactly 4 digits.');
    }
    const name = String((req.body.name || '').trim());
    const enabled = req.body.enabled === 'on';
    const onlyTriggered = req.body.onlyTriggered === 'on';

    const textNumbers = (req.body.textNumbers || '')
        .split(/[\n,]+/)
        .map(s => s.trim())
        .filter(Boolean);

    const notify = {
        callEnabled: req.body.callEnabled === 'on',
        smsEnabled: req.body.smsEnabled === 'on',
        webhookEnabled: req.body.webhookEnabled === 'on',
        webhookUrl: (req.body.webhookUrl || '').trim(),
    };

    const toPhones = (req.body.toPhones || '')
        .split(/[\n,]+/)
        .map(s => s.trim())
        .filter(Boolean);

    const zoneAliasesText = String(req.body.zoneAliases || '');
    const zones = parseZoneAliases(zoneAliasesText);

    const existing = db.accounts.find(a => a.id === id);
    const record = {
        id, name, enabled,
        toPhones,
        textNumbers,
        options: { onlyTriggered },
        zones,
        notify
    };

    if (existing) {
        Object.assign(existing, record);
    } else {
        db.accounts.push(record);
    }
    saveAccounts(db);
    res.redirect('/accounts');
});

app.post('/accounts/:id/delete', (req, res) => {
    const db = loadAccounts();
    db.accounts = db.accounts.filter(a => a.id !== req.params.id);
    saveAccounts(db);
    res.redirect('/accounts');
});

app.get('/api/events/recent', (req, res) => {
    const limit = Math.max(1, Math.min(1000, parseInt(req.query.limit, 10) || 15));
    const items = recentEvents.slice(-limit).reverse();
    console.log(items);
    res.json(items);
});

loadState();
loadRecent();
setInterval(checkForNewEvents, 4000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Web UI on http://localhost:${PORT}`));
