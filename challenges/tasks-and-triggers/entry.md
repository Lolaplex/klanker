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
