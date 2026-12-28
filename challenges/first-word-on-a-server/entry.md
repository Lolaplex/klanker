---
name: first-word-on-a-server
area: serve
needs: []
accept: the first word of a short answer comes as fast from a small server as from a desktop computer, within one second
surface: any
status: landed
evidence: M
provenance: measured between a desktop computer and a small server
---

# first-word-on-a-server

The same short prompt shows its first word after 2 s on a desktop computer and after 9 to 12 s on a small server. The start of the run is visible after 0.3 s, so the time is lost between start and model.

## Acceptance

Time per step from prompt to first word on both, before and after.

## Notes

Three runs on the server, one on the desktop. Whether both used the same model was not checked. Measure the steps before changing anything.

Measured again with the same model on both: the first word comes after 0.65 to 1.0 s on the server and on the desktop (evidence).
