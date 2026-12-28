# Evidence

Three short prompts in one new chat, the same built-in model on both, seconds after sending. Server: 2 cores, 4 GB, eight other services running.

| step | server | desktop |
| --- | --- | --- |
| run started | 0.05, 0.02, 0.06 | 0.24, 0.16, 0.09 |
| tools and rules ready | 0.31, 0.43, 0.19 | 0.45, 0.24, 0.19 |
| first word | 0.98, 0.99, 0.65 | 1.01, 0.65, 0.70 |
| done | 1.05, 1.04, 0.79 | 1.05, 0.70, 0.71 |

Measured on the machine itself, so the way over the network (about 20 ms here) is not included. External agents start their own program and were not measured.
