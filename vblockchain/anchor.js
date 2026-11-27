function encodeCompactU16(n) {
  const out = [];
  let val = Number(n) >>> 0;
  do {
    let elem = val & 0x7f;
    val >>>= 7;
    if (val > 0) elem |= 0x80;
    out.push(elem);
  } while (val > 0);
  return Buffer.from(out);
}

const http = require("http");
const https = require("https");
const crypto = require("crypto");
const fs = require("fs");

// Carica .env.anchor
const envFile = "/opt/zdos-vblockchain/.env.anchor";
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}

const VCHAIN_URL = process.env.VCHAIN_URL || "http://127.0.0.1:8899/api/vchain/status";
const STATE_FILE = "/opt/zdos-vblockchain/anchor-state.json";
const ZLANG_LOG = process.env.ZLANG_LOG || "/opt/zdos-vblockchain/zlang-anchor.log";
const ZLANG_SNAPSHOT = process.env.ZLANG_SNAPSHOT || "/opt/zdos-vblockchain/vchain_anchor_latest.zlang";
const SOLANA_ENABLED = String(process.env.SOLANA_ENABLED || "false").toLowerCase() === "true";
const SOLANA_RPC = process.env.SOLANA_RPC || "https://api.devnet.solana.com";
const SOLANA_KEYPAIR = process.env.SOLANA_KEYPAIR || "/root/.config/solana/id.json";
const FORCE = process.argv.includes("--force");

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Encode(buf) {
  let digits = [0];
  for (let i = 0; i < buf.length; i++) {
    let carry = buf[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let res = "";
  for (let i = 0; buf[i] === 0 && i < buf.length - 1; i++) res += "1";
  for (let i = digits.length - 1; i >= 0; i--) res += B58[digits[i]];
  return res;
}

function base58Decode(str) {
  let bytes = [0];
  for (let i = 0; i < str.length; i++) {
    const val = B58.indexOf(str[i]);
    if (val < 0) throw new Error("Invalid base58 char");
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
  return Buffer.from(bytes.reverse());
}

function reqJson(urlStr, method = "GET", bodyObj = null) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === "https:" ? https : http;
    const payload = bodyObj ? JSON.stringify(bodyObj) : null;
    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        method,
        timeout: 8000,
        headers: payload
          ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
          : {}
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error(`Invalid JSON from ${urlStr}: ${data.slice(0, 120)}`));
          }
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("Request timeout")); });
    if (payload) req.write(payload);
    req.end();
  });
}

async function anchorToSolanaMemo(memoText) {
  if (!fs.existsSync(SOLANA_KEYPAIR)) {
    throw new Error(`Keypair non trovato in ${SOLANA_KEYPAIR}`);
  }
  const secretArr = JSON.parse(fs.readFileSync(SOLANA_KEYPAIR, "utf8"));
  const secretBytes = Buffer.from(secretArr);
  const seed = secretBytes.subarray(0, 32);
  const pubkey = secretBytes.subarray(32, 64);

  // Costruisce PrivateKey Ed25519 PKCS#8 DER nativa in Node.js
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const privKeyObj = crypto.createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, seed]),
    format: "der",
    type: "pkcs8"
  });

  const bhRes = await reqJson(SOLANA_RPC, "POST", {
    jsonrpc: "2.0",
    id: 1,
    method: "getLatestBlockhash",
    params: [{ commitment: "finalized" }]
  });
  const blockhash = bhRes?.result?.value?.blockhash;
  if (!blockhash) throw new Error("Impossibile recuperare blockhash Solana");

  const memoProgId = base58Decode("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
  const memoData = Buffer.from(memoText, "utf8");

  // Compila messaggio Legacy Solana (1 signer, 0 readonly signed, 1 readonly unsigned)
  const header = Buffer.from([1, 0, 1]);
  const numKeys = Buffer.from([2]);
  const recentBh = base58Decode(blockhash);
  const numIx = Buffer.from([1]);
  const progIdx = Buffer.from([1]);
  const ixAccCount = encodeCompactU16(1);
  const ixAccIdx = Buffer.from([0]);
  const dataLen = encodeCompactU16(memoData.length);

  const message = Buffer.concat([
    header,
    numKeys,
    pubkey,
    memoProgId,
    recentBh,
    numIx,
    progIdx,
    ixAccCount,
    ixAccIdx,
    dataLen,
    memoData
  ]);

  const signature = crypto.sign(null, message, privKeyObj);
  const rawTx = Buffer.concat([encodeCompactU16(1), signature, message]).toString("base64");

  const sendRes = await reqJson(SOLANA_RPC, "POST", {
    jsonrpc: "2.0",
    id: 2,
    method: "sendTransaction",
    params: [rawTx, { encoding: "base64", preflightCommitment: "confirmed" }]
  });
  if (sendRes.error) throw new Error(JSON.stringify(sendRes.error));
  return sendRes.result;
}

(async () => {
  const status = await reqJson(VCHAIN_URL);
  if (!status.ok || !status.headHash) {
    throw new Error("Stato vBLOCKCHAIN non valido");
  }

  let prev = { height: -1, headHash: "", receiptHash: "0".repeat(64) };
  if (fs.existsSync(STATE_FILE)) {
    try { prev = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); } catch {}
  }

  if (!FORCE && prev.height === status.height && prev.headHash === status.headHash) {
    console.log(`[SKIP] Nessun nuovo blocco (height #${status.height}, headHash invariato).`);
    return;
  }

  const ts = new Date().toISOString();
  const memoPayload = `ZDOS:VCHAIN|chain=${status.chainId}|h=${status.height}|head=${status.headHash}|ts=${ts}`;
  const receiptHash = crypto
    .createHash("sha256")
    .update(`${prev.receiptHash}:${memoPayload}`)
    .digest("hex");

  let solanaSig = null;
  if (SOLANA_ENABLED) {
    try {
      solanaSig = await anchorToSolanaMemo(memoPayload);
    } catch (err) {
      solanaSig = `ERR:${err.message}`;
    }
  }

  const logEntry = {
    ts,
    chainId: status.chainId,
    native: status.native?.symbol || "xzSOL",
    height: status.height,
    headHash: status.headHash,
    prevReceiptHash: prev.receiptHash,
    receiptHash,
    solanaSig
  };

  fs.appendFileSync(ZLANG_LOG, JSON.stringify(logEntry) + "\n");

  const zlangModule = `// Auto-generated ZDOS vBLOCKCHAIN Anchor Receipt (ZLang / ZLB2)
module vchain_anchor_state {
  const CHAIN_ID: str = "${status.chainId}";
  const NATIVE_ASSET: str = "${status.native?.symbol || "xzSOL"}";
  const BLOCK_HEIGHT: u64 = ${status.height};
  const HEAD_HASH: str = "${status.headHash}";
  const RECEIPT_HASH: str = "${receiptHash}";
  const ANCHORED_AT: str = "${ts}";
  const SOLANA_TX: str = "${solanaSig || "LOCAL_ZLANG_ONLY"}";

  fn verify_anchor() -> str {
    return HEAD_HASH;
  }
}
`;
  fs.writeFileSync(ZLANG_SNAPSHOT, zlangModule);
  fs.writeFileSync(
    STATE_FILE,
    JSON.stringify({ height: status.height, headHash: status.headHash, receiptHash, ts, solanaSig }, null, 2)
  );

  console.log(`[ANCHORED] height=#${status.height} | head=${status.headHash.slice(0, 16)}... | receipt=${receiptHash.slice(0, 16)}... | solana=${solanaSig || "disabled"}`);
})();
