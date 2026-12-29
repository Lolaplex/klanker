---
name: tasks-and-triggers
area: cron
needs: []
accept: "tell me when X changes" said in a chat creates a watch that fires once on a real change, reports into that chat and reaches the phone
surface: any
status: open
evidence: M
provenance: docs/ORCHESTRATION.md, routine.py
---

# tasks-and-triggers

Schedules exist and run on the owner host. What is missing is the everyday form: say it in a chat, see it in one list, get the answer in the same chat. Triggers other than time (mail, file, web page, webhook) are not connected to chats.

## Acceptance

Create, pause and delete from the chat and from the list. A trigger fires while the creating device is off.

## Notes

One mechanism for time and events, the schedule list stays the only list.

Done: "tell me when X changes" for public web pages, files and folders (`watch.py`). It is a routine with the field `watch` in the same list, compared without a model. A change starts one run in the chat that asked, with the model of that chat. Set up and stopped by a real agent.

Open: webhook as a source; mail follows once a mailbox can be connected (`mail-and-connectors`), not with a reader of its own. Seen on a phone.

Seen on real devices: a workspace names one device that runs its schedules. While that device is off, nothing fires, and no other device takes over. The answer to a new reminder now says that another computer must be on.

Personal reminders follow the device of the home workspace now, and a computer that was off learns about a new device when it returns. A server (`KLANKER_ALWAYS_ON`) takes the schedules of a new workspace by itself.

First real run on the server: every reminder that did not come from a chat had failed since 20 November, on every computer, because the history refused its session id. Fixed in agents-traces; a failed run now says why.

A web watch and two reminders made on one computer were fired by the server.

One list for everything planned: "Planned" in the bell, the same three tools in a chat (`planned.py`). Changing and deleting works for entries made on another computer.

2026-12-29 status note: the unconnected `webhook_triggers` module was removed; webhook as a source remains open.
