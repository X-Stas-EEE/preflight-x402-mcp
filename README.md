# preflight-x402-mcp

[![mcptry](https://mcptry.com/badge/com.bruev/preflight)](https://mcptry.com/servers/com.bruev/preflight)

A local MCP server that gives your AI agent the [Preflight](https://preflight.bruev.com) checks and pays for each call with [x402](https://x402.org) from your own wallet, within limits you set.

| Tool | What it does | Price (USDC) |
|---|---|---|
| `check_seller` | Before paying an unfamiliar x402 endpoint: proceed, caution, do_not_pay or not_x402 | $0.01 |
| `check_package` | Before installing an npm or PyPI package: does it exist, reported malware, known vulnerabilities and fixed versions, age, look-alike name, install scripts. Never downloads the package | $0.003 |
| `check_x402` | Inspects an HTTP 402 challenge, never pays it | $0.005 |
| `check_openapi` | Validates an OpenAPI document and lists declared prices | $0.005 |
| `validate_json` | Validates JSON against a JSON Schema | $0.003 |
| `check_http` | Status, redirects, timing, security headers | $0.002 |
| `check_tls` | Certificate expiry, chain, protocol, name match | $0.002 |
| `check_domain` | One verdict on a domain: DNS, registration age, mail records, throwaway mail | $0.002 |
| `domain_info` | WHOIS and DNS facts as plain data: registrar, dates, age, DNS records, certificate | $0.005 |

The list comes from the service, so new checks appear without updating this package.

## Setup

Requires Node.js 20 or newer.

1. **Create a new wallet just for this** and put a small amount of USDC **on Base** into it, for example $1. No ETH is needed for gas. Never use your main wallet.
2. Save its private key to a file only you can read:
   ```sh
   chmod 600 /path/to/preflight.key
   ```
3. Add the server to your MCP client (Claude Desktop, Cursor and others use this format):
   ```json
   {
     "mcpServers": {
       "preflight": {
         "command": "npx",
         "args": ["-y", "preflight-x402-mcp@0.1.2"],
         "env": {
           "PREFLIGHT_PRIVATE_KEY_FILE": "/path/to/preflight.key",
           "PREFLIGHT_MAX_SPEND_USD": "0.10"
         }
       }
     }
   }
   ```

`PREFLIGHT_PRIVATE_KEY` (the key itself) also works, but a key in a config file is easier to leak. Without a key the tools are listed, and calling one only tells you the price.

## What it will and will not sign

A payment is signed only if all of these hold. They are fixed in the code, not taken from the server:

- network Base (`eip155:8453`), token USDC, scheme `exact` (EIP-3009: one transfer, no open-ended approval);
- recipient `0x4aBF674f87ac715C924D11968c2b76cD74578d99` (Preflight);
- at most $0.01 per call, authorization valid for at most 10 minutes;
- the total stays within `PREFLIGHT_MAX_SPEND_USD` (default $0.10).

Limits of the limit:

- it is **per session**: restarting the server resets it. The balance of the dedicated wallet is the hard cap;
- every signed payment counts, even if the check then failed and nothing was charged;
- your agent decides when to call a tool. Keep your MCP client's tool confirmation on if you want to approve each payment.

If no answer arrives after a payment was sent, the server says so and does not retry.

## Privacy

Tool arguments (URLs, host names, domains, package names, JSON documents) are sent to preflight.bruev.com. Do not send secrets. See [privacy](https://preflight.bruev.com/privacy) and [terms](https://preflight.bruev.com/terms).

## License

MIT
