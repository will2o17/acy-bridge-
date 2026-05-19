// ─── ACY Bridge ──────────────────────────────────────────────────────────────
// Standalone broker bridge — receives Arcis AI trade signals via REST and
// places them on an MT5 account through MetaApi. Designed to run inside the
// broker's infrastructure so client credentials never leave the broker side.
//
// Boot:   npm install && npm start   (reads .env)
// Health: GET /health
// Auth:   every /api/* request must include header `x-api-key: <ACY_API_KEY>`
// ─────────────────────────────────────────────────────────────────────────────

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');

// MetaApi SDK — loaded lazily so the service can boot for /health even if the
// dependency isn't installed yet (handy in CI / first-run).
let MetaApi = null;
try { MetaApi = require('metaapi.cloud-sdk').default || require('metaapi.cloud-sdk'); }
catch (e) { console.warn('[boot] metaapi.cloud-sdk not installed yet — /health will work, /api/execute-trade will report MT5_NOT_CONNECTED'); }

// ── Config ───────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3100;
const ACY_API_KEY = process.env.ACY_API_KEY || 'test-key-change-me';
const METAAPI_TOKEN = process.env.METAAPI_TOKEN || '';
const MT5_ACCOUNT_ID = process.env.MT5_ACCOUNT_ID || '';
const MAX_POSITIONS = parseInt(process.env.MAX_POSITIONS_PER_CLIENT || '10', 10);
const MAX_LOT = parseFloat(process.env.MAX_LOT_SIZE || '5.0');
const VERSION = '1.0.0';

const STARTED_AT = Date.now();

// ── App setup ────────────────────────────────────────────────────────────────
const app = express();
app.use(helmet({ contentSecurityPolicy: false })); // CSP off so /connect.html can postMessage
app.use(cors());
app.use(express.json({ limit: '64kb' }));

// Static — serves /connect.html and other public files
app.use(express.static(path.join(__dirname, 'public')));

// ── Request logger (no credentials) ──────────────────────────────────────────
app.use('/api', (req, res, next) => {
  const start = Date.now();
  const ts = new Date().toISOString();
  const cref = (req.body && req.body.clientRef) || (req.params && req.params.clientRef) || '-';
  const tradeInfo = req.body && req.body.symbol
    ? ` ${req.body.symbol} ${req.body.direction || ''} ${req.body.volume || ''}`.trim()
    : '';
  res.on('finish', () => {
    const ms = Date.now() - start;
    console.log(`[${ts}] ${req.method} ${req.originalUrl} clientRef=${cref}${tradeInfo ? ' ' + tradeInfo : ''} → ${res.statusCode} (${ms}ms)`);
  });
  next();
});

// ── Rate limit — 60 req/min per IP on /api/* ─────────────────────────────────
app.use('/api', rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMITED', message: 'Too many requests' },
}));

// ── API key middleware ───────────────────────────────────────────────────────
function requireApiKey(req, res, next) {
  const provided = req.headers['x-api-key'] || req.headers['X-API-KEY'];
  if (!provided || provided !== ACY_API_KEY) {
    return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid or missing API key' });
  }
  next();
}
app.use('/api', requireApiKey);

// ── MetaApi connection state ─────────────────────────────────────────────────
const mt5 = {
  api: null,
  account: null,
  connection: null,
  connected: false,
  lastError: null,
  reconnectTimer: null,
};

async function connectMT5() {
  if (!MetaApi) { console.warn('[mt5] metaapi.cloud-sdk not loaded — skipping connect'); return; }
  if (!METAAPI_TOKEN || !MT5_ACCOUNT_ID) {
    console.warn('[mt5] METAAPI_TOKEN or MT5_ACCOUNT_ID empty — running in offline mode');
    return;
  }
  try {
    console.log('[mt5] connecting…');
    if (!mt5.api) mt5.api = new MetaApi(METAAPI_TOKEN);
    mt5.account = await mt5.api.metatraderAccountApi.getAccount(MT5_ACCOUNT_ID);
    if (mt5.account.state !== 'DEPLOYED') {
      console.log('[mt5] deploying account…');
      await mt5.account.deploy();
    }
    console.log('[mt5] waiting for connected state…');
    await mt5.account.waitConnected();
    mt5.connection = mt5.account.getRPCConnection();
    await mt5.connection.connect();
    await mt5.connection.waitSynchronized();
    mt5.connected = true;
    mt5.lastError = null;
    console.log('[mt5] connected, synchronized, ready');
  } catch (err) {
    mt5.connected = false;
    mt5.lastError = err.message;
    console.error('[mt5] connect failed:', err.message);
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (mt5.reconnectTimer) return;
  console.log('[mt5] scheduling reconnect in 5s…');
  mt5.reconnectTimer = setTimeout(() => {
    mt5.reconnectTimer = null;
    connectMT5();
  }, 5000);
}

// Health check every 60s — if disconnected, kick off reconnect
setInterval(async () => {
  if (!mt5.connection) return;
  try {
    // RPC connection has a terminalState we can probe
    const ok = mt5.connection.terminalState && mt5.connection.terminalState.connected;
    if (!ok) {
      console.warn('[mt5] heartbeat: connection dropped — reconnecting');
      mt5.connected = false;
      scheduleReconnect();
    } else if (!mt5.connected) {
      mt5.connected = true;
      console.log('[mt5] heartbeat: connection restored');
    }
  } catch (e) { /* swallow — next tick retries */ }
}, 60_000);

// Kick off initial connect (non-blocking — server boots regardless)
setImmediate(connectMT5);

// ── Helpers ──────────────────────────────────────────────────────────────────
function normaliseSymbol(s) {
  return String(s || '').toUpperCase().replace(/\//g, '').trim();
}
function bad(res, code, message, extra) {
  return res.status(400).json(Object.assign({ ok: false, error: code, message }, extra || {}));
}
function notConnected(res) {
  return res.status(503).json({
    ok: false,
    error: 'MT5_NOT_CONNECTED',
    message: 'MT5 connection is not available. ' + (mt5.lastError || 'Awaiting connection.'),
  });
}

// ── GET /health ──────────────────────────────────────────────────────────────
// No API key required so monitoring tools can hit it. Doesn't reveal creds.
app.get('/health', (req, res) => {
  res.json({
    ok: true,
    mt5Connected: mt5.connected,
    uptime: Math.round((Date.now() - STARTED_AT) / 1000),
    version: VERSION,
  });
});

// ── POST /api/execute-trade ──────────────────────────────────────────────────
app.post('/api/execute-trade', async (req, res) => {
  const b = req.body || {};

  // Validation
  if (!b.clientRef || typeof b.clientRef !== 'string') return bad(res, 'VALIDATION', 'clientRef is required');
  if (!b.symbol) return bad(res, 'VALIDATION', 'symbol is required');
  const symbol = normaliseSymbol(b.symbol);
  if (!symbol) return bad(res, 'VALIDATION', 'symbol invalid');

  const direction = String(b.direction || '').toUpperCase();
  if (direction !== 'BUY' && direction !== 'SELL') return bad(res, 'VALIDATION', 'direction must be BUY or SELL');

  const orderType = String(b.orderType || '').toUpperCase();
  if (!['MARKET', 'LIMIT', 'STOP'].includes(orderType)) return bad(res, 'VALIDATION', 'orderType must be MARKET, LIMIT, or STOP');

  const volume = Number(b.volume);
  if (!isFinite(volume) || volume <= 0) return bad(res, 'VALIDATION', 'volume must be a positive number');
  if (volume < 0.01) return bad(res, 'VALIDATION', 'volume must be at least 0.01');
  if (volume > MAX_LOT) return bad(res, 'VALIDATION', `volume exceeds MAX_LOT_SIZE (${MAX_LOT})`, { maxLot: MAX_LOT });

  const sl = Number(b.sl);
  const tp = Number(b.tp);
  if (!isFinite(sl)) return bad(res, 'VALIDATION', 'sl is required and must be a number');
  if (!isFinite(tp)) return bad(res, 'VALIDATION', 'tp is required and must be a number');

  const price = b.price != null ? Number(b.price) : null;
  if ((orderType === 'LIMIT' || orderType === 'STOP') && (price == null || !isFinite(price))) {
    return bad(res, 'VALIDATION', 'price is required for LIMIT and STOP orders');
  }

  // MT5 comment field max 31 chars
  let comment = b.comment ? String(b.comment) : undefined;
  if (comment && comment.length > 31) comment = comment.slice(0, 31);

  const magic = b.magic != null ? Number(b.magic) : undefined;

  // Connection check
  if (!mt5.connected || !mt5.connection) return notConnected(res);

  // Max-positions safety
  try {
    const openPositions = await mt5.connection.getPositions();
    if (openPositions && openPositions.length >= MAX_POSITIONS) {
      return res.status(429).json({
        ok: false,
        error: 'MAX_POSITIONS_EXCEEDED',
        message: `Account already has ${openPositions.length} open positions (max ${MAX_POSITIONS}).`,
      });
    }
  } catch (e) { /* non-blocking — proceed */ }

  // Dispatch
  const opts = {};
  if (comment) opts.comment = comment;
  if (magic != null && !isNaN(magic)) opts.magic = magic;

  try {
    let result;
    if (orderType === 'MARKET' && direction === 'BUY')   result = await mt5.connection.createMarketBuyOrder(symbol, volume, sl, tp, opts);
    else if (orderType === 'MARKET' && direction === 'SELL') result = await mt5.connection.createMarketSellOrder(symbol, volume, sl, tp, opts);
    else if (orderType === 'LIMIT' && direction === 'BUY')   result = await mt5.connection.createLimitBuyOrder(symbol, volume, price, sl, tp, opts);
    else if (orderType === 'LIMIT' && direction === 'SELL')  result = await mt5.connection.createLimitSellOrder(symbol, volume, price, sl, tp, opts);
    else if (orderType === 'STOP'  && direction === 'BUY')   result = await mt5.connection.createStopBuyOrder(symbol, volume, price, sl, tp, opts);
    else if (orderType === 'STOP'  && direction === 'SELL')  result = await mt5.connection.createStopSellOrder(symbol, volume, price, sl, tp, opts);

    return res.json({
      ok: true,
      orderId: result.orderId || result.positionId || null,
      stringCode: result.stringCode || 'TRADE_RETCODE_DONE',
      message: result.message || 'Order placed',
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: 'BROKER_ERROR',
      message: err.message || String(err),
    });
  }
});

// ── POST /api/close-trade ────────────────────────────────────────────────────
app.post('/api/close-trade', async (req, res) => {
  const b = req.body || {};
  if (!b.clientRef) return bad(res, 'VALIDATION', 'clientRef is required');
  if (!b.positionId) return bad(res, 'VALIDATION', 'positionId is required');
  if (!mt5.connected || !mt5.connection) return notConnected(res);
  try {
    const result = b.volume != null
      ? await mt5.connection.closePosition(String(b.positionId), { volume: Number(b.volume) })
      : await mt5.connection.closePosition(String(b.positionId));
    return res.json({ ok: true, orderId: result.orderId || null, stringCode: result.stringCode || 'TRADE_RETCODE_DONE', message: result.message || 'Position closed' });
  } catch (err) {
    return res.status(502).json({ ok: false, error: 'BROKER_ERROR', message: err.message || String(err) });
  }
});

// ── POST /api/modify-trade ───────────────────────────────────────────────────
app.post('/api/modify-trade', async (req, res) => {
  const b = req.body || {};
  if (!b.clientRef) return bad(res, 'VALIDATION', 'clientRef is required');
  if (!b.positionId) return bad(res, 'VALIDATION', 'positionId is required');
  const sl = Number(b.sl);
  const tp = Number(b.tp);
  if (!isFinite(sl)) return bad(res, 'VALIDATION', 'sl must be a number');
  if (!isFinite(tp)) return bad(res, 'VALIDATION', 'tp must be a number');
  if (!mt5.connected || !mt5.connection) return notConnected(res);
  try {
    const result = await mt5.connection.modifyPosition(String(b.positionId), sl, tp);
    return res.json({ ok: true, stringCode: result.stringCode || 'TRADE_RETCODE_DONE', message: result.message || 'Position modified' });
  } catch (err) {
    return res.status(502).json({ ok: false, error: 'BROKER_ERROR', message: err.message || String(err) });
  }
});

// ── GET /api/positions/:clientRef ────────────────────────────────────────────
app.get('/api/positions/:clientRef', async (req, res) => {
  if (!mt5.connected || !mt5.connection) return notConnected(res);
  try {
    const positions = await mt5.connection.getPositions();
    return res.json({ positions: positions || [] });
  } catch (err) {
    return res.status(502).json({ ok: false, error: 'BROKER_ERROR', message: err.message || String(err) });
  }
});

// ── GET /api/orders/:clientRef ───────────────────────────────────────────────
app.get('/api/orders/:clientRef', async (req, res) => {
  if (!mt5.connected || !mt5.connection) return notConnected(res);
  try {
    const orders = await mt5.connection.getOrders();
    return res.json({ orders: orders || [] });
  } catch (err) {
    return res.status(502).json({ ok: false, error: 'BROKER_ERROR', message: err.message || String(err) });
  }
});

// ── POST /api/cancel-order ───────────────────────────────────────────────────
app.post('/api/cancel-order', async (req, res) => {
  const b = req.body || {};
  if (!b.clientRef) return bad(res, 'VALIDATION', 'clientRef is required');
  if (!b.orderId) return bad(res, 'VALIDATION', 'orderId is required');
  if (!mt5.connected || !mt5.connection) return notConnected(res);
  try {
    const result = await mt5.connection.cancelOrder(String(b.orderId));
    return res.json({ ok: true, stringCode: result.stringCode || 'TRADE_RETCODE_DONE', message: result.message || 'Order cancelled' });
  } catch (err) {
    return res.status(502).json({ ok: false, error: 'BROKER_ERROR', message: err.message || String(err) });
  }
});

// ── 404 fallthrough on /api/* ────────────────────────────────────────────────
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'NOT_FOUND', message: 'Unknown endpoint: ' + req.method + ' ' + req.originalUrl });
});

// ── Boot ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`[boot] ACY Bridge v${VERSION} listening on http://localhost:${PORT}`);
  console.log(`[boot] Health: http://localhost:${PORT}/health`);
  console.log(`[boot] Connect demo: http://localhost:${PORT}/connect.html`);
  console.log(`[boot] API key in use: ${ACY_API_KEY.slice(0, 6)}…${ACY_API_KEY.slice(-4)}`);
  console.log(`[boot] Max lot: ${MAX_LOT} · Max positions: ${MAX_POSITIONS}`);
});
