# Gate accounts and exact-request retry release

This release adds `gate_a`, `gate_b` and `vip_gate` as staff accounts. The existing
`admin` and `staff` passwords and roles remain valid. Gate accounts use private
`GATE_A_PASSWORD`, `GATE_B_PASSWORD` and `VIP_GATE_PASSWORD` environment variables,
each at least 12 characters. These passwords are never put in the repository.

Gate accounts are bound on the server to GATE A, GATE B and VIP GATE. Their gate
selector is locked after sign-in, including session restoration. They cannot
access administrator summaries, ticket management, reset or backups. The old
CC GATE input is accepted as an alias for new VIP GATE check-ins, so older open
clients do not lose the ability to submit an entry during the transition.
Historical gate fields are preserved; the browser labels historical CC Gate
records as the previous name. Refresh every gate device before operation.

## Ticket allocation requires an explicit business decision

Set `GATE_POLICY` only after the owner confirms the allocation:

| Value | GATE A | GATE B | VIP GATE |
|---|---|---|---|
| `all` (backward-compatible default) | All ticket types | All ticket types | All ticket types |
| `general_and_vip` | White/Main | White/Main | Creativity/Culture Lounge |
| `split` | White | Main | Creativity/Culture Lounge |

A wrong-gate attempt is rejected and audited without consuming the ticket. The
same unused ticket remains available at an allowed gate. Administrators scanning
a ticket follow the same selected-gate policy. Internal kinds, QR hashes, serials,
print aliases and original first-entry fields are unchanged.

## Exact retries

The client generates a cryptographically random UUID for each logical scan and
keeps the same UUID, code and gate for an interrupted request's TRY AGAIN action.
The server stores the response in a new mode-isolated `_scan_requests` ledger
inside the check-in/audit transaction. PostgreSQL advisory locks serialize the
same UUID; SQLite serializes writes. Replays must match the canonical code hash,
gate and authenticated operator. Conflicting reuse returns 409.

An exact successful replay is returned as `ACCESS GRANTED`, `replayed=true`, with
the original request ID and original entry metadata, without another audit or
admission. The UI renders ENTRY CONFIRMED only for that server-proven replay.
Another device using the same gate/account but a different UUID receives an
ordinary duplicate. Gate/time/operator similarity no longer upgrades a duplicate
to a green result. Gate accounts reject clients that omit the new request ID,
with a message to refresh the page. Legacy admin/staff API clients remain
compatible, but every live browser must refresh to load the fixed UI.

The ledger is additive and contains hashes, not raw QR values or passwords. It is
not part of the existing admission-history backup format. A restoration without
the ledger can require supervisor review of an old interrupted request; it does
not reopen an already used ticket or infer a successful replay. Test reset
clears only the test mode's ledger along with its test tickets and audit.

## Deployment

Keep APP_MODE=production, DATABASE_URL, SESSION_SECRET, ADMIN_PASSWORD,
STAFF_PASSWORD, the production catalog key and its pin unchanged. Add only the
three staff password variables and the confirmed GATE_POLICY. Use the existing
Render service. No production code values, serial mappings or used flags are
reseeded. Recheck `/health`, version/revision, gate-bound sign-in and protected
roles with non-consuming checks. Do not scan a real attendee ticket for a smoke
test. Provide the three passwords privately and have staff refresh/sign in again.

The source change may be prepared and tested while the business allocation is
pending; do not announce that a ticket restriction is live until it is confirmed,
configured, deployed and checked.
