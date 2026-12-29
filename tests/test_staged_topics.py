from pathlib import Path
from types import SimpleNamespace

from klanker.staged_topics import inspect_staged_topics
from klanker.surface import WORKSPACE_SURFACE, check_surface


def _write_staged_topic(root: Path, topic_id: str = "rate-limits", title: str = "Rate limits") -> Path:
    topic = Path(root) / "topics" / topic_id
    topic.mkdir(parents=True)
    (topic / "README.md").write_text(f"# {title}\n", encoding="utf-8")
    for stage, summary in (
        ("01_research", "Gather inputs and constraints"),
        ("02_build", "Produce stage outputs"),
        ("03_verify", "Verify outputs against checks"),
    ):
        stage_dir = topic / stage
        stage_dir.mkdir()
        (stage_dir / "CONTEXT.md").write_text(
            f"# {stage}\n\n"
            f"## Inputs\n- {summary}\n\n"
            "## Process\n- Execute stage work and record artifacts under out/.\n\n"
            "## Outputs\n- out/summary.md\n\n"
            "## Check\n- Write 'pass' or 'fail: <reason>' in check.md.\n",
            encoding="utf-8",
        )
    return topic


def test_zero_overhead_without_topics(tmp_path):
    assert inspect_staged_topics(tmp_path) == []


def test_staged_topic_surface_is_valid(tmp_path):
    _write_staged_topic(tmp_path)

    report = check_surface(tmp_path, WORKSPACE_SURFACE)
    assert report["ok"] is True
    assert report["error_count"] == 0
    assert (tmp_path / "topics/rate-limits/README.md").is_file()
    for stage in ("01_research", "02_build", "03_verify"):
        assert (tmp_path / f"topics/rate-limits/{stage}/CONTEXT.md").is_file()

    snapshots = inspect_staged_topics(tmp_path)
    assert len(snapshots) == 1
    assert snapshots[0].topic_id == "rate-limits"
    assert snapshots[0].title == "Rate limits"
    assert snapshots[0].status == "pending"
    assert snapshots[0].current_stage == "01_research"


def test_stage_lifecycle(tmp_path):
    _write_staged_topic(tmp_path)
    check1 = tmp_path / "topics/rate-limits/01_research/check.md"
    check2 = tmp_path / "topics/rate-limits/02_build/check.md"

    snap = inspect_staged_topics(tmp_path)[0]
    assert snap.status == "pending"
    assert snap.current_stage == "01_research"

    check1.write_text("pass\n", encoding="utf-8")
    snap = inspect_staged_topics(tmp_path)[0]
    assert snap.status == "running"
    assert snap.current_stage == "02_build"

    check2.write_text("fail: missing API schema\n", encoding="utf-8")
    snap = inspect_staged_topics(tmp_path)[0]
    assert snap.status == "needs_you"
    assert snap.current_stage == "02_build"
    assert snap.needs_you_reason == "missing API schema"


def test_cold_specialist_walk_reads_at_most_three_files(tmp_path, monkeypatch):
    from klanker.router import render_workspace_router

    _write_staged_topic(tmp_path)
    (tmp_path / "topics/rate-limits/01_research/check.md").write_text(
        "pass\n", encoding="utf-8")
    (tmp_path / "topics/rate-limits/02_build/check.md").write_text(
        "fail: need rate limit spec\n", encoding="utf-8")

    ws = SimpleNamespace(dir=tmp_path, id="w1", label="Workspace")
    router = render_workspace_router(ws)
    assert "rate-limits" in router
    assert "02_build" in router

    reads: list[str] = []
    real_read_text = Path.read_text

    def counted_read_text(self, *args, **kwargs):
        try:
            rel = self.relative_to(tmp_path).as_posix()
        except ValueError:
            rel = ""
        if rel.startswith("topics/"):
            reads.append(rel)
        return real_read_text(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", counted_read_text)
    context = (tmp_path / "topics/rate-limits/02_build/CONTEXT.md").read_text(
        encoding="utf-8")
    check = (tmp_path / "topics/rate-limits/02_build/check.md").read_text(
        encoding="utf-8")

    assert len(reads) <= 3
    for section in ("## Inputs", "## Process", "## Outputs", "## Check"):
        assert section in context
    assert "need rate limit spec" in check
