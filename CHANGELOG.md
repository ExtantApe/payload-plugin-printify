# Changelog

## Unreleased

Security release. Upgrade, then follow the steps under [Upgrading to the next release](README.md#upgrading-to-the-next-release) in the README: turn on MongoDB transactions (a replica set, with `transactionOptions` left on), remove host code that writes the Printify fields, give settling staff `update` access on orders, run `syncPrintifyShop` once, cancel any extra Printify orders for one shop order, check each product's Printify link, and keep the new hidden `printify-sends` collection out of tenant scoping and in your backups.

- **Settling needs the orders collection's `update` access for that order,** as well as `access.manage`, which is now called with `{ req, id, data }`. A query passes only when the order matches it; an empty query, or an empty `and` or `or` list at any depth, is a 403. On a multi-tenant host, a store's admins settle only that store's orders. Missing orders answer 404.
- **Printify fields are written only by the plugin.** An order's `fulfillment`, a product's `printify` group and a variant's `printify.variantId` and `printify.productId` keep their stored values on every other write: REST, GraphQL, the admin, the Local API with or without `overrideAccess`, host hooks, version restores and duplicates. The rest of the save goes through. Remove host code that writes these fields.
- **Duplicated orders are marked `copied` and never sent;** settling refuses them (409). Duplicated products and variants start unlinked. To ship the same items again, create a new order.
- **New variant field `printify.productId`,** written by the sync. An order is sent only when every item's variant links its own product's Printify product; otherwise it is marked `failed` with an error naming the fix. Run `syncPrintifyShop` once after upgrading. Two Printify products sharing a catalog variant id now get a variant each.
- **Settling as `sent` checks the Printify order first** and records it only when it carries this order id. Unknown, malformed or already-held ids are refused. If Printify can't be read, it answers 502 and writes nothing.
- **`resend` is off unless the host sets `settle: { resend: true }`.** It waits `settle.resendAfterMinutes` (default 30, at least 10), records an order Printify already has, and sends nothing if Printify's order list can't be read.
- **New `fulfillment.status` value `sending`, and new fields `fulfillment.sendingAt` and `fulfillment.unknownAt`.** Staff can settle a `sending` order after 10 minutes. A signed Printify order event carrying the order id settles an `unknown` or `sending` order.
- **A 409 from Printify that names an order with this order id records that order.** Any other 409 is recorded `unknown`.
- **Sending and settling need MongoDB transactions** (a replica set, with `transactionOptions` left on). Without them a paid order isn't sent and is marked `failed`, and settling answers 500. The plugin logs an error at startup when it can't send. While it can send, order updates made outside a transaction, `disableTransaction: true` included, are refused with a 409; creates still work. Only the MongoDB adapter is accepted.
- **New option `allowUnguardedSends`** (default off) sends and settles without transactions. Read Database transactions in the README before turning it on.
- **New hidden collection `printify-sends`, the send ledger** (rename it with `collections.sends`). The plugin writes it and relies on it to send each order once. Clients can't read it, and Payload refuses every write to it. On MongoDB it needs no migration. Keep it out of tenant scoping and in your backups.
- Tested: 162 tests pass, on a small fake Payload and on a real Payload with the official ecommerce and multi-tenant plugins on an in-memory MongoDB replica set. They cover sending paid orders, settling and who may settle, webhooks, the plugin-only fields, running with and without transactions, the send ledger and two stores on one Payload. Printify is always a fake. Not tested: a live Printify account, GraphQL, the admin UI in a browser, and the Postgres and SQLite adapters.

## 0.2.4 (2026-11-25)

- **Security: the order-recording write no longer leaves `printify: true` on the caller's request.** Payload merges a nested call's `context` into the request it is given and leaves it there. After the plugin recorded a paid order's Printify result, every later write on the same request skipped the plugin's hooks: another paid order on that request was never sent, and a variant price or visibility edit was saved without reaching Printify or the host's `beforePrintifyWrite`. The write now runs on a child request with its own `context`. Reported by Captive Origins (bottle 186, K766).
- Tested: two new real-database tests that fail on the old code (two orders paid one after another on one request, and a price edit after a paid order on the same request), plus a bulk update paying two orders, which passed before the fix too because the two docs happen to overlap. Full suite (81 tests) twice, typecheck, build and leak check.
- Not tested: against a live Printify account.

## 0.2.3 (2026-11-20)

- Syncing no longer overwrites product image alt text written in Payload. An image's alt is set to the product title only when it is empty, on first import and on later syncs. Images are matched by URL, so an image whose URL changes in Printify gets the title again. Titles are imported as before.
- Tested: unit tests for a new image getting the title, a curator's alt surviving a resync (also when the title changes), and an emptied alt being refilled. The same flow on a real in-memory MongoDB. Full suite (78 tests), typecheck and leak check pass.
- Not tested: against a live Printify account, or a store whose `images` rows are shaped differently from the plugin's own.
