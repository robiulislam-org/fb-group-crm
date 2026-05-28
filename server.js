const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');
const puppeteer = require('puppeteer');
const cors = require('cors');

const PORT = 3000;
const DB_FILE = path.join(__dirname, 'db.json');

// Global state
let db = {
  settings: {
    autoSyncEnabled: true,
    headless: true,
    syncIntervalMinutes: 30,
    cookies: ""
  },
  groups: [],
  syncLog: []
};
let isSyncing = false;
let syncQueue = [];
let nextSyncTimeout = null;
let nextSyncTime = null;

// Initialize express app
const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Serve static frontend files
app.use(express.static(__dirname));

// Create HTTP server and WebSocket server
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// ─────────────────────────────────────────────
// Load DB
// ─────────────────────────────────────────────
function loadDB() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      const loaded = JSON.parse(raw);
      db = {
        settings: { ...db.settings, ...loaded.settings },
        groups: Array.isArray(loaded.groups) ? loaded.groups : [],
        syncLog: Array.isArray(loaded.syncLog) ? loaded.syncLog : []
      };
      // Migrate: normalize web.facebook.com → www.facebook.com
      db.groups.forEach(g => {
        if (g.url) g.url = normalizeUrl(g.url);
      });
      console.log(`Database loaded: ${db.groups.length} groups, ${db.syncLog.length} log entries.`);
    } else {
      saveDB();
    }
  } catch (e) {
    console.error('Error loading database, using default structure:', e);
  }
}

// Save DB
function saveDB() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
  } catch (e) {
    console.error('Error saving database:', e);
  }
}

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

// Normalize Facebook URL: web.facebook.com → www.facebook.com
function normalizeUrl(url) {
  if (!url) return url;
  return url.replace(/^https?:\/\/web\.facebook\.com/, 'https://www.facebook.com')
            .replace(/^https?:\/\/m\.facebook\.com/, 'https://www.facebook.com');
}

// Convert Bengali digits to English
function parseBengaliDigits(str) {
  const map = { '০':'0','১':'1','২':'2','৩':'3','৪':'4','৫':'5','৬':'6','৭':'7','৮':'8','৯':'9' };
  return str.replace(/[০-৯]/g, d => map[d]);
}

// Parse cookie string into Puppeteer cookie objects
function parseCookies(cookieStr, domain) {
  if (!cookieStr || !cookieStr.trim()) return [];
  let cleanDomain = domain.replace(/^https?:\/\//, '').split('/')[0];
  if (!cleanDomain.startsWith('.')) cleanDomain = '.' + cleanDomain;

  try {
    if (cookieStr.trim().startsWith('[')) {
      const parsed = JSON.parse(cookieStr);
      return parsed.filter(c => c && c.name && c.value);
    }
  } catch (e) {}

  return cookieStr.split(';').map(c => {
    const eqIdx = c.indexOf('=');
    if (eqIdx === -1) return null;
    const name = c.slice(0, eqIdx).trim();
    const value = c.slice(eqIdx + 1).trim();
    if (!name || !value) return null;
    return { name, value, domain: cleanDomain, path: '/' };
  }).filter(Boolean);
}

// ─────────────────────────────────────────────
// Broadcast
// ─────────────────────────────────────────────
function broadcast(msg) {
  const payload = JSON.stringify(msg);
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  });
}

// ─────────────────────────────────────────────
// Puppeteer scraper
// ─────────────────────────────────────────────
async function scrapeGroupMembers(rawUrl, customCookies = "") {
  const url = normalizeUrl(rawUrl);
  console.log(`[Scrape] Starting for: ${url}`);
  let browser = null;

  try {
    const launchOptions = {
      headless: db.settings.headless !== false ? 'new' : false,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-notifications',
        '--disable-gpu',
        '--window-size=1366,768',
        '--disable-blink-features=AutomationControlled'
      ]
    };

    browser = await puppeteer.launch(launchOptions);
    const page = await browser.newPage();

    // Randomize viewport slightly to avoid bot fingerprinting
    await page.setViewport({ width: 1366, height: 768 });
    await page.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    );

    // Remove webdriver property
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    });

    // Inject session cookies
    const cookies = parseCookies(customCookies, 'https://www.facebook.com');
    if (cookies.length > 0) {
      console.log(`[Scrape] Injecting ${cookies.length} cookies.`);
      await page.setCookie(...cookies);
    }

    // Navigate
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });

    // Extra wait for dynamic content
    await new Promise(r => setTimeout(r, 3500));

    // Get page title for group name
    let pageTitle = await page.title();
    let groupName = pageTitle
      .replace(/\s*\|\s*Facebook\s*$/, '')
      .replace(/^\(\d+\)\s*/, '')
      .trim();
    if (!groupName || groupName.toLowerCase() === 'facebook') groupName = null;

    // ── STRATEGY 1: og:description / meta description ──
    const scrapeResult = await page.evaluate(() => {
      function convertBD(str) {
        const m = { '০':'0','১':'1','২':'2','৩':'3','৪':'4','৫':'5','৬':'6','৭':'7','৮':'8','৯':'9' };
        return str.replace(/[০-৯]/g, d => m[d]);
      }

      function parseNum(numStr, suffix) {
        let n = parseFloat(numStr.replace(/,/g, ''));
        if (isNaN(n)) return null;
        const s = (suffix || '').toLowerCase();
        if (s === 'k') n *= 1000;
        if (s === 'm') n *= 1000000;
        return Math.floor(n);
      }

      const memberRegex = /([০-৯\d][০-৯\d,.]*)(\s*[KkMm])?\s*(?:জন\s+)?(?:members?|সদস্য|মেম্বার|সদস্যসংখ্যা)/i;

      // Strategy 1: meta tags
      const metas = document.querySelectorAll('meta[name="description"], meta[property="og:description"]');
      for (const m of metas) {
        let txt = convertBD((m.getAttribute('content') || '').trim());
        const match = txt.match(/([০-৯\d][০-৯\d,.]*)\s*([KkMm])?\s*(?:members?|সদস্য|মেম্বার)/i);
        if (match) {
          const n = parseNum(match[1], match[2]);
          if (n && n > 0) return { members: n, source: 'meta' };
        }
      }

      // Strategy 2: JSON-LD structured data
      const scripts = document.querySelectorAll('script[type="application/ld+json"]');
      for (const s of scripts) {
        try {
          const data = JSON.parse(s.textContent);
          const memberCount = data?.memberCount || data?.numberOfMembers;
          if (memberCount && parseInt(memberCount) > 0)
            return { members: parseInt(memberCount), source: 'json-ld' };
        } catch (e) {}
      }

      // Strategy 3: DOM text scan (short elements only)
      const candidates = document.querySelectorAll('span, a, div[role], h1, h2, h3, strong');
      for (const el of candidates) {
        const children = el.children;
        if (children.length > 0) continue; // skip parents, only leaf nodes
        let txt = convertBD((el.textContent || '').trim());
        if (txt.length > 80) continue;
        const match = txt.match(/^([০-৯\d][০-৯\d,.]*)\s*([KkMm])?\s*(?:members?|সদস্য|মেম্বার|সদস্যসংখ্যা)/i)
                   || txt.match(/(?:members?|সদস্য|মেম্বার)\s*[:\-]?\s*([০-৯\d][০-৯\d,.]*)\s*([KkMm])?/i);
        if (match) {
          const numStr = match[1] || match[2];
          const suffix = match[2] || match[3] || '';
          const n = parseNum(numStr, suffix);
          if (n && n > 10) return { members: n, source: 'dom' };
        }
      }

      return null;
    });

    await browser.close();
    browser = null;

    if (scrapeResult && scrapeResult.members > 0) {
      console.log(`[Scrape] ✓ ${scrapeResult.members.toLocaleString()} members (source: ${scrapeResult.source})`);
      return { success: true, groupName, members: scrapeResult.members, source: scrapeResult.source };
    } else {
      throw new Error('Member count pattern not found on page. Facebook may require login or blocked the request.');
    }
  } catch (err) {
    console.error(`[Scrape] ✗ ${err.message}`);
    if (browser) {
      try { await browser.close(); } catch (e) {}
    }
    return { success: false, error: err.message };
  }
}

// ─────────────────────────────────────────────
// Queue processor (sequential, one Puppeteer at a time)
// ─────────────────────────────────────────────
async function processSyncQueue() {
  if (isSyncing || syncQueue.length === 0) return;
  isSyncing = true;

  let done = 0;
  let total = syncQueue.length;
  broadcast({ type: 'sync_start', total });

  while (syncQueue.length > 0) {
    // If new items were added while running, dynamically update total
    if (done + syncQueue.length > total) {
      total = done + syncQueue.length;
      broadcast({ type: 'sync_start', total });
    }

    const groupId = syncQueue.shift();
    const g = db.groups.find(x => x.id === groupId);
    if (!g || !g.url) {
      done++;
      broadcast({ type: 'sync_progress', done, total });
      continue;
    }

    g.syncStatus = 'syncing';
    broadcast({ type: 'group_status', groupId: g.id, status: 'syncing' });

    const result = await scrapeGroupMembers(g.url, db.settings.cookies);
    const dateStr = new Date().toISOString().split('T')[0];

    if (result.success) {
      const prevMembers = g.members || 0;
      g.members = result.members;
      if (result.groupName && result.groupName !== 'Facebook') g.name = result.groupName;
      g.syncStatus = 'ok';
      g.lastSynced = new Date().toISOString();
      g.lastSyncError = null;
      g.scrapeSource = result.source || null;
      // Normalize URL on save
      g.url = normalizeUrl(g.url);

      // Update history (one entry per day)
      const existingIdx = g.history.findIndex(h => h.date === dateStr);
      if (existingIdx !== -1) {
        g.history[existingIdx].members = result.members;
      } else {
        g.history.push({ date: dateStr, members: result.members });
        g.history.sort((a, b) => a.date.localeCompare(b.date));
      }

      const diff = prevMembers > 0 ? (result.members - prevMembers) : 0;
      const logEntry = {
        groupId: g.id,
        groupName: g.name,
        members: result.members,
        date: new Date().toISOString(),
        diff
      };
      db.syncLog.unshift(logEntry);
      if (db.syncLog.length > 200) db.syncLog = db.syncLog.slice(0, 200);

      saveDB();

      broadcast({
        type: 'sync_update',
        groupId: g.id,
        groupName: g.name,
        members: g.members,
        date: g.lastSynced,
        diff
      });
    } else {
      g.syncStatus = 'error';
      g.lastSyncError = result.error;
      saveDB();
      broadcast({ type: 'group_status', groupId: g.id, status: 'error', error: result.error });
    }

    done++;
    broadcast({ type: 'sync_progress', done, total });
  }

  isSyncing = false;
  broadcast({ type: 'sync_done', total });
  scheduleNextAutoSync();
}

// ─────────────────────────────────────────────
// Auto-sync scheduler
// ─────────────────────────────────────────────
function scheduleNextAutoSync() {
  if (nextSyncTimeout) {
    clearTimeout(nextSyncTimeout);
    nextSyncTimeout = null;
  }

  if (!db.settings.autoSyncEnabled) {
    nextSyncTime = null;
    broadcast({ type: 'settings_updated', settings: db.settings, nextSync: null });
    return;
  }

  const intervalMs = Math.max(5, db.settings.syncIntervalMinutes || 30) * 60 * 1000;
  nextSyncTime = new Date(Date.now() + intervalMs);

  broadcast({ type: 'settings_updated', settings: db.settings, nextSync: nextSyncTime.toISOString() });

  nextSyncTimeout = setTimeout(() => {
    console.log('[AutoSync] Scheduled sync triggered.');
    triggerSyncAll();
  }, intervalMs);
}

function triggerSyncAll() {
  const toSync = db.groups
    .filter(g => g.autoSync !== false && g.url)
    .map(g => g.id);

  toSync.forEach(id => {
    if (!syncQueue.includes(id)) syncQueue.push(id);
  });

  if (toSync.length > 0) processSyncQueue();
}

// ─────────────────────────────────────────────
// REST API
// ─────────────────────────────────────────────
app.get('/api/status', (req, res) => {
  res.json({
    groupCount: db.groups.length,
    autoSyncEnabled: db.settings.autoSyncEnabled,
    syncInterval: db.settings.syncIntervalMinutes,
    isSyncing,
    nextSync: nextSyncTime ? nextSyncTime.toISOString() : null,
    queueLength: syncQueue.length
  });
});

app.get('/api/groups', (req, res) => res.json(db.groups));

app.post('/api/groups', (req, res) => {
  const { name, url, category, members, handle, country, region } = req.body;
  if (!name) return res.status(400).json({ error: 'Name is required' });

  const normUrl = url ? normalizeUrl(url) : '';
  
  // Duplicate Check
  if (normUrl || handle) {
    const isDuplicate = db.groups.some(g => {
      if (normUrl && g.url === normUrl) return true;
      if (handle && g.handle === handle) return true;
      return false;
    });
    if (isDuplicate) return res.status(400).json({ error: 'এই গ্রুপটি আগে থেকেই ডাটাবেসে যুক্ত আছে!' });
  }

  const colors = ['#6366f1','#10b981','#f59e0b','#ef4444','#a855f7','#3b82f6','#06b6d4','#ec4899','#84cc16','#f97316'];
  const newId = 'g_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
  const today = new Date().toISOString().split('T')[0];
  const initMembers = parseInt(members) || 0;

  const group = {
    id: newId,
    name,
    category: category || 'General',
    country: country || 'Global',
    region: region || '',
    url: normUrl,
    handle: handle || '',
    members: initMembers,
    color: colors[db.groups.length % colors.length],
    addedAt: today,
    syncStatus: 'pending',
    lastSynced: null,
    lastSyncError: null,
    autoSync: true,
    history: initMembers > 0 ? [{ date: today, members: initMembers }] : []
  };

  db.groups.push(group);
  saveDB();

  broadcast({ type: 'group_added', group });
  res.json(group);
});

app.put('/api/groups/:id', (req, res) => {
  const { id } = req.params;
  const { name, category, members, url, autoSync, country, region } = req.body;
  const g = db.groups.find(x => x.id === id);
  if (!g) return res.status(404).json({ error: 'Group not found' });

  if (url !== undefined) {
    const normUrl = normalizeUrl(url);
    if (normUrl && normUrl !== g.url) {
      const isDuplicate = db.groups.some(x => x.id !== id && x.url === normUrl);
      if (isDuplicate) return res.status(400).json({ error: 'এই URL-টি অন্য একটি গ্রুপে ব্যবহৃত হচ্ছে!' });
    }
    g.url = normUrl;
  }

  if (name !== undefined) g.name = name;
  if (category !== undefined) g.category = category;
  if (country !== undefined) g.country = country;
  if (region !== undefined) g.region = region;
  if (autoSync !== undefined) g.autoSync = autoSync;

  if (members !== undefined && parseInt(members) !== g.members) {
    const nm = parseInt(members) || 0;
    const dateStr = new Date().toISOString().split('T')[0];
    g.members = nm;
    const existing = g.history.find(h => h.date === dateStr);
    if (existing) existing.members = nm;
    else {
      g.history.push({ date: dateStr, members: nm });
      g.history.sort((a, b) => a.date.localeCompare(b.date));
    }
  }

  saveDB();
  broadcast({ type: 'group_updated', group: g });
  res.json(g);
});

app.delete('/api/groups/:id', (req, res) => {
  const index = db.groups.findIndex(x => x.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Group not found' });
  db.groups.splice(index, 1);
  saveDB();
  broadcast({ type: 'group_deleted', groupId: req.params.id });
  res.json({ success: true });
});

app.post('/api/sync/:id', (req, res) => {
  const g = db.groups.find(x => x.id === req.params.id);
  if (!g) return res.status(404).json({ error: 'Group not found' });
  if (!g.url) return res.status(400).json({ error: 'Group has no URL' });
  if (!syncQueue.includes(req.params.id)) syncQueue.push(req.params.id);
  processSyncQueue();
  res.json({ success: true, queueLength: syncQueue.length });
});

app.post('/api/sync-all', (req, res) => {
  triggerSyncAll();
  res.json({ success: true, queueLength: syncQueue.length });
});

app.get('/api/sync-log', (req, res) => res.json(db.syncLog));

app.put('/api/settings', (req, res) => {
  const { autoSyncEnabled, headless, syncIntervalMinutes, cookies } = req.body;
  if (autoSyncEnabled !== undefined) db.settings.autoSyncEnabled = !!autoSyncEnabled;
  if (headless !== undefined) db.settings.headless = !!headless;
  if (syncIntervalMinutes !== undefined) {
    const mins = parseInt(syncIntervalMinutes);
    db.settings.syncIntervalMinutes = isNaN(mins) ? 30 : Math.max(5, mins); // minimum 5 min
  }
  if (cookies !== undefined) db.settings.cookies = cookies;

  saveDB();
  scheduleNextAutoSync();
  res.json(db.settings);
});

app.get('/api/backup', (req, res) => {
  res.setHeader('Content-disposition', 'attachment; filename=fb_group_crm_backup.json');
  res.setHeader('Content-type', 'application/json');
  res.send(JSON.stringify(db, null, 2));
});

app.post('/api/restore', (req, res) => {
  const data = req.body;
  if (!data || !Array.isArray(data.groups)) {
    return res.status(400).json({ error: 'Invalid backup structure' });
  }
  db.groups = data.groups;
  db.syncLog = Array.isArray(data.syncLog) ? data.syncLog : [];
  if (data.settings) db.settings = { ...db.settings, ...data.settings };
  saveDB();
  broadcast({ type: 'full_restore', groupCount: db.groups.length });
  scheduleNextAutoSync();
  res.json({ success: true, groupCount: db.groups.length });
});

// Clear all data endpoint
app.delete('/api/clear', (req, res) => {
  db.groups = [];
  db.syncLog = [];
  syncQueue = [];
  saveDB();
  broadcast({ type: 'full_restore', groupCount: 0 });
  res.json({ success: true });
});

// ─────────────────────────────────────────────
// WebSocket
// ─────────────────────────────────────────────
wss.on('connection', ws => {
  console.log('[WS] Client connected');
  ws.send(JSON.stringify({
    type: 'init',
    groups: db.groups,
    settings: db.settings,
    isSyncing,
    nextSync: nextSyncTime ? nextSyncTime.toISOString() : null
  }));

  ws.on('message', message => {
    try {
      const data = JSON.parse(message);
      if (data.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
    } catch (e) {}
  });

  ws.on('close', () => console.log('[WS] Client disconnected'));
  ws.on('error', err => console.error('[WS] Error:', err.message));
});

// ─────────────────────────────────────────────
// Boot
// ─────────────────────────────────────────────
loadDB();
scheduleNextAutoSync();

server.listen(PORT, () => {
  console.log('====================================================');
  console.log(`  FB Group CRM  →  http://localhost:${PORT}`);
  console.log(`  Groups: ${db.groups.length}  |  Auto Sync: ${db.settings.autoSyncEnabled ? 'ON (' + db.settings.syncIntervalMinutes + 'min)' : 'OFF'}`);
  console.log('====================================================');
});
