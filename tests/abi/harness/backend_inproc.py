"""In-process reference backend for the abi/v1 conformance matrix."""
from __future__ import annotations

import copy
from typing import Any

from .reference.dispatcher import ReferenceDispatcher, StreamSubscription


class InprocReferenceBackend:
    name = "inproc-fake"

    def __init__(self):
        self.dispatcher = ReferenceDispatcher()
        self.closed = False

    def invoke(self, envelope: dict[str, Any], auth: str | None = None) -> dict[str, Any]:
        # In-process bindings explicitly pass caller metadata.  Unlike the
        # authenticated HTTP transport, this backend must not overwrite it.
        # ``auth`` is accepted only to keep the backend interface uniform;
        # transport credentials do not exist in-process.
        return self.dispatcher.invoke(copy.deepcopy(envelope))

    def subscribe(
        self,
        topics: list[str],
        cursor: str | None = None,
        operation_id: str | None = None,
        fault: str | None = None,
    ) -> StreamSubscription:
        return self.dispatcher.subscribe(topics, cursor=cursor, operation_id=operation_id, fault=fault)

    def host_rpc_register(self, device_id: str, capabilities: list[dict[str, Any]]) -> dict[str, Any]:
        return self.dispatcher.host_rpc_register(device_id, capabilities)

    def host_rpc_disconnect(self, device_id: str) -> None:
        self.dispatcher.host_rpc_disconnect(device_id)

    def unimplemented_verbs(self) -> dict[str, str]:
        return {}

    def close(self) -> None:
        if not self.closed:
            self.closed = True
            self.dispatcher.close()
