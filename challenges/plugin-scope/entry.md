---
name: plugin-scope
area: serve
needs: [plugin-web-shell-host]
accept: build an app on one computer → it is there on the owner's other computers and in the scope that was decided; a program it brings starts on each computer only after a yes given for that computer
surface: web
status: open
evidence: D
provenance: src/klanker/kernel/plugins.py
---

# plugin-scope

Whose is a plugin: the person's, the computer's, or the workspace's? Today it
lies in one workspace on one computer. What it saves (`klanker.save`) follows
the workspace to every computer, the plugin itself does not.

## Acceptance

The scope is decided by the maintainer and written down here. A plugin built
or switched on in one place shows up where the decision says, and nowhere else.
The agreement to run a program never travels: every computer asks for itself.
