---
name: pair-without-server
area: wire
needs: []
accept: a desktop and a laptop pair with one code in the same network and share a chat, with no server involved
surface: any
status: open
evidence: M
provenance: asked for by the owner; the local server listens on 127.0.0.1
---

# pair-without-server

Two computers should work together without a rented server. One of them then takes the part of the hub, in the background, without the word in the interface.

## Acceptance

Two real computers in one network, no third machine: pair, write on both, switch one off and on again.

## Notes

Today the local server listens on 127.0.0.1 only, so another computer cannot reach it without extra work. Opening it needs the signed pairing first (pairing-challenge-response).
