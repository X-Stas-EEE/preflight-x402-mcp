#!/usr/bin/env node
// stdio transport: one JSON-RPC message per line. stdout carries the protocol only; notes go to stderr.
import { readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { privateKeyToAccount } from "viem/accounts";
import { makeProxy, TERMS, usd, VERSION } from "../src/proxy.mjs";

const log = (s) => process.stderr.write(`preflight-x402-mcp: ${s}\n`);
const die = (s) => { log(s); process.exit(1); };

/** Never echo what was read: an invalid value may still be a secret. */
function loadSigner(env) {
  let raw = env.PREFLIGHT_PRIVATE_KEY;
  const file = env.PREFLIGHT_PRIVATE_KEY_FILE;
  if (file) {
    try {
      if (process.platform !== "win32" && statSync(file).mode & 0o077) die(`key file must not be readable by others: chmod 600 ${file}`);
      raw = readFileSync(file, "utf8");
    } catch { die(`cannot read key file ${file}`); }
  }
  delete env.PREFLIGHT_PRIVATE_KEY;
  if (!raw?.trim()) return null;
  const hex = raw.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) die("the private key must be 64 hex characters (0x prefix optional)");
  try { return privateKeyToAccount(`0x${hex}`); } catch { return die("the private key is not valid"); }
}

function parseLimit(value = "0.10") {
  if (!/^\d{1,4}(\.\d{1,6})?$/.test(value)) die("PREFLIGHT_MAX_SPEND_USD must be a number of dollars, e.g. 0.10");
  const [whole, frac = ""] = value.split(".");
  return BigInt(whole) * 1000000n + BigInt(frac.padEnd(6, "0"));
}

const signer = loadSigner(process.env);
const maxSpend = parseLimit(process.env.PREFLIGHT_MAX_SPEND_USD);
if (signer && signer.address.toLowerCase() === TERMS.payTo.toLowerCase()) die("this is the recipient's own wallet");
const proxy = makeProxy({ url: "https://preflight.bruev.com/mcp", signer, maxSpend, log });
log(`${VERSION} ready. ${signer ? `wallet ${signer.address}, limit ${usd(maxSpend)} per session` : "no wallet configured: tools are listed but cannot be paid"}`);

const send = (msg) => { if (msg) process.stdout.write(`${JSON.stringify(msg)}\n`); };
let pending = 0, closed = false;
const finish = () => { if (closed && pending === 0) process.stdout.write("", () => process.exit(0)); };
createInterface({ input: process.stdin, crlfDelay: Infinity })
  .on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); }
    pending++;
    proxy.handle(msg).then(send).catch((e) => log(e.message)).finally(() => { pending--; finish(); });
  })
  .on("close", () => { closed = true; finish(); });
