# ADR-0001: the viewer reads a sealed copy; it does not join the MLS group

Status: accepted (2026-12). Context: pairing protocol v2 (`docs/PAIRING-V2.md` in the HopMap repository).

## Context

The phone publishes its trace under `HopMap/solo/<deviceId>/` as MLS-encrypted `pos/` and `hist/`
blobs. A desktop viewer must show the trace without the server ever seeing a position.

## Options

1. **Join the MLS group** as a second member. The viewer would hold group keys and decrypt `pos/`
   and `hist/` itself. Needs a full MLS implementation in the viewer, a device identity with its own
   key store, epoch/commit handling, and a way to revoke it. Large surface, and a compromised desktop
   would hold long-lived group keys.
2. **A sealed copy for the viewer.** At pairing the phone and the desktop run an X25519 exchange
   (QR carries the viewer key and a secret; both screens show a 6-digit code to compare). The phone
   then writes `keystore.sealed.viewer`: its current trace, encrypted with a random key `P` handed to
   the desktop. The desktop only needs AES-GCM and PBKDF2.

## Decision

Option 2. The phone's MLS keys never leave the phone. The viewer holds one symmetric key, `P`.

## Consequences

- Simple, auditable viewer crypto: WebCrypto only, plus a small X25519 for pairing.
- Unpairing is "the phone stops writing the copy" (and the viewer says so: "this phone unpaired this
  desktop"). A compromised `P` only exposes copies sealed for it, not the phone's group keys.
- The viewer shows snapshots: freshness depends on how often the phone re-seals (the status line warns
  after 6 hours).
- Only the phone's own trace is shown. Group traces (`HopMap/<groupId>/`) need a different mechanism
  and are out of scope until the app defines them.
- Old versions kept by Nextcloud stay decryptable with their old key (see THREAT-MODEL.md).
