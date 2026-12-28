---
name: pair-without-server
area: wire
needs: []
accept: a desktop and a laptop pair with one code in the same network, share a chat, and still do after one of them got a new address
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

Built: "Show a code" makes the local server listen on the network and puts the reachable address into the code. Measured with two servers on one computer over its network address: pairing, takeover, offline and back.

Open: the address of the other computer is stored once, so a new address breaks the pair; the Windows firewall; the words in the interface when the other computer cannot be reached; a run on two real computers.
