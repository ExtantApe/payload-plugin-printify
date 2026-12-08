# Test audit

Newest first.

## 2026-12-08: bulk siblings stay apart

Suite: 277 tests in 7 files (3 new, all in `real-db.test.ts`). Payload runs a bulk update's records in parallel on one request, so anything the plugin left on that request for one record would reach the others. The code already gives each nested write of a result its own child request (`childReq` in `record()`), and its push and bulk marks are kept per request and record outside `req.context`. These tests prove it with one order held open by a host hook while the other runs to the end. Each runs inside a local copy of the Whitehat context leak check (`test/context-leak.ts`), which compares the caller's `req.context` before and after.

| Promise | Tests |
| --- | --- |
| Each order in a staff bulk edit runs its own submit and gets its own recorded result, with its own Printify id and ledger record, while another order of the same edit is held before its submit | `real-db.test.ts` "sends and records the other order while one is held before its submit, then the held one, each once with its own Printify id" |
| The same while the held order is inside the plugin's own write of its result, with the plugin's mark for that write live | `real-db.test.ts` "still submits and records the other order while one is held inside the plugin’s own write of its result" |
| A Printify result in the bulk data reaches neither order | Both tests above (`pf-forged` in the data, absent from both orders) |
| Nothing leaks through `req.context` | Both tests above (the leak check passes) |
| An account that may not update orders is refused, and nothing is written or sent | `real-db.test.ts` "refuses the same bulk edit from an account that may not update orders, writing and sending nothing" (a customer and an editor, 403, both orders and the ledger unchanged, no Printify call) |

Both hold tests fail when `record()` writes on the caller's request instead of a child one (checked by hand, then put back).

### Gaps skipped

- Bulk price and visibility edits: they are refused as a whole before any record runs (see 2026-12-03), so there is no sibling to hold.
- The admin's Edit many in a browser, and GraphQL, as before.

## 2026-12-03: bulk price and visibility edits are refused

Suite: 253 tests in 7 files. Fifteen are new since the entry below: seven on the real database, seven on the fake Payload in the new `test/bulk.test.ts`, one in `plugin.test.ts` in place of the four warning tests, which went with the warning. Each real-database refusal test uses two records and checks the answer's status, its exact message, that both records are stored exactly as before (the whole record, compared with a copy read first), and that the fake Printify received no request of any kind.

| Promise | Tests |
| --- | --- |
| A bulk price edit over REST is refused with a 400 and the fixed message, and nothing is saved or sent | `real-db.test.ts` "refuses a bulk price edit over REST with a 400, by query, by a list of ids as Edit many sends, and as a draft, changing neither variant and sending nothing" |
| The same through the Local API, with `overrideAccess: false` and with its default | `real-db.test.ts` "refuses a bulk price edit through the Local API, with overrideAccess false and with its default, changing neither variant and sending nothing" |
| A bulk unpublish and a bulk publish over REST are refused the same way | `real-db.test.ts` "refuses a bulk unpublish and a bulk publish over REST with a 400, changing neither product and sending nothing" |
| A bulk unpublish through the Local API, both ways | `real-db.test.ts` "refuses a bulk unpublish through the Local API, with overrideAccess false and with its default, changing neither product and sending nothing" |
| A record the first check could not see is refused on its own, unsaved and unsent | `real-db.test.ts` "refuses a record on its own, unsaved and unsent, when the check before the bulk update could not see it" (an editor who may update a draft variant and can't read it; the Local API and REST) |
| A bulk edit that changes neither a price nor what is published goes through | `real-db.test.ts` "lets a bulk edit through that changes neither a price nor what is published, and sends nothing" (a variant's own price; two published products renamed and saved as published) |
| An edit of one record still pushes | `real-db.test.ts` "still pushes an edit of one variant and an unpublish of one product" |
| The check reads as the caller unless `overrideAccess` is exactly `true` | `bulk.test.ts` "reads as the caller unless overrideAccess is exactly true" |
| What the check asks the database, for prices and for each direction of visibility | `bulk.test.ts` "refuses a bulk price edit when a matched variant is linked to Printify at another price, before anything else runs"; "refuses a bulk unpublish and a bulk publish when a matched product is linked to Printify in the other state" |
| A bulk update that sets no price or status passes without a query, and a draft save doesn't count as an unpublish | `bulk.test.ts` "lets a bulk update through without a query when what it sets can’t push" |
| The update runs on its own copy of the request, and only that copy refuses a record's push | `bulk.test.ts` "lets a bulk update through when no matched record would push, and refuses a record of it that would after all" |
| Edits of one record, other operations, the plugin's own writes and hosts with the push off are left alone | `bulk.test.ts` "leaves alone an edit of one record, other operations, the plugin’s own writes, and hosts with the push or the plugin off" |
| `allowUnguardedSends` turns the refusal off only when exactly `true` | `bulk.test.ts` "is off under allowUnguardedSends only when it is exactly true" |
| No warning at start about bulk updates | `plugin.test.ts` "logs no warning about bulk updates, which are refused when they would push" |

The seven real-database tests and the `bulk.test.ts` refusals fail on the code before this change, which ran the update.

### Tests changed

- The bulk tests from the entry below (a kept record's messages, the adapter setting, two prices sent by one bulk update) now run with `allowUnguardedSends` on, the one case where a bulk update that pushes still runs. Their names say so. They still cover the messages and the code that notes a bulk update's transaction, which stay.
- The four tests of the warning at start are removed with the warning and the `warnings.bulkTransaction` option.

### Gaps skipped

- The admin's Edit many, Publish many and Unpublish many in a browser. The tests send the same REST requests: a `PATCH` with a list of ids, with and without `draft=true`.
- A bulk edit of variants that aren't linked to Printify, on a real database. The stores here have no such variants; the query that leaves them out is checked on the fake Payload.
- A record that changes between the check and the update. The editor test reaches the same second check by another road.
- A bulk update with `trash`, or on a collection with a status per locale: passed through to the query, not run.
- GraphQL, as before.

## 2026-12-03: what a refused push says, and the bulk update warning

Suite: 242 tests in 6 files (13 new). The fake Printify can now answer a product write, a publish or an unpublish with a response of the test's choosing, so a test can have Printify refuse with a 4xx as well as fail the connection. The bulk tests sort their update by price so the order the records are saved in is fixed. Real-database tests use the in-memory MongoDB replica set.

| Promise | Tests |
| --- | --- |
| In a bulk update that Payload runs as one transaction, a record whose price Printify refused is kept, and its error says it was saved and that Printify still holds the old price | `real-db.test.ts` "says the price was saved and Printify still holds the old one, where the bulk update keeps the record" (a 422 for one of two variants, the exact message, both prices stored, the old price at Printify; then one edit refused the same way is a 502 with `Price not changed`, rolled back) |
| The same record, when the write got no clear answer, is told to check Printify | `real-db.test.ts` "says Printify did not confirm, where the bulk update keeps the record and the write got no clear answer" (a network failure during the write, the exact message) |
| Where each record has its own transaction, the refused record is rolled back and the old wording stays | `real-db.test.ts` "says the price was not changed, where the adapter rolls that record back on its own" (`bulkOperationsSingleTransaction: true`, the exact message, the old price on both sides) |
| A bulk publish or unpublish has the same gap and the same messages | `real-db.test.ts` "keeps an unpublish Printify refused in a bulk update that is one transaction, and says it was saved and Printify still holds the old visibility" (two products, both drafts in Payload, the exact message); "rolls back an unpublish Printify refused where the adapter gives each record its own transaction, and says it was not changed" (the refused product still published) |
| A single publish or unpublish Printify refuses keeps the old wording and is rolled back | `real-db.test.ts` "says the visibility was not changed when Printify refuses a single unpublish, and keeps the product published" (REST, 502) |
| An error that isn't Printify's answer never reaches the caller, and is logged | `real-db.test.ts` "answers fixed text when a push fails with an error that isn’t Printify’s answer, and logs the error" (REST, a price edit and an unpublish, an error naming a made-up internal address, 502, fixed text, the address absent from both bodies, both errors in the log, nothing changed); `client-webhook.test.ts` "never quotes an answer it could not read: fixed text to the caller, the error to the log" (an HTML page with a 200) |
| The plugin warns at start when pushes are on and a bulk update saves its records together | `plugin.test.ts` "warns when prices or visibility are pushed and a bulk update saves its records together" |
| The warning is quiet with the adapter setting, and with the opt-out | `plugin.test.ts` "stays quiet when the adapter gives each record its own transaction"; "stays quiet when the host turned the warning off, and only then" (`warnings: {}` and `bulkTransaction: true` still warn); "stays quiet when nothing is pushed, the plugin is off, or pushes can’t run after the save" |

Seven of the new tests fail on the code before this change. Three pin a kept record's message, where the old code read `Price not changed` and `Visibility not changed`. Two pin the fixed text, where the internal address or the parser's message came back. Two are warning tests. The other six pass on the old code too: they pin wording that stays, quiet cases of a warning that didn't exist, and the adapter behavior found while testing.

### Gaps added

- With `bulkOperationsSingleTransaction: true`, a record saved earlier in the same bulk update than the first refused one loses its save, though Printify took its change and Payload lists it as updated. Payload 3.92.1 opens a record's own transaction only after the first failure. `real-db.test.ts` "also rolls back a record saved earlier in the same bulk update, whose price Printify already took, even with a transaction for each record" pins it, so a change in Payload shows up. The earlier test for that adapter setting passed because its refused record was saved first; its name now says so. The README lists the gap, and this change leaves it unfixed.

### Gaps skipped

- The `=== true` form for `allowUnguardedSends` in the plugin's setup: the option is normalized when the plugin starts, so nothing behaves differently, and the existing tests for it still pass.
- A bulk update on a transaction its caller opened and later rolls back: the message says the record was saved. The plugin can't see the caller's roll-back.
- A bulk update that runs another bulk update inside it on the same transaction: counted in the code, checked by reading only.
- The warning on a real Payload start: the real-database stores start with pushes off, and the unit tests call the plugin's `onInit` directly.
- GraphQL and the admin UI in a browser, as before.

## 2026-12-02: pushes after the save, and visibility changes that overlap

Suite: 229 tests in 6 files (17 new). The fake Printify can now hold a publish or unpublish before it answers, as it could a product write. `test/tx.ts` gained `saveVariant` and `saveProduct`, which run a hook pair the way Payload does: beforeChange, a step where Payload's checks and save would be, then afterChange. Real-database tests use the in-memory MongoDB replica set and go through REST unless noted. Each checks the answer, what is stored and what the fake Printify received.

| Promise | Tests |
| --- | --- |
| A price edit Payload refuses for another field sends nothing | `real-db.test.ts` "sends nothing for a price edit whose save Payload refuses for another field" (400, no calls, price unchanged on both sides, then the clean edit goes through); `plugin.test.ts` "sends nothing before the save inside a transaction, and nothing at all when Payload refuses the save" |
| A publish Payload refuses sends nothing | `real-db.test.ts` "sends nothing for a publish whose save Payload refuses" (empty title, 400, no calls, still a draft); `plugin.test.ts` "takes the product and sends nothing before the save, and nothing at all when Payload refuses the save" |
| A refusal by Printify after the save rolls the save back | `real-db.test.ts` "rolls the save back when Printify refuses a price or an unpublish after Payload saved it" (a locked product for both, and a failed price write: 409, 409 and 502, the price, the product's from price and the status unchanged) |
| An unpublish during an open price edit is a 409 and sends nothing, and so is a price edit during an open unpublish | `real-db.test.ts` "refuses an unpublish while a price edit of the product is open, and a price edit while an unpublish is open, sending nothing for either" (each first request held at Printify with its transaction open) |
| Of two unpublishes at once, one is saved and sent and the other is a 409 or finds nothing to do; never a 500 | `real-db.test.ts` "answers 200 and 409 to two unpublishes of one product at once, and sends one" (three rounds, the first held at Printify); "never answers 500 to two unpublishes sent together with nothing held, and sends one" (six rounds); `plugin.test.ts` "refuses with a 409, before reading Printify, when another save holds the product" |
| `allowUnguardedSends` counts only when exactly `true` | `real-db.test.ts` "refuses a pushed price edit when allowUnguardedSends is anything but exactly true" (a database without transactions, four near-true values, 409, no calls, price unchanged); `plugin.test.ts` "refuses outside a transaction unless allowUnguardedSends is exactly true" |
| A `beforePrintifyWrite` refusal answers with a fixed message and logs the host's words | `real-db.test.ts` "answers a refusal by the host’s beforePrintifyWrite with a fixed message, and keeps its words in the server log" (price and unpublish, 403, the thrown text absent from both answers and present in the log, no calls, nothing changed); `plugin.test.ts` "refuses the edit when the guard blocks it…" and "refuses the change when the guard blocks it…" |
| Without a transaction a visibility push still goes out, before the save | `real-db.test.ts` "still pushes an unpublish and a publish before the save, as it did, when there is no transaction to hold"; `plugin.test.ts` "pushes before the save, taking nothing, when the request has no transaction" |
| The price sent is the one saved; a push left waiting by a refused save is not sent by a later save | `plugin.test.ts` "sends the price that was saved when a later hook changed it, and nothing when it was put back"; the two "…nothing at all when Payload refuses the save" tests |
| In a bulk update, a record whose push Printify refuses is rolled back alone when each record has its own transaction | `real-db.test.ts` "rolls back that record alone when the adapter gives each record its own transaction" (a third store with `bulkOperationsSingleTransaction: true`, Local API) |

Seven of the nine new real-database tests outside the bulk group fail on the code before this change: the refused price edit and the refused publish had each sent two calls, the unpublish during a price edit answered 500, both two-unpublish tests failed, the host's message was shown, and a near-true `allowUnguardedSends` let the push through. The roll-back test and the no-transaction visibility test pass on both and guard the behavior kept. The two race groups ("pushes wait for Payload’s checks and its save" and "price edits that overlap") were run 20 times on their own, passing each time.

### Gaps skipped

- A bulk update that Payload runs as one transaction, in which Printify refuses one record's push: the record is reported but stays saved. This is a known gap, new with this change for Printify refusals, and the README lists it. `real-db.test.ts` "reports that record’s error but keeps its save when the whole bulk update is one transaction (Payload’s default, a known gap)" pins it so a change in Payload or here shows up.
- A hook that throws after the plugin's push, or a commit that fails: the plugin has no hook after the commit. The README lists it.
- Without a transaction: a save Payload refuses after a visibility push or an unguarded price push, and two such pushes at once. Nothing can be held or rolled back there. The README lists both.
- A draft save of a variant that carries a new price: it is pushed as before. Not looked at here.
- A response narrowed by `select` that leaves the price or status out: the hook falls back to the value it allowed. Checked by reading the code only.
- GraphQL and the admin UI in a browser, as before.

## 2026-12-02: price edits that overlap

Suite: 212 tests in 6 files. Printify is a fake `fetch` that now keeps the variant list it is sent, so a test can read the price Printify ends on. Real-database tests use the in-memory MongoDB replica set.

| Promise | Tests |
| --- | --- |
| Of two edits of one variant that overlap, one is saved and the other gets a 409 with the reason, having sent nothing; the stored price and the price Printify holds are the same | `real-db.test.ts` "answers 200 and 409 to two edits of one variant at once…" (REST, six rounds, the first edit held between its Printify read and its push on even rounds and between its push and its commit on odd rounds); "keeps Payload and Printify the same when two edits of one variant are sent together, with nothing held" (eight rounds, never a 500, only saved edits were sent) |
| An edit of another variant of the same product during a push is refused, and neither price is lost at Printify | `real-db.test.ts` "refuses an edit of another variant of the same product while one is being pushed…" (three rounds, the refused variant unchanged, the retry saved, both prices at Printify) |
| A bulk update of several variants of one product sends every price | `real-db.test.ts` "pushes both prices when one bulk update changes two variants of a product at once" (each push delayed between read and write); `plugin.test.ts` "sends one at a time for one Printify product…" |
| The product, then the variant, are taken before Printify is read | `plugin.test.ts` "takes the product, then the variant, before it reads Printify" |
| A write conflict, a transaction MongoDB has aborted, or a record that is gone is a 409 before Printify is read; other database errors pass through and send nothing | `plugin.test.ts` "refuses with a 409, before reading Printify, when another save holds the product or the variant" (five cases); "passes on any other database error…" |
| Outside a live transaction a pushed price edit is a 409, nothing is sent and the price is unchanged; `allowUnguardedSends` lets it through | `plugin.test.ts` "refuses a price edit outside a live transaction…" (no transaction, a finished one, a database without them); "pushes outside a transaction when the host set allowUnguardedSends…"; `real-db.test.ts` "refuses a price edit made outside a transaction, sends nothing and keeps the price" (`disableTransaction: true`); "without database transactions" "refuses a pushed price edit with a 409, sends nothing and keeps the price, until allowUnguardedSends is on" (REST, a database with transactions off) |

The four overlap tests fail on the code before this fix: the held edit answers 500 after its push, the unheld pair shows a 500, the other-variant edit answers 200, and the bulk update leaves one price behind at Printify. The group was run 20 times on its own, passing each time.

### Gaps skipped

- A failure outside the plugin after the push (a host hook that throws later, or a commit that fails). The plugin has no hook after the commit, so it can't put the old price back; the README says so.
- Two overlapping edits under `allowUnguardedSends` with no transaction: nothing protects them, and the README says so.
- A price edit overlapping a sync or a non-price save of the same record: one of the two is refused by MongoDB, as before. Not raced here.
- GraphQL and the admin UI in a browser, as before.

## 2026-12-02: security review of the manage check

Suite: 200 tests in 6 files. Printify is a fake `fetch`; real-database tests use the in-memory MongoDB replica set.

| Promise | Tests |
| --- | --- |
| `manage` is asked about the stored record. A body that spoofs `id`, `product` or `tenant` (each alone, and together) on an out-of-scope variant or product is refused with a 403 and the reason, and nothing is saved or pushed | `plugin.test.ts` "owner fields come from the stored record, never the request body" (price and publish, four spoofs each); `real-db.test.ts` "refuses a price edit or publish change on an out-of-scope record whose body names an in-scope one…" (REST, the exact probe and each field alone, price unchanged, product unchanged, status unchanged, no Printify call, the in-scope record still passes); "…on store B's record when the body claims store A…" (multi-tenant, spoofed `tenant`) |
| `manage` and `beforePrintifyWrite` get the stored `doc`, and the body only in `data` | `plugin.test.ts` "lets the in-scope stored record through…", "hands beforePrintifyWrite the stored record too", "allows both when manage answers exactly true…" |
| The product for the Printify lookup comes from the stored variant, never the body | `plugin.test.ts` "does not look up the product from the request body…" |
| A `tenant.resolve` that throws, answers `null` or `undefined` refuses before `manage` is asked, even for a host that allows a missing site; with no `tenant` option `site` is null | `plugin.test.ts` "a site that does not resolve"; `settle.test.ts` "refuses a site that throws or resolves to nothing before manage is asked…" |
| Settle's `id` is the URL's, not the body's | `real-db.test.ts` "asks manage about the order id in the settle URL, not one in the body" |

### Test-suite fixes

- `real-db.test.ts` clean-up: the stores and the server are stopped and the one folder the file made is removed pass or fail, with its own hook timeout and a check that the folder is gone. It deletes only the path it recorded creating. Folders left by earlier runs, before this fix, are not touched.
- The race tests ("keeps the Printify record when a save that read the order before a send lands after it", and its no-transactions twin) paused the slow save with a timer and paid the order 50 ms later. The first admin login for that request could take longer than that, so the pay could land before the slow save had read the order, and then nothing conflicted (a 200 instead of a refusal). The slow save now signals when it has read the order and waits for a release, and the test pays the order in between.

### Gaps skipped

- `tenant.resolve` answering a wrong but non-empty site is the host's own decision; `manage` is asked with it.
- GraphQL and the admin UI in a browser, as before.

## 2026-12-02: options of the wrong kind, and an empty site

Later the same day as the entry above. Suite: 221 tests in 6 files.

| Promise | Tests |
| --- | --- |
| `printifyPlugin` throws on a `refuseLockedWrites` that is not `true` or `false`, an `access` that is not an object and an `access.manage` that is not a function, naming the option and the kind of value and never the value | `plugin.test.ts` "an option of the wrong kind refuses to start" (19 tests: a string, numbers, an object, an array, `null` and a function for `refuseLockedWrites`; a string, a boolean, a number, an object, an array and `null` for `access.manage`; a function, a string, a boolean, a number, an array and `null` for `access`; each checks the option name, the kind, and that a made-up value in the option is not in the message) |
| Left out, `undefined` or the right kind starts, and `true` and `false` are kept as given | `plugin.test.ts` "starts with each option left out, undefined or of the right kind" |
| A `tenant.resolve` that answers an empty string refuses before `manage` is asked, even for a host that allows an empty site | `plugin.test.ts` "a site that does not resolve" (new case "returns an empty string", price and visibility, nothing read or sent); `settle.test.ts` "refuses a site that throws or resolves to nothing (null, undefined or an empty string)…" (settle, nothing read or written, the order still unknown) |

### Tidy

- Internal tracking ids are gone from `CHANGELOG.md` (the 0.2.4 entry) and from a group name in `test/real-db.test.ts`. A search of every tracked file found no others.

### Gaps skipped

- Other options of the wrong kind (`pushPrices: 'yes'`, `allowUnguardedSends: 1`). `allowUnguardedSends` is read with `=== true`, so a wrong kind keeps the safe setting. The others are not safety settings.
- A real Payload start with a bad option: the check runs when `printifyPlugin(...)` is called, before Payload is involved.

## 2026-12-02: who may change things in Printify, and refusing locked writes

Suite: 181 tests in 6 files. Printify is a fake `fetch`; real-database tests use the in-memory MongoDB replica set.

| Promise | Tests |
| --- | --- |
| Settle, price pushes and visibility pushes are refused unless `access.manage` answers exactly `true`: no callback, `false`, a query, `'true'`, `1`, `{}`, `undefined`, an error and a rejected promise all refuse, before Printify is read or anything is written | `settle.test.ts` "settling: who may"; `plugin.test.ts` "access.manage on price and visibility pushes" (one test per answer, checking no Printify call, no read, `beforePrintifyWrite` not reached) |
| `manage` is told the action, the user, the document or id and the site, and a site that fails to resolve refuses | `settle.test.ts` "tells the manage access…" and "refuses when manage wants a site…"; `plugin.test.ts` "allows both…" and "refuses when the site can't be resolved…" |
| A non-manager's price edit and publish change over REST on a real Payload is a 403 with the price and status unchanged and no Printify call; an admin with no callback is refused; the admin with the callback gets through | `real-db.test.ts` "refuses a price edit and a publish change from someone manage says no to…" |
| Edits that push nothing don't ask for manage | `plugin.test.ts` "leaves edits that push nothing alone…" |
| `refuseLockedWrites` refuses a changed plugin-only field with a 409 and saves nothing; partial, equal and create writes pass; off keeps the old behavior | `plugin.test.ts` "refuseLockedWrites" |

### Gaps skipped

- `refuseLockedWrites` through REST on a real database: field access drops those values before the hook, so the refusal can't be reached there. The Local API and version restores can reach it, and the hook is tested directly.
- Paid-order sends don't ask `access.manage` (they run unattended); `beforePrintifyWrite` stays their gate. Existing send tests cover them.
- GraphQL and the admin UI in a browser, as before.

## 2026-11-28: security release (0.3.0)

Suite: 162 tests in 6 files, run twice. Printify is always a fake `fetch`. "Real database" means `test/real-db.test.ts`: a real Payload with the official ecommerce and multi-tenant plugins on an in-memory MongoDB replica set.

| Promise | Tests |
| --- | --- |
| Settling needs `access.manage` exactly `true` and the orders collection's `update` access for that order; anything else is a 403, before Printify is read or anything is written | `settle.test.ts` "settling: who may"; real database "settleUnknownOrder and its endpoint" and "tenancy" |
| A store's admins settle only that store's orders, and webhooks change only that store's orders | `settle.test.ts` "settling: which orders"; real database "tenancy" |
| The Printify fields keep their stored values on every write but the plugin's own, including the Local API, host hooks, version restores and duplicates; the plugin's own writes still land | `own.test.ts`; real database "the fulfillment fields" and "the Printify fields are kept on every write but the plugin's own" |
| Duplicated orders are `copied` and never sent; duplicated products and variants start unlinked | `orders.test.ts` "orders → Printify"; real database "the Printify fields are kept…" |
| An order is sent only when every item's variant links its own product's Printify product; otherwise it is `failed` with the fix named | `orders.test.ts` "what an order line is sent as"; real database "the Printify fields are kept…" |
| Each paid order is created in Printify at most once and records its own Printify id, and paying it again creates nothing | `orders.test.ts` "orders → Printify" and "the send ledger"; real database "the paid-order hook", "one request for several writes" and "the send ledger" |
| If the send can't be recorded, nothing is sent and the order is `failed` | `orders.test.ts` "the send ledger" |
| Clients can't read the send ledger, and Payload refuses every write to it | `orders.test.ts` "the send ledger"; real database "the send ledger" |
| Sending and settling need a live transaction; without one nothing is sent, the order is `failed`, settling answers 500, and startup logs an error | `orders.test.ts`, `settle.test.ts` and `plugin.test.ts` transaction tests; real database "without database transactions" |
| Order updates outside a transaction are refused while the plugin can send; creates still work | `plugin.test.ts` lock tests; real database "the paid-order hook" |
| `allowUnguardedSends` sends and settles without a transaction, and still creates no second Printify order | `orders.test.ts`, `settle.test.ts`; real database "with allowUnguardedSends" |
| `sent` records only a Printify order carrying this order id; `resend` is off by default, waits, and sends at most once | `settle.test.ts` "settling as sent", "settling with a resend" and "settling and the send ledger"; real database settle tests |
| A `sending` order settles like `unknown` after 10 minutes; a signed webhook settles it at any time | `settle.test.ts` "settling: which orders"; `client-webhook.test.ts` "webhook" |
| A Printify 409 naming this order records it; any other 409 is `unknown` | `orders.test.ts` "orders → Printify" |

### Gaps skipped

- A live Printify account: the 409 body and the order list's paging come from Printify's public docs and are faked here.
- GraphQL writes: Payload applies the same field access to GraphQL as to REST, and REST is covered.
- The Postgres and SQLite adapters aren't installed here. The plugin refuses them, which the unit tests cover.
- Direct `payload.db` writes to orders or the send ledger skip Payload's hooks, so the plugin can't check them. The README tells hosts not to make them.
- A database failure between Printify's answer and the ledger update isn't simulated on a real database. The order then waits for staff, which is the safe side.
- The admin UI in a browser.

## 2026-11-22: curator alt text (0.2.3)

- Promises: a new image gets the product title as its alt; alt text a curator wrote survives every resync, even when the title changes; an emptied alt is refilled.
- Covered: `test/plugin.test.ts` and, on a real database, `test/real-db.test.ts`.
- Gaps skipped (and why): 0.2.3 only changed version numbers.

## 2026-11-11: real-database tests

Suite: 50 → 74 tests in 5 files. The new file, `test/real-db.test.ts` (22 tests), runs a real Payload 3.92.1 with the official ecommerce plugin and, for tenancy, the official multi-tenant plugin. It uses an in-memory MongoDB 8.2 replica set (`mongodb-memory-server`, `ensureIndexes: true`) and requests go through `handleEndpoints`. Printify is still a fake `fetch`, and nothing reaches it. Products come in through the plugin's own sync. Orders are created through the Local API with made-up data. New dev dependencies, exact-pinned: `@payloadcms/db-mongodb`, `@payloadcms/plugin-ecommerce` and `@payloadcms/plugin-multi-tenant` at 3.92.1, and `mongodb-memory-server` 11.3.0.

### Bugs found and fixed

- **Duplicate paid orders without database transactions.** Payload turns transactions off on any MongoDB that isn't a replica set, for example a plain `mongodb://localhost` server. If two saves paid the same order at once, both saw it unpaid and both sent it to Printify. With a replica set, MongoDB's write conflict stopped the second save, so the bug only appeared once the test turned transactions off. Fix (`src/orders.ts`): just before the create, `sendPaidOrder` claims the send in one conditional write (`payload.db.updateOne`), and the claim only succeeds when the order has no Printify id and isn't already `unknown`. The claim marks the order `unknown`, so if the process stops mid-send, the order is left in the honest state, and settling handles it as before. If the claim fails, nothing is sent. The fakes were updated for the new write.
- **A webhook could write one store's order data onto another store's order.** The order webhook looked up `fulfillment.externalId` across every tenant. If a store B order carried the same Printify id (that field is read-only only in the admin UI), Printify's events for store A's order went to B's order. B got A's status and tracking, and A's order stopped updating. Fix (`src/webhook.ts`): both of the webhook's order lookups are now scoped to the store tenant.

### Proven on the real database

| Promise | Test (`real-db.test.ts`) |
| --- | --- |
| A paid order is sent once with the synced Printify ids and recorded; re-saves send nothing | "sends a paid order to Printify once…" |
| Two saves that pay an order at once send it once, with transactions (5 rounds) and without them (5 rounds, 2 or 3 saves) | "sends a paid order exactly once when two saves…race", "…two or three saves…race" |
| An order created already paid and re-saved at the same time is sent once | "sends an order created paid exactly once…" |
| While the create is out, the order reads `unknown` | "shows the order as unknown while the create is out…" |
| A 5xx marks the order `unknown`, and no re-save or re-payment (including racing ones) sends it again | "marks an order unknown on a 5xx…" |
| A 4xx marks the order `failed` | "marks an order failed on a 4xx…" |
| Two resends at once: one 200, one 409, one create (Local API ×3 rounds, endpoint, and without transactions) | "lets exactly one of two resends at once win…" (×3) |
| A resend racing a "sent": one wins, and the result is consistent | `lets only one of a resend and a "sent" at once win` |
| "sent" records the id (trimmed) without calling Printify, and can't be repeated or followed by a resend | `records the Printify id for "sent"…` |
| Signed out, customers and staff without `access.manage` get 403, with no read of Printify and no write | "refuses anyone but staff with access…" |
| Sent, failed, unpaid, canceled and missing orders get 409; bad bodies get 400 | "refuses orders that are not unknown…" |
| A signed order event updates only the order with that Printify id | "copies a signed order event…" |
| An `unknown` order is settled by `external_id`, once, even with two events at once | "settles an unknown order by external_id, once" |
| An `external_id` that isn't an unknown order, isn't an ObjectId, or is missing changes nothing | "leaves orders alone…" |
| Unsigned, empty, wrong-secret, bare-hex and tampered-body events get 401 before any Printify call | "refuses unsigned…" |
| Sync writes into the owning store only | "syncs into the owning store only" |
| Store B's paid orders are never sent, even after a resend | "sends store A's paid orders, and never store B's" |
| Webhooks settle by `external_id` only in store A, and with nothing unknown in store A they make no Printify call | "settles an unknown order by external_id only in store A" |
| An event for store A's order never touches a store B order with the same Printify id | "copies an order event onto store A's order only…" |

Two fake tests were added in `orders.test.ts`: the claim's exact condition, and "sends nothing when another save claimed the send first".

Flakiness: the full suite passed 8 times in a row after one harness fix. With the multi-tenant plugin, an order create's first commands in a transaction are two relationship checks at once, and MongoDB sometimes refused the second under load ("does not match any in-progress transactions"). That's a Payload and driver quirk. The test helper creates orders with `disableTransaction: true`; paying an order, which is an update, keeps its transaction.

### Mutation check

16 guards were changed one at a time with a Python string replace, the full suite run, and each file restored byte for byte (hash checked). None survived:

- the webhook's order lookup unscoped, which undoes the fix (1 failed, the twin-id tenancy test);
- the webhook's unknown-order pre-check unscoped (1);
- a lost send claim still sends (2, including the no-transactions race);
- the claim without its `unknown` condition (2);
- the claim without its no-Printify-id condition (1);
- the hook's previous-status guard removed (1);
- the hook's `unknown` guard removed (3);
- a 5xx treated as a refusal (13);
- a 4xx treated as unknown (4);
- the settle claim ignores `unknown` (14);
- a lost settle claim treated as won (6);
- a resend of an unpaid order (2);
- a truthy access result passes (1);
- the webhook settle ignores the tenant (1);
- no signature check (4);
- another store's order sent (2).

Two of these are caught only by fakes. Dropping the claim's no-Printify-id condition is caught by the test of the claim's exact `where`; on the real database it would only matter for a third save reading a stale order, which is too timing-dependent to test reliably. Dropping the hook's `unknown` guard is caught by the fake tests, because on the real database the claim's own `unknown` condition still stops the send.

### Gaps skipped

- Postgres and SQLite. They aren't installed here. On Postgres the send claim should hold, because a conditional `UPDATE` rechecks its `WHERE` after a row lock, but that hasn't been tested.
- If a host's own hook throws after this plugin's hook in the same transaction, the save rolls back, along with the record of a create that Printify already received. A later payment would send the order again. This plugin can't prevent that, because it doesn't control other hooks. Noted for the lead.
- Product sync on the real database is exercised (every test stocks products through it), but slug clashes and variant updates aren't asserted yet.
- `settleUnknownOrder` isn't scoped by tenant. It trusts `access.manage`, and store B's orders are never sent anyway (proven above). A host that gives store-level staff `access.manage` should check the tenant itself.

## 2026-11-11: settling orders with an unknown outcome

Suite: 37 → 50 tests in 4 files (`test/settle.test.ts` is new). All against a fake `fetch` and a fake Payload; nothing reaches Printify.

**Closed: the two items left open on 2026-11-10.** An `unknown` order could only be cleared with the Local API or a database edit, and the order webhook couldn't settle one by `external_id`.

- `settleUnknownOrder(payload, { order, outcome: 'sent' | 'resend', printifyId?, req })`, also as `POST /api/printify/orders/:id/settle`. `'sent'` records the Printify id with status `submitted`; `'resend'` clears the unknown state and sends the order once, through the same code as the paid-order hook (now `sendPaidOrder`).
- New option `access.manage`. Only an exact `true` passes; a query, a truthy value, an error or no option at all is a refusal.
- The claim is a conditional write: `payload.db.updateOne` with `fulfillment.status: 'unknown'` in `where`, so of two callers one wins. `'resend'` also requires the order to still be paid (`status: processing`) and Printify to be on.
- A signed order event that doesn't match an order by Printify id now settles an `unknown` order whose id is the Printify order's `external_id` (in this store only). It looks for an `unknown` order first, so other events cost no Printify call.
- Schema: none. Only the admin description of `fulfillment.status` changed.

### Promises and the tests that prove them

| Promise | Test |
| --- | --- |
| Only exact `true` from `access.manage` may settle: wrong role, signed out, no option, a query, truthy values and a throwing check are refused before any read or write | `settle.test.ts` "refuses anyone the manage access does not answer exactly true for…" |
| Orders that aren't `unknown` (failed, sent, held, none) or don't exist are refused | "refuses orders that are not unknown, and missing orders" |
| `'sent'` needs a Printify id (blank refused); a wrong outcome is refused | `refuses "sent" without the Printify order id…` |
| No resend for an order no longer paid, or with Printify off | "refuses to resend an order that is no longer paid…" |
| `'sent'` records the id, calls nothing, and can't be done twice | `"sent" records the Printify id as submitted…` |
| `'resend'` sends exactly once; neither staff nor the hook sends it again | `"resend" sends the order exactly once…` |
| Two resends at once: one winner, one Printify create | "lets only one of two resends at once win" |
| A resend and a `'sent'` at once: one winner | `lets only one of a resend and a "sent" at once win` |
| The endpoint answers 403, 400 (incl. a body that isn't JSON), 409 and 200 | "answers over the endpoint…" |
| A signed order event settles the `unknown` order named by `external_id` | `client-webhook.test.ts` "is settled by a signed order event…" |
| Unsigned events, another order's `external_id`, no `external_id`, and orders that aren't `unknown` are left alone | "is left alone when…" |
| Only this store's order is settled | "is settled only in its own store" |
| No extra Printify call when nothing is `unknown` | "costs no Printify call when no order is unknown" |

Mutation check, 15 guards, each changed with a Python string replace and restored byte for byte (hash checked): truthy access passes (1 test failed), no `access.manage` allows (1), a throwing access check allows (1), outcome validation removed (1), `printifyId` requirement removed (2), resend with Printify off (1), resend of an unpaid order (1), claim ignores the `unknown` status (6), write not conditional (2), lost claim treated as won (2), webhook ignores the tenant (1), webhook without `external_id` (1), webhook always fetches (1), webhook doesn't settle (2), the hook's `unknown` guard removed (3). None survived.

### Gaps skipped

- A real database. The race is proven against a fake whose conditional write is one step. MongoDB's adapter does `findOneAndUpdate` with the full `where`, which is atomic; the SQL adapters weren't checked (not installed here). The `external_id` test's fake treats an undefined constraint as matching everything, the worst case, so the guard against it is tested.
- An admin button. The endpoint is the admin's way in for now.
- Checking that a `'sent'` Printify id exists in Printify, or isn't on another order: staff just looked it up, and the next order webhook overwrites the status.

## 2026-11-10: the lead's fixes after the first audit

Suite: 30 → 37 tests in 3 files. All against a fake `fetch` and a fake Payload; nothing reaches Printify.

**Fixed: possible duplicate paid orders.** The client retried every 5xx, including `POST /orders.json`, so a 502 sent after Printify had created the order made a second one.

- The client now retries server errors only for reads (`GET`, `HEAD`). Creating an order is never retried, not even on 429.
- A create that fails with a 5xx, a timeout, a network error or an unreadable answer is recorded as `fulfillment.status: 'unknown'`, with "Outcome unknown, check Printify before sending again" and the order id. The paid-order hook skips any order in that state, so nothing sends it again until someone clears it.
- A 4xx is still `failed`: Printify refused it, so nothing was created.
- Found on the way: if sending to production failed after the order was created, the Printify id was dropped. It is now kept, so the order can't be created twice.
- Idempotency: the order id was already sent as `external_id`. Nothing in this repo documents whether Printify refuses a repeated `external_id`, so the fix relies only on not retrying.

Tests: "never retries creating an order, on a 5xx or a 429", "retries a read after a 5xx" (`client-webhook.test.ts`); "sends a 5xx / timeout / network error create once, marks it unknown, and never resends it", "still records a refused create (4xx) as failed", "keeps the Printify id when … sending to production failed" (`orders.test.ts`).

Mutation check: putting back the old retry condition fails 3 tests; removing the hook's `unknown` guard fails 3; treating every error as a refusal fails 3. Each file was restored byte for byte.

Still open: `fulfillment.status` is read-only in the admin, so clearing an `unknown` order takes the Local API or a database edit. The order webhook matches only `fulfillment.externalId`, so it can't settle an `unknown` order by `external_id` on its own.

## 2026-11-10: first audit

Suite before: 11 tests in 1 file. After: 30 tests in 3 files. Every test uses a fake `fetch` and, where Payload is needed, a small in-memory fake. Nothing reaches Printify.

The biggest gap was money: the paid-order hook had no tests at all. It now has seven.

### Promises and the tests that prove them

| Promise (README, code docs) | Test |
| --- | --- |
| Products map to the store: enabled variants, used options, plain-text description, cents, default image first, hidden → draft | `plugin.test.ts` "mapping" |
| Shop sync is read-only on Printify; hidden products import as drafts; products gone from Printify become drafts | `client-webhook.test.ts` "only reads from Printify…" (added) |
| Products deleted in Printify become drafts, kept for order history | "turns a product deleted in Printify into a draft…" (added) |
| API channel: a failed publish is reported back to Printify | "tells Printify when publishing fails…" (added) |
| Webhook accepts only a valid HMAC signature | `plugin.test.ts` "accepts only correctly signed bodies", "rejects unsigned requests with 401" |
| Webhook refuses a wrong secret, no secret configured, or a turned-off plugin, before any read or write | "refuses wrong signatures, a missing secret…" (added) |
| Webhook refuses when the store tenant is unknown | "refuses events when the store tenant is unknown" (added) |
| Order and shipment events update `fulfillment` on the matching order only | "copies order status and tracking…" (added) |
| A paid order is sent once, with only its Printify items, waiting for approval | `orders.test.ts` "sends a paid order once…" (added) |
| `sendToProduction` sends to production; otherwise not | "sends to production only when asked" (added) |
| Unpaid, already-sent, re-saved, sync-written orders, a turned-off plugin and orders without Printify items are never sent | "never sends unpaid, already-sent…" (added) |
| Another tenant's order, or an unknown tenant, is never sent | "never sends another store's order…" (added) |
| The guard (`beforePrintifyWrite`) holds an order without calling Printify | "holds the order when the guard blocks it…" (added) |
| A refused order is recorded on the order, not thrown; logs carry no token or address | "records a refused order…" (added) |
| Price push sends every variant with one price changed | `plugin.test.ts` "sends every variant…" |
| Price push refused by the guard or a locked product; skipped for sync writes, unchanged prices, push off | `plugin.test.ts` "price push" |
| Prices must be whole cents above zero | "refuses prices that are not whole cents…" (added) |
| Price refused when Printify errors or the variant is gone | "refuses a price when Printify errors…" (added) |
| Visibility push publishes and unpublishes; "Save draft" doesn't; refused by guard or lock | `plugin.test.ts` "visibility push" |
| Visibility refused when Printify errors | "refuses a visibility change when Printify errors" (added) |
| The token goes only in the bearer header to api.printify.com; errors don't include it | `client-webhook.test.ts` "client" (added) |
| The client retries 429 | "retries rate limits…" (added) |
| Webhook registration replaces only this host's webhooks; refuses without a secret | "replaces only this host's webhooks…" (added) |
| Plugin adds fields, hooks and endpoint; off without token and shop id | `plugin.test.ts` "config" |

### Gaps added

- The paid-order hook: send once, production or approval, every no-send case, tenant checks, guard, failures recorded without throwing, no token or address in logs.
- Webhook refusals at the endpoint (wrong secret, no secret, turned off, unknown tenant) and the order, deletion and publish-failure paths.
- Token handling in the client; retry on 429.
- Shop sync touching Printify only with reads; drafts for hidden and removed products.
- Price validation and refusal when Printify errors, for prices and visibility.
- Webhook registration leaving other hosts alone.

### Gaps skipped

- `listPrintifyShops`, `shippingCost`, `fulfillmentFromPrintify` on its own, `plainText` and `slugify` edge cases: thin wrappers or covered by the mapping and webhook tests.
- The "from" price hook (`productFromPriceHook`): display only, recomputed on every variant edit; worth a test if it grows.
- Field layout inside tabs and rows (`hasField`): Payload config plumbing.
- Variant type and option reuse across products in sync: covered in spirit by the sync test; a real database test would prove it better (see below).

### Bugs found

None confirmed.

### For the lead

- **Possible duplicate orders:** `src/client.ts:89` retries any 5xx, including `POST /orders.json`. If Printify creates the order and then answers 502, the retry may create a second paid order. Whether Printify refuses a repeated `external_id` is unknown. Decide whether to retry only safe methods, or check for the order by `external_id` before retrying.
- A sync test against a real (in-memory) database, so tenant scoping, slug clashes and variant updates are proven with real queries rather than a fake.
- A signed webhook with a body that isn't JSON currently throws (500). Harmless, but a 400 would be clearer; decide and test.
