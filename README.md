# Fiber LSP SDK for TypeScript

A TypeScript SDK for connecting browser and Node.js apps to Fiber LSP. It handles tenant registration, payment channels, sending and receiving payments, and recovery of interrupted operations.

[Integration guide](docs/integration.md) · [中文接入指南](docs/integration-zh.md) · [Local demo](examples/README.md)

## Install

```sh
npm install fiber-lsp-sdk
```

Node.js apps require Node.js 24 or later.

The SDK in this checkout targets Hosted LSP in [Fiber v0.11.0-rc2](https://github.com/nervosnetwork/fiber/releases/tag/v0.11.0-rc2) for devnet and testnet. Its signer is built from [Kaylahray/fiber `transit/v0.11.0-rc2`](https://github.com/Kaylahray/fiber/tree/transit/v0.11.0-rc2), which is rc2 plus `RootSigner::authorize_hold_invoice` for hold invoices.

## Quick start

Provide your LSP configuration, a trusted CKB chain provider, and callbacks for user confirmation and backend registration. This browser example uses `BrowserStorage` on HTTPS or localhost.

```ts
import { BrowserStorage, fiberlsp } from 'fiber-lsp-sdk';

const storage = new BrowserStorage({ onUnlock: requestStoragePassword });
const lsp = new fiberlsp({ storage, chain, onConfirm: confirmOperation });

const tenant = await lsp.setup({
  fiberLsp: { rpcUrl, nodePublicKey, network },
  registration: { register: registerTenantThroughBackend },
});
const client = lsp.createClient(tenant.tenantId);
console.log(await client.listChannels());
```

Open a channel with `client.openChannel({ wallet })`. Once it is ready, use `client.createInvoice` to receive a payment or `client.payInvoice` to send one.
