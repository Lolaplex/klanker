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

Attachments work for png, jpg, gif, webp, pdf, txt, md, json and csv up to 20 MB. HEIC, the default photo format of iPhones, is refused. Text is extracted from pdf and docx only, so spreadsheets and slides arrive unread. There is no place that lists the files of a chat or workspace.

## Acceptance

Browser test on a phone viewport: add photo, take photo, add file. The turn quotes one fact from each file. A second device shows the same files.

## Notes

External agents get images only when they announce the capability. Files stay blobs of the workspace, never rows in the store.

Done: docx, xlsx and pptx reach the workspace with their ending and can be read; HEIC becomes JPEG in browsers that can decode it (Safari). Open: files over 20 MB, attachments after a reload on another device, a list of the files, and the test on a real phone.

The person learns about a limit before choosing a file, or there is none. The error names what to do instead.
