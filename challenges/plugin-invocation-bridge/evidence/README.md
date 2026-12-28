# Evidence

Three example plugins on a running server, clicked through in Chrome, and one real agent turn.

| plugin | result |
| --- | --- |
| tool only | the agent found the tool and answered `2205`, the right number. After uninstalling, without a restart, it answered that it has no such tool |
| tab only | saves a counter in its own scope, the window stays open |
| both | the button in the window calls the plugin's tool and shows its answer |

Switching on without agreeing is refused and shows the program and the stored keys it receives. A window that asks for a function of the core is refused.

`tests/test_plugin_server.py` runs a real small MCP server: agreement, refusal for agents, a changed manifest, two workspaces, stop on switching off.

Found on the way and fixed: a plugin window spoke with the rights of the person who had it open, files it loaded came from the wrong workspace, and every event of the server made the app load all plugin windows again.
