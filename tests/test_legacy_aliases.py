"""Warning-scoped coverage for inherited aliases klanker can surface."""

import pytest


def test_gateway_config_alias_warns():
    import agents_relay.config as config

    with pytest.warns(DeprecationWarning, match="GatewayConfig is deprecated"):
        assert config.GatewayConfig is config.RelayConfig
