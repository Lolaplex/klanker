---
name: chat-files-and-photos
area: serve
needs: []
accept: a HEIC photo, an xlsx and a 50 MB pdf are dropped into one chat on a phone; all three are readable by the turn and shown in the chat after a reload on another device
surface: web
status: open
evidence: M
provenance: code check klanker@90e1e5c
---

# chat-files-and-photos

Files of any kind and size can be sent, stay with their message on every device and are listed per chat. The run on a real phone is missing.

## Acceptance

Browser test on a phone viewport: add photo, take photo, add file. The turn quotes one fact from each file. A second device shows the same files.

## Notes

External agents get images only when they announce the capability. Files stay blobs of the workspace, never rows in the store.

Done: docx, xlsx and pptx reach the workspace with their ending and can be read; HEIC becomes JPEG in browsers that can decode it (Safari). Up to 8 MB per message travel inside it, larger files are sent ahead and only a nearly full disk refuses them. After a reload the files hang on the message that sent them; the workbench lists them under Files. A 50 MB file was quoted correctly by an external agent and a built-in model on the Mac. Open: the test on a real phone.

A chat that runs on another computer gets files up to 128 MB (`KLANKER_BLOB_MAX_BYTES`), because they pass through memory there; that computer needs this version too.

The person learns about a limit before choosing a file, or there is none. The error names what to do instead.
