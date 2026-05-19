# ACY Bridge

A standalone broker bridge service that receives trade signals from Arcis AI and executes them on MT5 via MetaApi. Designed to run inside ACY Securities' infrastructure so client credentials never leave the broker side — Arcis AI only ever sends trade instructions over a single authenticated REST endpoint.

This is the proof-of-concept implementation we use for demos to ACY's engineering team. The production version drops into their existing infrastructure unchanged; only the `connect.html` page would be replaced with their real client-area authentication.

## Setup

```bash
git clone <this-repo> acy-bridge
cd acy-bridge
npm install
cp .env.example .env
# Edit .env:
#   ACY_API_KEY=<rotate-this>
#   METAAPI_TOKEN=<your-metaapi-token>
#   MT5_ACCOUNT_ID=<your-mt5-account-id>
npm start
```

Service listens on `http://localhost:3100` (configurable via `PORT`).

## API reference

Every request to `/api/*` must include header `x-api-key: <ACY_API_KEY>`. Missing or wrong → `401 UNAUTHORIZED`.

| Method | Endpoint | Description |
|---|---|---|
| GET | `/health` | Service + MT5 connection status. No auth required. |
| POST | `/api/execute-trade` | Place a market / limit / stop order. |
| POST | `/api/close-trade` | Close a position (full or partial). |
| POST | `/api/modify-trade` | Update SL/TP on an open position. |
| GET | `/api/positions/:clientRef` | List all open positions. |
| GET | `/api/orders/:clientRef` | List all pending orders. |
| POST | `/api/cancel-order` | Cancel a pending order. |

Rate limited to **60 requests / minute / IP**.

## Test commands

### Health check (no auth)
```bash
curl http://localhost:3100/health
# → { "ok": true, "mt5Connected": false, "uptime": 12, "version": "1.0.0" }
```

### Execute trade
```bash
curl -X POST http://localhost:3100/api/execute-trade \
  -H "x-api-key: test-key-arcis-acy-2026" \
  -H "Content-Type: application/json" \
  -d '{
    "clientRef": "ACY-12345",
    "symbol": "EURUSD",
    "direction": "BUY",
    "orderType": "MARKET",
    "volume": 0.1,
    "sl": 1.16238,
    "tp": 1.16825,
    "comment": "ARCIS-AI-LIVE-H4",
    "magic": 202605
  }'
```

### Close trade
```bash
curl -X POST http://localhost:3100/api/close-trade \
  -H "x-api-key: test-key-arcis-acy-2026" \
  -H "Content-Type: application/json" \
  -d '{ "clientRef": "ACY-12345", "positionId": "6098289" }'
```

### Partial close
```bash
curl -X POST http://localhost:3100/api/close-trade \
  -H "x-api-key: test-key-arcis-acy-2026" \
  -H "Content-Type: application/json" \
  -d '{ "clientRef": "ACY-12345", "positionId": "6098289", "volume": 0.03 }'
```

### Modify SL/TP
```bash
curl -X POST http://localhost:3100/api/modify-trade \
  -H "x-api-key: test-key-arcis-acy-2026" \
  -H "Content-Type: application/json" \
  -d '{ "clientRef": "ACY-12345", "positionId": "6098289", "sl": 1.16434, "tp": 1.17118 }'
```

### List open positions
```bash
curl http://localhost:3100/api/positions/ACY-12345 \
  -H "x-api-key: test-key-arcis-acy-2026"
```

### List pending orders
```bash
curl http://localhost:3100/api/orders/ACY-12345 \
  -H "x-api-key: test-key-arcis-acy-2026"
```

### Cancel order
```bash
curl -X POST http://localhost:3100/api/cancel-order \
  -H "x-api-key: test-key-arcis-acy-2026" \
  -H "Content-Type: application/json" \
  -d '{ "clientRef": "ACY-12345", "orderId": "6098290" }'
```

## Connection page (demo)

`http://localhost:3100/connect.html` — branded ACY-style login mockup. Form submission posts a fake `acy-connected` message with a generated `clientRef` to the embedding window. In production this page is replaced with ACY's real client-area handshake.

## Security model

This service is designed to **run on the broker's infrastructure**. Arcis AI only ever sends trade signals — all client data (login, password, account details) remains on the broker side. The `x-api-key` header is the only credential Arcis AI sees, and it's a shared secret rotated by ACY's security team.

Hard-coded safety limits in `.env`:
- `MAX_LOT_SIZE` — refuses any trade with `volume > MAX_LOT_SIZE`
- `MAX_POSITIONS_PER_CLIENT` — refuses new trades when the account is at the cap
- Rate limit 60/min/IP — prevents abuse from a misconfigured client
