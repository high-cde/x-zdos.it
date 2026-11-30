
// ZDOS-XZSOL-NATIVE-START
const XZSOL_STATE_FILE = "/opt/zdos-vblockchain/xzsol-state.json";
function loadXzsolState() {
  try {
    return JSON.parse(fs.readFileSync(XZSOL_STATE_FILE, "utf8"));
  } catch {
    return { asset: "xzSOL", runtime: "z-xSOLANA / ZLang + ZLB2", totalSupply: 0, balances: {}, txs: [] };
  }
}
function saveXzsolState(st) {
  fs.writeFileSync(XZSOL_STATE_FILE, JSON.stringify(st, null, 2));
}
// ZDOS-XZSOL-NATIVE-END



// --- ZDOS VDEFI ANTI-REPLAY & TIMESTAMP WINDOW ---
const _VDEFI_MAX_SKEW_MS = 5 * 60 * 1000;
const _VDEFI_SEEN_TTL_MS = 15 * 60 * 1000;
const _vdefiSeenEntries = new Map();

const LEDGER_STATE_FILE = process.env.LEDGER_STATE_FILE || "/opt/zdos-vblockchain/ledger-state.json";

function loadLedgerFromDisk() {
  try {
    if (!fs.existsSync(LEDGER_STATE_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(LEDGER_STATE_FILE, "utf8"));
    if (Array.isArray(raw)) return raw;
    if (raw && Array.isArray(raw.blocks)) return raw.blocks;
    if (raw && Array.isArray(raw.chain)) return raw.chain;
    return null;
  } catch (err) {
    console.error("[ledger-state] Errore lettura:", err.message || err);
    return null;
  }
}

function saveLedgerToDisk(ledgerRef) {
  try {
    const blocks = Array.isArray(ledgerRef)
      ? ledgerRef
      : (ledgerRef && Array.isArray(ledgerRef.blocks) ? ledgerRef.blocks : []);
    const tmp = `${LEDGER_STATE_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ updatedAt: new Date().toISOString(), count: blocks.length, blocks }, null, 2),
      "utf8"
    );
    fs.renameSync(tmp, LEDGER_STATE_FILE);
  } catch (err) {
    console.error("[ledger-state] Errore scrittura:", err.message || err);
  }
}


function _pruneVdefiSeen(nowMs) {
  for (const [k, exp] of _vdefiSeenEntries.entries()) {
    if (exp <= nowMs) _vdefiSeenEntries.delete(k);
  }
}

function checkIntentFreshnessAndReplay(intentObj) {
  const nowMs = Date.now();
  _pruneVdefiSeen(nowMs);

  const rawTs = intentObj && intentObj.ts ? Date.parse(intentObj.ts) : NaN;
  if (!Number.isFinite(rawTs) || Math.abs(nowMs - rawTs) > _VDEFI_MAX_SKEW_MS) {
    return { ok: false, status: 401, error: "INVALID_OR_EXPIRED_INTENT_TIMESTAMP" };
  }

  const sigKey = intentObj && intentObj.signature ? String(intentObj.signature) : "";
  const nonceKey = intentObj && intentObj.nonce ? `${intentObj.signer || ""}:${String(intentObj.nonce)}` : "";

  if (!sigKey || _vdefiSeenEntries.has("sig:" + sigKey) || (nonceKey && _vdefiSeenEntries.has("nonce:" + nonceKey))) {
    return { ok: false, status: 409, error: "REPLAY_INTENT_DETECTED" };
  }

  _vdefiSeenEntries.set("sig:" + sigKey, nowMs + _VDEFI_SEEN_TTL_MS);
  if (nonceKey) _vdefiSeenEntries.set("nonce:" + nonceKey, nowMs + _VDEFI_SEEN_TTL_MS);
  return { ok: true };
}

// --- ZDOS PHANTOM ED25519 SIGNATURE VERIFIER ---
const _B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function _decodeBase58Pubkey(str) {
  if (!str || typeof str !== "string") return null;
  let bytes = [0];
  for (let i = 0; i < str.length; i++) {
    const val = _B58_ALPHABET.indexOf(str[i]);
    if (val < 0) return null;
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (let i = 0; str[i] === "1" && i < str.length - 1; i++) bytes.push(0);
  const out = Buffer.from(bytes.reverse());
  return out.length === 32 ? out : null;
}

function verifyPhantomEd25519(signerBase58, messageStr, signatureBase64) {
  try {
    const pubRaw = _decodeBase58Pubkey(signerBase58);
    if (!pubRaw || !messageStr || !signatureBase64) return false;
    const sigBuf = Buffer.from(signatureBase64, "base64");
    if (sigBuf.length !== 64) return false;
    const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
    const pubKeyObj = require("crypto").createPublicKey({
      key: Buffer.concat([spkiPrefix, pubRaw]),
      format: "der",
      type: "spki"
    });
    return require("crypto").verify(null, Buffer.from(String(messageStr), "utf8"), pubKeyObj, sigBuf);
  } catch {
    return false;
  }
}

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const { execFileSync } = require("child_process");

const PORT = 8899;
const STATE_FILE = "/opt/zdos-vblockchain/vchain-ledger.json";

const ASSETS = {
  xzSOL: { symbol: "xzSOL", name: "x-zSOLANA Hybrid Native", standard: "ZLang + Solana SPL", native: true, minAmount: 6.25, mint: "native:xzSOL:zlang-spl" },
  DSN:   { symbol: "DSN",   name: "ZDOS Sovereign Core",    standard: "Solana SPL",         native: false, minAmount: 1,    mint: "35w74RT77BPSYNpmzpvxmR9wu2ihpgzubKy4bkGHR3F4" },
  OV:    { symbol: "OV",    name: "OurVelvet Ecosystem",    standard: "Solana SPL",         native: false, minAmount: 5,    mint: "2EN6Y1zM4yyt41gE2muzdJSAgRCAZiXqnmkgpbrspump" },
  DOM:   { symbol: "DOM",   name: "Dom-Coin Velvet (L$D)",  standard: "Solana SPL",         native: false, minAmount: 2.5,  mint: "FSwCz9qgcvfWGEU8QU3h4fQpyQ8TB2KLHYC9bmoMxDgP" },
  HOLD:  { symbol: "HOLD",  name: "Velvet Hold",            standard: "Solana SPL / Hybrid",native: false, minAmount: 1,    mint: "hybrid:HOLD:velvet" }
};

const RAILS = {
  pool:   { name: "Z-Pool AI",             port: 8844, url: "https://x-zdos.it/zpool/" },
  desk:   { name: "ZDesk",                 port: 8787, url: "https://zdesk.x-zdos.it/" },
  swap:   { name: "ZSwap Sovereign DEX",   port: 8897, url: "https://swap.x-zdos.it/" },
  basket: { name: "zBASKET",               port: 8864, url: "https://basket.x-zdos.it/" },
  vcpu:   { name: "zcore-vcpu Dual-Grok2", port: 8900, url: "https://x-zdos.it/api/vcpu/status" }
};

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

function loadLedger() {
  if (fs.existsSync(STATE_FILE)) {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch {}
  }
  const ts = new Date().toISOString();
  const genesisTx = {
    type: "GENESIS_XZSOL_FRANKENSTEIN",
    asset: "xzSOL",
    standard: "ZLang + Solana SPL",
    amount: 6.25,
    feeRate: 0.0025,
    rails: Object.keys(RAILS),
    coins: Object.keys(ASSETS),
    vault: "6C61wDacAtx3QHQYVw17fnm5GEaEAnc1XienNJKn2bsD"
  };
  const prevHash = "0".repeat(64);
  const hash = sha256(JSON.stringify({ height: 0, ts, prevHash, genesisTx }));
  const state = {
    chainId: "zdos-vblockchain-xzsol-mainnet",
    nativeCurrency: "xzSOL",
    vmRuntime: "ZLang/ZLB2 + Solana SPL",
    feeRate: 0.0025,
    blocks: [{ height: 0, timestamp: ts, prevHash, tx: genesisTx, hash }]
  };
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  return state;
}

function loadPersistedLedgerObject() {
  for (const fp of [LEDGER_STATE_FILE, STATE_FILE]) {
    try {
      if (!fs.existsSync(fp)) continue;
      const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
      if (parsed && Array.isArray(parsed.blocks) && parsed.blocks.length > 0) {
        return parsed;
      }
      if (Array.isArray(parsed) && parsed.length > 0) {
        const base = loadLedger();
        return { ...base, blocks: parsed };
      }
    } catch (e) {
      console.error("[ledger-state] Errore caricamento", fp, e.message || e);
    }
  }
  return null;
}

let ledger = loadPersistedLedgerObject() || loadLedger();
const saveLedger = () => {
  const payload = JSON.stringify(ledger, null, 2);
  fs.writeFileSync(STATE_FILE, payload, "utf8");
  try {
    const tmp = `${LEDGER_STATE_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, payload, "utf8");
    fs.renameSync(tmp, LEDGER_STATE_FILE);
  } catch (e) {
    console.error("[ledger-state] Errore scrittura mirror:", e.message || e);
  }
};

function probePort(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/", timeout: 900 }, (res) => {
      res.resume();
      resolve({ online: true, code: res.statusCode });
    });
    req.on("error", () => resolve({ online: false, code: 0 }));
    req.on("timeout", () => { req.destroy(); resolve({ online: false, code: 0 }); });
  });
}

function sendJson(res, code, data) {
  res.writeHead(code, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(JSON.stringify(data));
}

http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") return sendJson(res, 200, { ok: true });
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  

  if (req.method === "GET" && url.pathname === "/api/xzsol/claim-history") {
    try {
      const logPath = "/opt/zdos-vblockchain/xzsol-claims.json";
      const items = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, "utf8")) : [];
      return sendJson(res, 200, { ok: true, claims: items });
    } catch {
      return sendJson(res, 200, { ok: true, claims: [] });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/xzsol/claim") {
    try {
      const spl = JSON.parse(fs.readFileSync("/opt/zdos-vblockchain/xzsol-spl.json", "utf8"));
      const statsPath = "/opt/zdos-vblockchain/xzsol-miner-stats.json";
      const stats = JSON.parse(fs.readFileSync(statsPath, "utf8"));
      const pending = Number(stats.rewards?.pendingMeritZlb2 || 0);
      if (!Number.isFinite(pending) || pending <= 0) {
        return sendJson(res, 400, { ok: false, error: "Nessun merito maturato da riscattare (pendingMeritZlb2 = 0)" });
      }
      const envRaw = fs.existsSync("/opt/zdos-vblockchain/.env.anchor") ? fs.readFileSync("/opt/zdos-vblockchain/.env.anchor", "utf8") : "";
      const kpMatch = envRaw.match(/^SOLANA_KEYPAIR=(.+)$/m);
      const kpPath = kpMatch ? kpMatch[1].trim() : "/root/.config/solana/id.json";
      const amountToMint = Number(pending.toFixed(6));

      const out = execFileSync(
        "spl-token",
        [
          "mint",
          spl.mint,
          String(amountToMint),
          "--recipient-owner",
          spl.treasury,
          "--url",
          "http://127.0.0.1:8895",
          "--fee-payer",
          kpPath
        ],
        { encoding: "utf8", timeout: 30000 }
      );
      const sigMatch = out.match(/Signature:s*([1-9A-HJ-NP-Za-km-z]+)/);
      const signature = sigMatch ? sigMatch[1] : null;

      stats.rewards.pendingMeritZlb2 = 0;
      stats.rewards.claimedTotal = Number(((stats.rewards.claimedTotal || 0) + amountToMint).toFixed(6));
      stats.rewards.lastClaimAt = new Date().toISOString();
      stats.rewards.lastClaimSig = signature;
      fs.writeFileSync(statsPath, JSON.stringify(stats, null, 2));

      const logPath = "/opt/zdos-vblockchain/xzsol-claims.json";
      const claims = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, "utf8")) : [];
      const entry = {
        ts: new Date().toISOString(),
        amount: amountToMint,
        mint: spl.mint,
        treasury: spl.treasury,
        signature
      };
      claims.unshift(entry);
      fs.writeFileSync(logPath, JSON.stringify(claims.slice(0, 50), null, 2));

      return sendJson(res, 200, { ok: true, claimed: amountToMint, signature, treasury: spl.treasury, mint: spl.mint });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || "Errore durante il mint SPL claim" });
    }
  }

  if (req.method === "GET" && url.pathname === "/api/xzsol/metadata") {
    try {
      const meta = JSON.parse(fs.readFileSync("/var/www/zpool-ai/xzsol-metadata.json", "utf8"));
      return sendJson(res, 200, { ok: true, metadata: meta });
    } catch {
      return sendJson(res, 404, { ok: false, error: "Metadata non trovato" });
    }
  }

  if (req.method === "GET" && url.pathname === "/api/xzsol/spl") {
    try {
      const spl = JSON.parse(fs.readFileSync("/opt/zdos-vblockchain/xzsol-spl.json", "utf8"));
      return sendJson(res, 200, { ok: true, spl });
    } catch {
      return sendJson(res, 200, { ok: false, spl: null });
    }
  }

  if (req.method === "GET" && url.pathname === "/api/xzsol/miner-stats") {
    try {
      const raw = fs.readFileSync("/opt/zdos-vblockchain/xzsol-miner-stats.json", "utf8");
      return sendJson(res, 200, { ok: true, miner: JSON.parse(raw) });
    } catch {
      return sendJson(res, 200, { ok: true, miner: { rounds: 0, hashesComputed: 0, lastProofHash: null } });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/xzsol/miner-control") {
    let body = "";
    req.on("data", c => { body += c; if (body.length > 4096) req.destroy(); });
    req.on("end", () => {
      try {
        const payload = JSON.parse(body || "{}");
        const ctrlPath = "/opt/zdos-vblockchain/xzsol-miner-ctrl.json";
        let cur = { paused: false, targetZeros: 2, blockZeros: 4 };
        try { cur = { ...cur, ...JSON.parse(fs.readFileSync(ctrlPath, "utf8")) }; } catch {}
        if (typeof payload.paused === "boolean") cur.paused = payload.paused;
        if (payload.action === "pause") cur.paused = true;
        if (payload.action === "resume") cur.paused = false;
        if (Number.isFinite(Number(payload.targetZeros))) {
          cur.targetZeros = Math.max(1, Math.min(6, Number(payload.targetZeros)));
        }
        if (Number.isFinite(Number(payload.blockZeros))) {
          cur.blockZeros = Math.max(cur.targetZeros + 1, Math.min(8, Number(payload.blockZeros)));
        }
        fs.writeFileSync(ctrlPath, JSON.stringify(cur, null, 2));
        return sendJson(res, 200, { ok: true, control: cur });
      } catch {
        return sendJson(res, 400, { ok: false, error: "JSON non valido" });
      }
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/xzsol/state") {
    const st = loadXzsolState();
    return sendJson(res, 200, { ok: true, state: st });
  }

  if (req.method === "GET" && url.pathname === "/api/xzsol/balance") {
    const addr = (url.searchParams.get("address") || "6C61wDacAtx3QHQYVw17fnm5GEaEAnc1XienNJKn2bsD").trim();
    const st = loadXzsolState();
    return sendJson(res, 200, { ok: true, address: addr, balance: Number(st.balances?.[addr] || 0), asset: "xzSOL" });
  }

  if (req.method === "GET" && url.pathname === "/api/xzsol/miner-stats") {
    try {
      const raw = fs.readFileSync("/opt/zdos-vblockchain/xzsol-miner-stats.json", "utf8");
      return sendJson(res, 200, { ok: true, miner: JSON.parse(raw) });
    } catch {
      return sendJson(res, 200, { ok: true, miner: { rounds: 0, hashesComputed: 0, lastProofHash: null } });
    }
  }

  if (req.method === "POST" && (url.pathname === "/api/xzsol/mint" || url.pathname === "/api/xzsol/transfer")) {
    let body = "";
    req.on("data", c => { body += c; if (body.length > 8192) req.destroy(); });
    req.on("end", () => {
      try {
        const p = JSON.parse(body || "{}");
        const amt = Number(p.amount);
        if (!Number.isFinite(amt) || amt <= 0) {
          return sendJson(res, 400, { ok: false, error: "Importo non valido" });
        }
        const st = loadXzsolState();
        st.balances = st.balances || {};
        st.txs = st.txs || [];
        const prevBlk = ledger.blocks[ledger.blocks.length - 1];
        const ts = new Date().toISOString();

        if (url.pathname === "/api/xzsol/mint") {
          const to = String(p.to || "6C61wDacAtx3QHQYVw17fnm5GEaEAnc1XienNJKn2bsD").trim();
          st.balances[to] = Number(((st.balances[to] || 0) + amt).toFixed(6));
          st.totalSupply = Number((st.totalSupply + amt).toFixed(6));
          const txObj = { type: "XZSOL_MINT", to, amount: amt, ts, refPrevHash: prevBlk.hash };
          txObj.txHash = sha256(JSON.stringify(txObj));
          st.txs.push(txObj);
          saveXzsolState(st);
          return sendJson(res, 200, { ok: true, tx: txObj, balance: st.balances[to], totalSupply: st.totalSupply });
        } else {
          const from = String(p.from || "").trim();
          const to = String(p.to || "").trim();
          if (!from || !to) return sendJson(res, 400, { ok: false, error: "Indirizzi from e to obbligatori" });
          const curFrom = Number(st.balances[from] || 0);
          if (curFrom < amt) return sendJson(res, 400, { ok: false, error: "Saldo xzSOL insufficiente" });
          st.balances[from] = Number((curFrom - amt).toFixed(6));
          st.balances[to] = Number(((st.balances[to] || 0) + amt).toFixed(6));
          const txObj = { type: "XZSOL_TRANSFER", from, to, amount: amt, ts, refPrevHash: prevBlk.hash };
          txObj.txHash = sha256(JSON.stringify(txObj));
          st.txs.push(txObj);
          saveXzsolState(st);
          return sendJson(res, 200, { ok: true, tx: txObj, fromBalance: st.balances[from], toBalance: st.balances[to] });
        }
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message });
      }
    });
    return;
  }

  if (req.method === "GET" && (url.pathname === "/health" || url.pathname === "/api/vchain/status")) {
    const railEntries = await Promise.all(
      Object.entries(RAILS).map(async ([k, r]) => [k, { ...r, ...(await probePort(r.port)) }])
    );
    const head = ledger.blocks[ledger.blocks.length - 1];
    return sendJson(res, 200, {
      ok: true,
      engine: "vBLOCKCHAIN + vDeFi Frankenstein",
      chainId: ledger.chainId,
      native: ASSETS.xzSOL,
      height: head.height,
      headHash: head.hash,
      feeRate: ledger.feeRate,
      assets: ASSETS,
      rails: Object.fromEntries(railEntries)
    });
  }

  
  if (req.method === "GET" && req.url.split("?")[0] === "/api/vchain/anchors") {
    const fs = require("fs");
    const logPath = "/opt/zdos-vblockchain/zlang-anchor.log";
    const statePath = "/opt/zdos-vblockchain/anchor-state.json";
    const snapPath = "/opt/zdos-vblockchain/vchain_anchor_latest.zlang";
    let anchors = [];
    if (fs.existsSync(logPath)) {
      const lines = fs.readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
      anchors = lines.slice(-20).reverse().map((l) => {
        try { return JSON.parse(l); } catch { return { raw: l }; }
      });
    }
    let latest = anchors[0] || null;
    if (!latest && fs.existsSync(statePath)) {
      try { latest = JSON.parse(fs.readFileSync(statePath, "utf8")); } catch {}
    }
    const zlangSnapshot = fs.existsSync(snapPath) ? fs.readFileSync(snapPath, "utf8") : "";
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*"
    });
    res.end(JSON.stringify({ ok: true, count: anchors.length, latest, anchors, zlangSnapshot }));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/vchain/blocks") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 20), 1), 50);
    return sendJson(res, 200, { ok: true, chainId: ledger.chainId, blocks: ledger.blocks.slice(-limit).reverse() });
  }

  if (req.method === "POST" && (url.pathname === "/api/vdefi/quote" || url.pathname === "/api/vdefi/intent")) {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        const p = JSON.parse(body || "{}");

    // Verifica firma Ed25519 Phantom wallet
    const _pSigner = (typeof p !== "undefined" && p ? p.signer : (typeof body !== "undefined" && body ? body.signer : (typeof data !== "undefined" && data ? data.signer : null)));
    const _pMessage = (typeof body !== "undefined" && body ? (typeof p !== "undefined" && p ? p.message : body.message) : (typeof data !== "undefined" && data ? data.message : null));
    const _pSig = (typeof body !== "undefined" && body ? (typeof p !== "undefined" && p ? p.signature : body.signature) : (typeof data !== "undefined" && data ? data.signature : null));
    if (!_pSigner || !_pMessage || !_pSig || !verifyPhantomEd25519(_pSigner, _pMessage, _pSig)) {
      res.writeHead(401, {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*"
      });
      res.end(JSON.stringify({ ok: false, error: "INVALID_PHANTOM_ED25519_SIGNATURE" }));
      return;
    }
    const _pIntentObj = (typeof p !== "undefined" && p ? p : (typeof body !== "undefined" && typeof body === "object" && body ? body : (typeof data !== "undefined" && data ? data : {})));
    const _replayCheck = checkIntentFreshnessAndReplay(_pIntentObj);
    if (!_replayCheck.ok) {
      res.writeHead(_replayCheck.status, {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*"
      });
      res.end(JSON.stringify({ ok: false, error: _replayCheck.error }));
      return;
    }

        const fromAsset = ASSETS[p.from || "xzSOL"] || ASSETS.xzSOL;
        const toAsset = ASSETS[p.to || "DSN"] || ASSETS.DSN;
        const amount = Number(p.amount || fromAsset.minAmount);
        const validMin = amount >= fromAsset.minAmount;
        const fee = Number((amount * ledger.feeRate).toFixed(6));
        const netAmount = Number((amount - fee).toFixed(6));

        if (url.pathname === "/api/vdefi/quote") {
          return sendJson(res, 200, {
            ok: true, validMin, minRequired: fromAsset.minAmount,
            from: fromAsset, to: toAsset, grossAmount: amount,
            feeRate: ledger.feeRate, fee, netAmount,
            route: `vBLOCKCHAIN(${fromAsset.symbol}) -> ZLang/ZLB2 -> ${toAsset.symbol}`
          });
        }
        if (!validMin) {
          return sendJson(res, 400, { ok: false, error: `Minimo ${fromAsset.symbol}: ${fromAsset.minAmount}` });
        }
        const prev = ledger.blocks[ledger.blocks.length - 1];
        const height = prev.height + 1;
        const timestamp = new Date().toISOString();
        const tx = {
          type: p.type || "VDEFI_HYBRID_SWAP",
          from: fromAsset.symbol, to: toAsset.symbol,
          amount, fee, netAmount,
          rail: p.rail || "swap",
          actor: p.actor || "6C61wDacAtx3QHQYVw17fnm5GEaEAnc1XienNJKn2bsD",
          vm: "ZLang + Solana SPL"
        };
        const hash = sha256(JSON.stringify({ height, timestamp, prevHash: prev.hash, tx }));
        const block = { height, timestamp, prevHash: prev.hash, tx, hash };
        ledger.blocks.push(block);
        saveLedger();
        return sendJson(res, 200, { ok: true, block });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message });
      }
    });
    return;
  }

  // --- ZDOS MINER · radice Merkle delle prove di lavoro (solo locale, firma HMAC zcomm) ---
  if (req.method === "POST" && url.pathname === "/api/vchain/work-root") {
    const rip = req.socket.remoteAddress || "";
    if (!(rip === "127.0.0.1" || rip === "::1" || rip === "::ffff:127.0.0.1") || req.headers["x-real-ip"] || req.headers["x-forwarded-for"]) return sendJson(res, 403, { ok: false, error: "solo locale" });
    let body = ""; req.on("data", (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on("end", () => {
      try {
        const key = fs.readFileSync("/etc/zcomm/hmac.key", "utf8").trim();
        const ts = Number(req.headers["x-zcomm-ts"]); const sig = String(req.headers["x-zcomm-signature"] || "");
        const exp = crypto.createHmac("sha256", key).update(String(ts) + "." + body).digest("hex");
        if (!/^[0-9a-f]{64}$/.test(sig) || Math.abs(Date.now() / 1000 - ts) > 300 || !crypto.timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(exp, "hex"))) return sendJson(res, 401, { ok: false, error: "firma non valida" });
        const p = JSON.parse(body);
        if (p.type !== "ZMINER_WORK_ROOT" || !/^[0-9a-f]{64}$/.test(p.merkleRoot || "")) return sendJson(res, 400, { ok: false, error: "payload non valido" });
        const prev = ledger.blocks[ledger.blocks.length - 1];
        const last = [...ledger.blocks].reverse().find((b) => b.tx && b.tx.type === "ZMINER_WORK_ROOT");
        if (last && Date.now() - Date.parse(last.timestamp) < 55 * 60 * 1000) return sendJson(res, 429, { ok: false, error: "una radice all'ora al massimo" });
        const height = prev.height + 1; const timestamp = new Date().toISOString();
        const tx = { type: "ZMINER_WORK_ROOT", merkleRoot: p.merkleRoot, head: String(p.head || "").slice(0, 64), fromN: +p.fromN, toN: +p.toN, count: +p.count,
          workPoints: +p.workPoints, jobs: p.jobs || {}, from: +p.from, to: +p.to, rail: "zminer", vm: "ZLang + Solana SPL", note: "prove di lavoro ZDOS Miner: nessun token emesso" };
        const hash = sha256(JSON.stringify({ height, timestamp, prevHash: prev.hash, tx }));
        const block = { height, timestamp, prevHash: prev.hash, tx, hash };
        ledger.blocks.push(block); saveLedger();
        return sendJson(res, 200, { ok: true, block });
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
}).listen(PORT, "127.0.0.1", () => console.log(`vBLOCKCHAIN + vDeFi (xzSOL) ONLINE :${PORT}`));
