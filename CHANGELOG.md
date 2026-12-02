# Changelog

## Unreleased

Breaking for hosts that push prices or visibility: set `access.manage` before upgrading (see below).

### Breaking

- **With no `access.manage`, price and visibility pushes now get a 403.** Before, a variant price edit or a publish or unpublish went to Printify with no check. Now it is refused, and nothing changes, unless `access.manage` answers exactly `true`. Hosts that set `pushPrices` or `pushVisibility` must set `access.manage`. A host whose `access.manage` was written only for settling must now also answer for `'price'` and `'visibility'`. Edits that push nothing, and the plugin's own writes (the sync, webhooks and sending a paid order), don't ask.

### Changed

- **`access.manage` now gates every path a person can reach that changes Printify,** not only settling. It is called with `{ req, user, action, id, doc, data, site }` before the plugin reads Printify or writes anything, for `action` `'settle'`, `'price'` (a variant price edit pushed to Printify) and `'visibility'` (a publish or unpublish pushed to Printify). Only an answer of exactly `true` allows it. A missing callback, an error, a rejected promise, a query or any other value is a 403 and changes nothing. `site` is what `tenant.resolve` answers, or null. Settling had this check already, now with `user`, `action` and `site` added to its arguments.

### Added

- **New option `refuseLockedWrites`** (default off). When on, an update that carries a different value for a plugin-only field (an order's `fulfillment`, a product's or variant's `printify` link) is refused with a 409 and nothing is saved, instead of the value being dropped. Writes that leave the fields out or send them as stored go through. Version restores that would change them are refused. Creates and duplicates are not refused. Off, nothing changes: the stored values are kept and the rest of the save goes through.

- Tested: 181 tests pass (19 new). Refusals for no callback, `false`, a query, the string `true`, `1`, an object, `undefined`, a thrown error and a rejected promise, for price, visibility and settle, each checking that Printify was not reached and nothing was written; the allowed cases; the arguments `user`, `action`, `doc` and `site`; a site that doesn't resolve; and the same refusals through REST on a real Payload with an in-memory MongoDB replica set. `refuseLockedWrites` on, off, partial and equal writes, and creates. Typecheck clean.
- Not tested: a live Printify account, GraphQL, the admin UI in a browser, `refuseLockedWrites` through REST on a real database (field access drops those values before the hook sees them there), and the Postgres and SQLite adapters.

## 0.3.0 (2026-11-28)

Security release. Upgrade, then follow the steps under [Upgrading to 0.3.0](README.md#upgrading-to-030) in the README: turn on MongoDB transactions (a replica set, with `transactionOptions` left on), remove host code that writes the Printify fields, give settling staff `update` access on orders, run `syncPrintifyShop` once, cancel any extra Printify orders for one shop order, check each product's Printify link, and keep the new hidden `printify-sends` collection out of tenant scoping and in your backups.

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
