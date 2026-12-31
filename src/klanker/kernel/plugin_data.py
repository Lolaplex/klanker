"""What the plugins that come with klanker keep outside of ``state.*``.

Removing a plugin keeps everything. Only when the person asks to delete the
data as well, ``erase`` takes it away. Accounts elsewhere are disconnected, what
lies with the provider stays there.
"""
from __future__ import annotations

import shutil
from pathlib import Path

from .plugin_home import Home


def _mail(_workspace, home: Home, _spaces: list) -> None:
    from agents_workspace.secrets import delete_secret

    from ..mail import vault_key

    if home.scope == "user":
        delete_secret(vault_key(home.base.name), host=_workspace.host, scope="host")


def _image(_workspace, _home: Home, spaces: list) -> None:
    from ..image_plugin.server import STAGING

    for space in spaces:
        folder = Path(space.dir) / STAGING
        if folder.is_dir():
            shutil.rmtree(folder)


def _calendar(workspace, home: Home, _spaces: list) -> None:
    from agents_calendar.own import Events
    from agents_workspace.secrets import delete_secret

    # Closed first: nobody reads along while the events go.
    (home.base / "calendar-share.json").unlink(missing_ok=True)
    events = Events(home.base / "calendars")
    for name in events.all():
        events.delete(name)  # also on the other computers
    (home.base / "calendar.json").unlink(missing_ok=True)
    if home.scope == "user":
        delete_secret("CALDAV_PASSWORD", host=workspace.host, scope="host")
    else:
        delete_secret("CALDAV_PASSWORD", host=workspace.host, ws=workspace, scope="workspace")


_KEPT = {"mail": _mail, "image": _image, "calendar": _calendar}


def erase(workspace, plugin_id: str, home: Home, spaces: list) -> None:
    """``spaces`` are the workspaces this plugin was there in."""
    kept = _KEPT.get(plugin_id)
    if kept is not None:
        kept(workspace, home, spaces)
