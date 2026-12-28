---
name: critic-loop
area: harness
needs: []
accept: a larger change is reviewed by the roles without anyone asking, and only confirmed findings reach the person
surface: any
status: open
evidence: M
provenance: three review roles exist as a local skill outside this repository
---

# critic-loop

The part a person plays today is to raise problems, doubt connections and ask why. Three roles do this on request: system critic, user eye, process and cost guard. They found real bugs, and also false ones, so each finding needs a check.

## Acceptance

Run on ten past changes: how many known problems are found, how many findings are false, and how many tokens a review costs.

## Notes

Generic roles belong here, the taste of one person stays in their own profile. Built on the reviewer role of the orchestrator, not beside it.

Tried twice with a real model: a line in the prompt of the lead does not make it hand a finished change to the reviewer. The line was removed. If the check should happen by itself, the program has to start it, not the prompt.
