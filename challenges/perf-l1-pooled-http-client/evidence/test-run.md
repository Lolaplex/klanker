# Evidence: perf-l1-pooled-http-client

- `Lolaplex/agents-relay#155` merged to `dev` (`bbf595d`, CI 2/2 green): `src/agents_relay/http_pool.py` wired into `channel_client.py` + `tests/test_perf_layer1.py`
- `Lolaplex/klanker` `src/klanker/http_pool.py` wired into `remote_dispatch.py` & `blobfetch.py`
- `.venv/bin/python -m pytest -q -W default tests/test_perf_layer1.py tests/test_remote_dispatch.py tests/test_blob_fetch.py tests/test_e2e_serve.py`: 107/107 combined suite passed
