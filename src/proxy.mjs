// The MCP server itself: forwards to the Preflight /mcp endpoint and, when asked for payment,
// checks the terms against fixed values and signs with the user's own key.
// Nothing the remote server says can raise a limit or change who gets paid.
import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";

export const VERSION = "0.1.2";

/** What this package agrees to sign. Amounts are atomic USDC (6 decimals). */
export const TERMS = Object.freeze({
  network: "eip155:8453", // Base mainnet
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC
  payTo: "0x4aBF674f87ac715C924D11968c2b76cD74578d99", // Preflight
  maxPerCall: 10000n, // $0.01, the most expensive check
  maxTimeoutSeconds: 600, // longest a signed authorization may stay valid
});

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
export const usd = (atomic) => `$${(Number(atomic) / 1e6).toFixed(3)}`;
const errorResult = (text) => ({ content: [{ type: "text", text }], isError: true });

/** The one acceptable offer in a PaymentRequired, or a reason to refuse. */
export function pickOffer(required, terms = TERMS) {
  if (required?.x402Version !== 2 || !Array.isArray(required.accepts)) return { reason: "unexpected payment format" };
  const offer = required.accepts.find((a) => a?.scheme === "exact" && a.network === terms.network);
  if (!offer) return { reason: `no 'exact' offer on ${terms.network}` };
  if (!same(offer.asset, terms.asset)) return { reason: "unexpected token" };
  if (!same(offer.payTo, terms.payTo)) return { reason: "unexpected recipient" };
  // any other transfer method signs a different, possibly wider, permission
  if (![undefined, "eip3009"].includes(offer.extra?.assetTransferMethod)) return { reason: "unexpected transfer method" };
  if (!/^[0-9]{1,18}$/.test(String(offer.amount))) return { reason: "unreadable amount" };
  const amount = BigInt(offer.amount);
  if (amount <= 0n || amount > terms.maxPerCall) return { reason: `price ${usd(amount)} is above the ${usd(terms.maxPerCall)} per-call limit` };
  if (!(offer.maxTimeoutSeconds > 0 && offer.maxTimeoutSeconds <= terms.maxTimeoutSeconds)) return { reason: "payment validity window is too long" };
  return { offer, amount };
}

/**
 * @param {{ url: string, signer?: object|null, maxSpend: bigint, terms?: object,
 *           fetchImpl?: typeof fetch, log?: (s: string) => void }} cfg
 * @returns {{ handle: (msg: any) => Promise<object|null>, spent: () => bigint }}
 */
export function makeProxy({ url, signer = null, maxSpend, terms = TERMS, fetchImpl = fetch, log = () => {} }) {
  let spent = 0n; // every signed authorization counts, whether or not it was settled
  let nextId = 0;
  const client = new x402Client();
  if (signer) client.register(terms.network, new ExactEvmScheme(signer));

  async function remote(method, params) {
    const res = await fetchImpl(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(90000),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": `preflight-x402-mcp/${VERSION}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
    });
    const msg = await res.json().catch(() => null);
    if (msg?.result) return msg.result;
    throw new Error(msg?.error?.message ?? (msg?.message || `Preflight answered HTTP ${res.status}`));
  }

  async function callTool(params) {
    const request = { name: params.name, arguments: params.arguments ?? {} };
    const first = await remote("tools/call", request);
    const required = first.structuredContent;
    if (!first.isError || !Array.isArray(required?.accepts)) return first;

    const { offer, amount, reason } = pickOffer(required, terms);
    if (reason) return errorResult(`Not paid: refused to sign (${reason}). Nothing was charged.`);
    if (!signer) {
      return errorResult(`Not paid: no wallet configured. This check costs ${usd(amount)} USDC on Base. Set PREFLIGHT_PRIVATE_KEY_FILE (or PREFLIGHT_PRIVATE_KEY) to a dedicated wallet holding a small amount of USDC.`);
    }
    // reserve before the first await, so parallel calls cannot overshoot together
    if (spent + amount > maxSpend) {
      return errorResult(`Not paid: spending limit reached (${usd(spent)} signed of ${usd(maxSpend)}). Raise PREFLIGHT_MAX_SPEND_USD and restart to allow more.`);
    }
    spent += amount;
    let payment;
    try {
      payment = await client.createPaymentPayload({ ...required, accepts: [offer] });
    } catch {
      spent -= amount; // nothing was signed or sent
      return errorResult("Not paid: the payment could not be signed. Nothing was charged.");
    }

    let paid;
    try {
      paid = await remote("tools/call", { ...request, _meta: { "x402/payment": payment } });
    } catch (e) {
      log(`payment of ${usd(amount)} sent, outcome unknown: ${e.message}`);
      return errorResult(`A payment of ${usd(amount)} was sent but no answer arrived (${e.message}). Check your wallet before repeating the call.`);
    }
    const receipt = paid._meta?.["x402/payment-response"];
    const tx = receipt?.success && /^0x[0-9a-fA-F]{64}$/.test(receipt.transaction) ? receipt.transaction : null;
    const note = tx
      ? `Paid ${usd(amount)} USDC (https://basescan.org/tx/${tx}).`
      : `No settlement receipt for this call (${usd(amount)} still counts against the limit).`;
    log(`${request.name}: ${note}`);
    return { ...paid, content: [...(paid.content ?? []), { type: "text", text: `${note} Signed this session: ${usd(spent)} of ${usd(maxSpend)}.` }] };
  }

  async function handle(msg) {
    const reply = (body) => ({ jsonrpc: "2.0", id: msg?.id ?? null, ...body });
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0") {
      return reply({ error: { code: -32600, message: "expected one JSON-RPC 2.0 message" } });
    }
    if (msg.id === undefined || typeof msg.method !== "string") return null; // notification, or a response
    const params = msg.params ?? {};
    try {
      if (msg.method === "initialize") {
        return reply({ result: {
          protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "preflight-x402-mcp", title: "Preflight", version: VERSION },
          instructions: `Passive pre-payment checks of URLs, hosts, x402 sellers, domains, npm and PyPI packages, API specs and JSON. Each call is paid in USDC on Base from the user's wallet, up to ${usd(maxSpend)} per session. Arguments are sent to the Preflight service.`,
        } });
      }
      if (msg.method === "ping") return reply({ result: {} });
      if (msg.method === "tools/list") return reply({ result: await remote("tools/list", {}) });
      if (msg.method === "tools/call") return reply({ result: await callTool(params) });
      return reply({ error: { code: -32601, message: "method not supported" } });
    } catch (e) {
      if (msg.method === "tools/call") return reply({ result: errorResult(`The check could not be run: ${e.message}`) });
      return reply({ error: { code: -32603, message: e.message } });
    }
  }

  return { handle, spent: () => spent };
}
