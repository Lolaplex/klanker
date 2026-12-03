"""Unit tests for scripts/check_public_hygiene.py."""

import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import check_public_hygiene as gate  # noqa: E402


def write(root: Path, rel: str, content: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding="utf-8")


def scan(root: Path, rels: list[str], denylist=None):
    violations, _ = gate.scan_files(str(root), rels, denylist=denylist)
    return violations


def test_clean_files_pass(tmp_path):
    write(tmp_path, "src/klanker/ok.py", 'url = "http://127.0.0.1:8787"\n')
    write(tmp_path, "docs/guide.md", "clone to `/home/dev/projects` and hack\n")
    rels = ["src/klanker/ok.py", "docs/guide.md"]
    assert scan(tmp_path, rels) == []


def test_windows_home_path_fails(tmp_path):
    user = "jdoe"
    write(tmp_path, "docs/note.md", f"see `C:\\Users\\{user}\\code` for details\n")
    violations = scan(tmp_path, ["docs/note.md"])
    assert len(violations) == 1
    assert user in violations[0]


def test_posix_home_path_fails(tmp_path):
    user = "jdoe"
    write(tmp_path, "docs/note.md", f"mount /home/{user}/work somewhere\n")
    violations = scan(tmp_path, ["docs/note.md"])
    assert len(violations) == 1
    assert user in violations[0]


def test_placeholder_users_pass(tmp_path):
    write(
        tmp_path,
        "docs/note.md",
        "examples: `C:\\Users\\alice\\code` and `/home/runner/work` and `/Users/bob/x`\n",
    )
    assert scan(tmp_path, ["docs/note.md"]) == []


def test_workflow_deploy_secret_fails(tmp_path):
    write(
        tmp_path,
        ".github/workflows/deploy.yml",
        "env:\n  VPS_SSH_KEY: ${{ secrets.X }}\n",
    )
    violations = scan(tmp_path, [".github/workflows/deploy.yml"])
    assert any("VPS_SSH_KEY" in v for v in violations)


def test_workflow_public_ip_fails(tmp_path):
    ip = "203.0.114." + "5"
    write(
        tmp_path,
        ".github/workflows/deploy.yml",
        "run: curl https://" + ip + "/health\n",
    )
    violations = scan(tmp_path, [".github/workflows/deploy.yml"])
    assert any(ip in v for v in violations)


def test_doc_net_and_loopback_pass(tmp_path):
    write(
        tmp_path,
        ".github/workflows/deploy.yml",
        "run: |\n  curl https://198.51.100.1/x\n  curl http://127.0.0.1:8787/y\n",
    )
    assert scan(tmp_path, [".github/workflows/deploy.yml"]) == []


def test_denylist_hit_fails_without_leaking_term(tmp_path):
    write(tmp_path, "docs/note.md", "mirror at https://app.secret-corp-domain.test nightly\n")
    violations = scan(tmp_path, ["docs/note.md"], denylist=["secret-corp-domain"])
    assert len(violations) == 1
    assert "PRIVACY_DENYLIST entry #0" in violations[0]
    assert "secret-corp-domain" not in violations[0]
    assert "secret-corp-domain" not in "\n".join(violations)


def test_denylist_env_parsing():
    terms = gate.parse_denylist({"PRIVACY_DENYLIST": "alpha\nbeta| gamma \n"})
    assert terms == ["alpha", "beta", "gamma"]


def test_actual_repo_is_clean():
    result = subprocess.run(
        [sys.executable, "scripts/check_public_hygiene.py"],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}"
    assert "public-hygiene OK" in result.stdout


def test_double_escaped_windows_home_path_fails(tmp_path):
    user = "jdoe"
    bs = chr(92)
    write(
        tmp_path,
        "docs/note.md",
        "see C:" + bs * 2 + "Users" + bs * 2 + user + bs * 2 + "code\n",
    )
    violations = scan(tmp_path, ["docs/note.md"])
    assert len(violations) == 1
    assert user in violations[0]


def test_bare_home_paths_without_trailing_slash_fail(tmp_path):
    user = "jdoe"
    bs = chr(92)
    write(
        tmp_path,
        "docs/note.md",
        "win C:" + bs + "Users" + bs + user + "\nposix /home/" + user + "\n",
    )
    violations = scan(tmp_path, ["docs/note.md"])
    assert len(violations) == 2
    assert all(user in v for v in violations)


def test_scripts_and_dockerfile_coolify_deploy_coupling_fail(tmp_path):
    write(tmp_path, "scripts/deploy.sh", "export COOLIFY_API_TOKEN=token\n")
    write(tmp_path, "Dockerfile", "ENV COOLIFY_API_URL=https://coolify.example\n")
    violations = scan(tmp_path, ["scripts/deploy.sh", "Dockerfile"])
    assert any("COOLIFY_API_TOKEN" in v for v in violations)
    assert any("COOLIFY_API_URL" in v for v in violations)


def test_hygiene_checker_and_tests_exempt_from_deploy_self_scan(tmp_path):
    write(tmp_path, "scripts/check_public_hygiene.py", "COOLIFY_API_TOKEN\n")
    write(tmp_path, "tests/test_public_hygiene.py", "COOLIFY_API_URL\n")
    assert scan(tmp_path, [
        "scripts/check_public_hygiene.py",
        "tests/test_public_hygiene.py",
    ]) == []


def test_user_at_public_ip_fails_in_scripts(tmp_path):
    ip = "203.0.114." + "5"
    write(tmp_path, "scripts/deploy.sh", "ssh deploy@" + ip + " hostname\n")
    violations = scan(tmp_path, ["scripts/deploy.sh"])
    assert any(ip in v for v in violations)


def test_changelog_still_scanned_for_operator_denylist(tmp_path):
    write(tmp_path, "CHANGELOG.md", "mirror secret-corp-domain in old notes\n")
    violations = scan(tmp_path, ["CHANGELOG.md"], denylist=["secret-corp-domain"])
    assert len(violations) == 1
    assert "PRIVACY_DENYLIST entry #0" in violations[0]
