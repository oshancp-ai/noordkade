# API contract

Written in Step 1 so the load generator can be built before intake exists (decision 4 of the
Step 1 plan). Intake (Step 2) implements this contract; change both together.
All times are ISO 8601 with offset. Amounts are decimal strings ("12.40").

## Common
- `X-Client-Ref` request header: the client's own reference for one logical order (the load
  generator sends its logical order ID). Intake stores it on the order and logs it; it is never
  used in any decision. Chain batches carry it per order as `clientRef`.
- A line: `{ "productCode": string, "quantity": integer, "unitPrice": string, "promotionCode": string | null }`.
- Status as the apps and portal see it (`state`):
  `ACCEPTED` | `DELAYED` | `HELD` | `FULFILLED` | `FAILED` | `CLOSED_DUPLICATE`,
  with `statusText` from `src/status`. Internal states (RECEIVED, SUBMITTING, RETRY_WAIT) are
  shown as `ACCEPTED`; DELAYED is shown when the delayed flag is set on an unfulfilled order.
- Temporary failure on our side: `503` with `{ "error": "TEMPORARILY_UNAVAILABLE" }`. Never a rejection.

## POST /orders: one order (reps' app, portal)
Request body:
```json
{
  "source": "rep",
  "retailerId": "R-0412",
  "repId": "REP-07",
  "tabletOrderId": "T-REP-07-000123",
  "clientCreatedAt": "2026-12-30T10:02:11+01:00",
  "lines": [ { "productCode": "NK-00017", "quantity": 12, "unitPrice": "4.35", "promotionCode": null } ]
}
```
- Rep: `repId` and `tabletOrderId` (the key) required; `clientCreatedAt` is the tablet's time
  (offline replays) and is never used for order age.
- Portal: `"source": "portal"`, no key fields.

Answers:
| Status | Body | Meaning |
|---|---|---|
| 202 | `{ "orderNo", "state", "statusText" }` | Accepted (or HELD), or the stored outcome for a known key, or the first order of a portal double click |
| 400 | `{ "error": "VALIDATION", "reasons": [string] }` | Structurally invalid; nothing stored |
| 409 | `{ "error": "KEY_CONFLICT", "orderNo", "reasons": [string] }` | Same key, different contents |
| 503 | `{ "error": "TEMPORARILY_UNAVAILABLE" }` | Not committed; send again |

## POST /chain-batches: a chain batch (up to 50 orders)
Request body:
```json
{
  "chainId": "CH-3",
  "orders": [
    { "retailerId": "R-0112", "poNumber": "CH-3-PO-000045", "clientRef": "L-000812", "lines": [ ... ] }
  ]
}
```
Answers:
- `200` with one result per order, in request order:
  ```json
  { "results": [
      { "poNumber": "CH-3-PO-000045", "retailerId": "R-0112", "outcome": "accepted", "orderNo": "NK-2026-000812", "state": "ACCEPTED" },
      { "poNumber": "CH-3-PO-000046", "retailerId": "R-0113", "outcome": "rejected", "reasons": ["line 3: quantity must be a positive integer"] }
  ] }
  ```
  `outcome` is `accepted` (including HELD, shown in `state`) or `rejected` (structural, or the PO
  reused with different contents). A resend returns the stored outcomes unchanged.
- `503` for the whole batch when any order hit a temporary failure; the orders that were
  committed keep their outcome and are returned unchanged on the resend.

## GET /orders/:orderNo
`200 { "orderNo", "state", "statusText", "retailerId", "acceptedAt", "fulfilledAt"?, "heldOf"?, "failure"?: { "code", "text" } }`, or `404`.

## GET /orders?retailer=R-0412 and GET /orders?rep=REP-07
`200 { "orders": [ <as GET /orders/:orderNo> ] }`, newest first. What the app and portal list.

---

## Warehouse simulator (`sim/warehouse`)
Stands in for the warehouse. Behaviour from `docs/REQUIREMENTS.md` §4; settings `WAREHOUSE_*`.
- `POST /orders` body `{ "orderNo", "retailerId", "lines": [ ... ] }`:
  `201 { "orderNo", "status": "RECORDED" }`, `409 { "orderNo", "status": "ALREADY_RECORDED" }`,
  `422 { "orderNo", "code", "text" }`, quick `503`, no answer (hang), or
  `429` with `Retry-After` in **virtual** seconds.
- `GET /orders/:orderNo`: lookup, same latency, faults and concurrency as an order call;
  `200 { "orderNo", "recorded": true, "recordedAt" }` or `404 { "recorded": false }`.
- `POST /admin/outage/start`, `POST /admin/outage/stop`: outage on/off for live demos (the
  scheduled outage runs by itself from `WAREHOUSE_OUTAGE_START` for `WAREHOUSE_OUTAGE_MINUTES`).
- `GET /admin/dump`: every order number with its attempts and record; input to the reconciler.
- `GET /health`.
Order calls and lookups share the 20-call limit (A4). A call whose client goes away frees its
slot (A5). During an outage, calls hang and nothing is recorded.
