# Evidence

With `KLANKER_A2A_DISPATCH=0`:

- the thread list says `answers: false` (`tests/test_a2a_http.py`, `test_the_threads_say_whether_agents_answer`)
- the inbox shows the number of waiting messages and the setting to remove; with answers on it shows nothing (`apps/web/src/a2aThreadsPanel.test.ts`), looked at in phone size with example data
- the doctor warns with the same number (`doctor._waiting_agent_mail`)
