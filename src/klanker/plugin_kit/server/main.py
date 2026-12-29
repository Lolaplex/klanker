"""What the window cannot do itself: files, programs, the network.

Every function in TOOLS can be called from the window with
``await klanker.call("name", {...})``. It gets the values as keywords and
returns anything JSON can hold. It runs with the rights of the person.
Print nothing to stdout, Klanker reads it.
"""
import json
import platform
import sys


def computer():
    return {"name": platform.node(), "system": platform.system()}


TOOLS = {"computer": computer}


def answer(message):
    method = message["method"]
    if method == "tools/list":
        return {"tools": [{"name": name, "inputSchema": {"type": "object"}} for name in TOOLS]}
    if method == "tools/call":
        params = message["params"]
        try:
            value, failed = json.dumps(TOOLS[params["name"]](**params.get("arguments") or {})), False
        except Exception as exc:
            value, failed = f"{type(exc).__name__}: {exc}", True
        return {"content": [{"type": "text", "text": value}], "isError": failed}
    return {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "plugin", "version": "1"}}


for line in sys.stdin:
    request = json.loads(line)
    if "id" in request:
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": answer(request)}), flush=True)
