import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { makeProxy, pickOffer, TERMS } from "../src/proxy.mjs";

const signer = privateKeyToAccount(generatePrivateKey()); // throwaway, never funded
const offer = (over = {}) => ({
  scheme: "exact", network: TERMS.network, asset: TERMS.asset, payTo: TERMS.payTo,
  amount: "2000", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" }, ...over,
});
const required = (over) => ({ x402Version: 2, resource: { url: "https://preflight.bruev.com/v1/check/tls" }, accepts: [offer(over)] });

/** Stands in for the service: asks for payment, then delivers with a receipt. */
function fakeService({ terms = required(), failPaid = false } = {}) {
  const seen = [];
  const fetchImpl = async (_url, init) => {
    const msg = JSON.parse(init.body);
    seen.push(msg);
    const answer = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    if (msg.method === "tools/list") return answer({ tools: [{ name: "check_tls", inputSchema: { type: "object" } }] });
    if (!msg.params._meta) return answer({ isError: true, structuredContent: terms, content: [{ type: "text", text: "pay" }] });
    if (failPaid) throw new Error("connection reset");
    return answer({
      structuredContent: { verdict: "pass" }, content: [{ type: "text", text: "{}" }],
      _meta: { "x402/payment-response": { success: true, transaction: `0x${"ab".repeat(32)}` } },
    });
  };
  return { fetchImpl, seen, payments: () => seen.filter((m) => m.params?._meta) };
}
const make = (service, over = {}) => makeProxy({ url: "http://test.invalid/mcp", signer, maxSpend: 100000n, fetchImpl: service.fetchImpl, ...over });
const call = (proxy, id = 1) => proxy.handle({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "check_tls", arguments: { host: "example.com" } } });
const text = (res) => res.result.content.map((c) => c.text).join(" ");

test("pays once with a valid EIP-3009 signature for exactly the offered terms", async () => {
  const service = fakeService();
  const proxy = make(service);
  const res = await call(proxy);
  assert.equal(res.result.structuredContent.verdict, "pass");
  assert.match(text(res), /Paid \$0\.002 USDC/);
  assert.equal(proxy.spent(), 2000n);
  assert.equal(service.payments().length, 1);
  const { signature, authorization } = service.payments()[0].params._meta["x402/payment"].payload;
  assert.equal(authorization.to, TERMS.payTo);
  assert.equal(authorization.value, "2000");
  assert.ok(await verifyTypedData({
    address: signer.address, signature,
    domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: TERMS.asset },
    types: { TransferWithAuthorization: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
    primaryType: "TransferWithAuthorization",
    message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
  }));
});

test("refuses any change of recipient, token, network, price, method or validity", async () => {
  const bad = [
    { payTo: "0x000000000000000000000000000000000000dEaD" }, { asset: "0x000000000000000000000000000000000000dEaD" },
    { network: "eip155:1" }, { scheme: "upto" }, { amount: "10001" }, { amount: "0" }, { amount: "-5" }, { amount: "1e9" },
    { maxTimeoutSeconds: 86400 }, { maxTimeoutSeconds: undefined }, { extra: { name: "USD Coin", version: "2", assetTransferMethod: "permit2" } },
  ];
  for (const over of bad) {
    const service = fakeService({ terms: required(over) });
    const proxy = make(service);
    const res = await call(proxy);
    assert.equal(res.result.isError, true, JSON.stringify(over));
    assert.match(text(res), /refused to sign/);
    assert.equal(service.payments().length, 0);
    assert.equal(proxy.spent(), 0n);
  }
  assert.ok(pickOffer(required({ amount: "10000" })).offer);
});

test("parallel calls cannot exceed the session limit", async () => {
  const service = fakeService();
  const proxy = make(service, { maxSpend: 5000n });
  const results = await Promise.all([1, 2, 3, 4, 5].map((i) => call(proxy, i)));
  assert.equal(service.payments().length, 2);
  assert.equal(proxy.spent(), 4000n);
  assert.equal(results.filter((r) => /spending limit reached/.test(text(r))).length, 3);
});

test("a lost answer keeps the amount reserved and is not retried", async () => {
  const service = fakeService({ failPaid: true });
  const proxy = make(service);
  const res = await call(proxy);
  assert.match(text(res), /was sent but no answer/);
  assert.equal(service.payments().length, 1);
  assert.equal(proxy.spent(), 2000n);
});

test("without a wallet: states the price and signs nothing", async () => {
  const service = fakeService();
  const res = await call(make(service, { signer: null }));
  assert.match(text(res), /no wallet configured.*\$0\.002/);
  assert.equal(service.payments().length, 0);
});

const run = (env, input) => new Promise((resolve) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../bin/cli.mjs", import.meta.url))], { env: { PATH: process.env.PATH, ...env } });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  child.on("close", (code) => resolve({ code, out, err }));
  child.stdin.end(input);
});

test("stdio: only protocol on stdout, and a bad key is never echoed", async () => {
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } };
  const ok = await run({}, `${JSON.stringify(init)}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\nnot json\n`);
  const lines = ok.out.trim().split("\n").map(JSON.parse);
  assert.equal(lines.length, 2);
  assert.equal(lines.find((l) => l.id === 1).result.protocolVersion, "2025-06-18");
  assert.equal(lines.find((l) => l.id === null).error.code, -32700);
  const secret = "correct horse battery staple";
  const bad = await run({ PREFLIGHT_PRIVATE_KEY: secret }, "");
  assert.equal(bad.code, 1);
  assert.ok(!(bad.out + bad.err).includes("horse"));
});
