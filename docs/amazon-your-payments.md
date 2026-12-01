# Amazon "Your Payments" capture

Amazon's card descriptor carries no order number and one order can be split into several charges. Amazon's own
transactions page lists each charge with its order, so the tracker stores those rows and uses them to link bank charges.

Page: `https://www.amazon.com/cpe/yourpayments/transactions` (all charges) or `...?transactionTag=<order#>` (one order).

## What the extension (or a signed plan, PR #273) must send

`POST /api/extension/amazon-page` (same auth as the other Amazon page captures):

    { "url": "https://www.amazon.com/cpe/yourpayments/transactions", "kind": "payments", "html": "<page HTML>" }

- `url` must be under `/cpe/yourpayments`. `html` is at most 2.5 MB. Plain page text also parses.
- Why not the existing VISIT_AMAZON: it visits an order's detail / Track package pages by order number and cannot be
  pointed at this URL. The server now accepts kind `payments`, but something must still open the page and post it: a plan
  step "open this URL read-only, post the HTML as kind payments". Do it rarely (for example once a day, plus once after a
  new Amazon order), never in a loop.
- Response: `{ ok, result: { rows, added, skipped, reason } }`.

## Checkpoints

A captcha / "not a robot" / verification page gives `reason: "checkpoint"`; a login page gives `sign-in`. No rows are
stored and the reason is recorded in setting `amazon_payments_status`. The sender must stop on either: do not solve it,
do not retry in a loop, wait for the person to sign in or clear it.

## What the parser expects (lib/amazonPayments.ts)

Under each date heading ("November 20, 2026"), each charge starts at its card ("Visa ending in 1234") and holds one amount
and one order number (`111-0000000-0000001`). "Refund" in the row makes it `refunded`. A row naming several orders is
skipped (counted in `skipped`). The real markup was not available to check: if fields come in another order, adjust the
parser and its fixtures. Rows are unique on (order, day, amount, card, status), so re-captures are idempotent; two truly
identical charges on one day collapse to one row, which only makes that pair ambiguous (no link).

## Linking (lib/amazonPaymentMatch.ts, lib/books/bank/amazonCharges.ts)

In the bank matching pass, an open bank row links as an `order_charge` (matchedBy `auto:amazon_payment`) to the charge's
order only when: same card last 4 (bank account's last4 or its card's), same amount, posted 0-3 days after the charge,
and exactly one charge row fits the bank row and exactly one bank row fits the charge. Refund rows never link. Rows already
linked by hand are never touched. Matching runs on every new bank row and whenever a capture adds new charge rows.
