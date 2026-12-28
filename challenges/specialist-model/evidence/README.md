# Two jobs on two models

A running server, the choice for helpers set through `/v1/model` with
`scope=helpers`, then one job each without a model of its own.

| choice | job ran on | result |
| --- | --- | --- |
| external agent, `swe-2-1` | the agent | done after 12 s |
| built-in, `deepseek-v4.1-flash` | that model, it named itself | done after 6 s |

The choice was cleared afterwards and the model of the chat had not changed.

Tests: `tests/test_job_results.py::test_helpers_run_on_the_model_a_person_set_for_them`,
`apps/web/src/modelPickerDrill.test.tsx` (model for helpers).
