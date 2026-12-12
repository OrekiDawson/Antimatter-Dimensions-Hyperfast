"""Dependency-only exemptions depend on verified metadata and official gates."""
import sys
from pathlib import Path
from unittest import TestCase, mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from check_dependabot_review import evaluate, kody_skipped_for_license, matching_run, stable_manifest, trusted_scope


REPO = "OrekiDawson/Antimatter-Dimensions-Hyperfast"
REPO_ID = 1457557422
SOURCE = "a" * 40
BOT = {"id": 49699333, "login": "dependabot[bot]", "type": "Bot"}


class DependabotReviewTests(TestCase):
    def test_account_identity_is_bound_to_the_github_id(self):
        spoof = {"state": "open", "draft": False, "user": {**BOT, "id": 9}}
        with mock.patch("check_dependabot_review.github", return_value=spoof):
            self.assertEqual(evaluate(REPO, REPO_ID, 20, SOURCE), ("ordinary", "", ""))

    def test_exact_bot_commit_and_manifest_lock_scope(self):
        pr = {"number": 20, "changed_files": 2, "commits": 1}
        files = [{"filename": name, "status": "modified"} for name in ("package.json", "package-lock.json")]
        commit = {"sha": SOURCE, "author": BOT, "commit": {"verification": {"verified": True, "reason": "valid"}}}
        with mock.patch("check_dependabot_review.paginated", side_effect=[[files], [[commit]]]):
            self.assertEqual(trusted_scope(REPO, pr, SOURCE), {"npm"})
        with mock.patch("check_dependabot_review.paginated", return_value=[[files[0], {
            "filename": ".github/workflows/deploy.yml", "status": "modified",
        }]]):
            self.assertEqual(trusted_scope(REPO, pr, SOURCE), set())
        with mock.patch("check_dependabot_review.paginated", side_effect=[[files], [[{**commit, "sha": "b"*40}]]]):
            self.assertEqual(trusted_scope(REPO, pr, SOURCE), set())

    def test_manifest_keeps_scripts_and_cargo_package_version(self):
        first = b'{"scripts":{"build":"node build.js"},"devDependencies":{"foo":"1.0.0"}}'
        second = b'{"scripts":{"build":"node changed.js"},"devDependencies":{"foo":"1.0.1"}}'
        self.assertNotEqual(stable_manifest(first, "package.json", {"devDependencies"}),
                            stable_manifest(second, "package.json", {"devDependencies"}))
        cargo = b'[package]\nversion="0.1.0"\n[dependencies]\nfoo="2"'
        self.assertEqual(stable_manifest(cargo, "Cargo.toml", {"dependencies"}), {"package": {"version": "0.1.0"}})

    def test_only_latest_substantive_official_license_skip_qualifies(self):
        license_skip = {
            "id": 11, "head_sha": SOURCE, "name": "Kody Code Review",
            "app": {"id": 413034, "slug": "kody-ai"}, "status": "completed", "conclusion": "skipped",
            "output": {"title": "Code Review Skipped", "summary": "User Not Licensed — Assign seat to user"},
        }
        duplicate = {
            **license_skip, "id": 12,
            "output": {**license_skip["output"], "summary": "No changed files in this pull request."},
        }
        failed = {**license_skip, "id": 13, "conclusion": "failure"}
        foreign = {**license_skip, "id": 14, "app": {"id": 99, "slug": "kody-ai"}}
        with mock.patch("check_dependabot_review.paginated") as read:
            for checks, expected in (
                ([], False), ([foreign], False), ([license_skip, duplicate], True),
                ([license_skip, duplicate, failed, foreign], False),
                ([{**license_skip, "head_sha": "b" * 40}], False),
            ):
                with self.subTest(checks=checks):
                    read.return_value = [{"check_runs": checks}]
                    self.assertEqual(kody_skipped_for_license(REPO, SOURCE), expected)

    def test_real_pr_gates_follow_dependency_impact(self):
        import json

        base = "b" * 40
        pr = {
            "state": "open", "draft": False, "user": BOT, "head": {"sha": SOURCE, "repo": {"id": REPO_ID}},
            "base": {"ref": "main", "repo": {"id": REPO_ID}},
        }

        def 读取模拟文件内容(接口路径, *_额外参数):
            if "/package-lock.json?" not in 接口路径:
                return b"{}" if "/package.json?" in 接口路径 else b"[package]"
            version = "1.0.1" if 接口路径.endswith(SOURCE) else "1.0.0"
            lock = {"lockfileVersion": 3, "packages": {
                "": {"devDependencies": {"test-runner": version}},
                "node_modules/test-runner": {"dev": True, "version": version},
                "node_modules/number-engine": {"version": version if production_change else "1.0.0"},
            }}
            return json.dumps(lock).encode()

        cases = [
            ({"npm"}, False, set(), False),
            ({"npm"}, True, set(), True),
            ({"core"}, False, {"Windows 安装并验证客户端窗口"}, True),
            ({"tauri"}, False, {"Windows 安装并验证客户端窗口", "Android 双 ABI Debug APK"}, False),
        ]
        with (mock.patch("check_dependabot_review.github") as github,
              mock.patch("check_dependabot_review.request_github", side_effect=读取模拟文件内容),
              mock.patch("check_dependabot_review.trusted_scope") as select_scope,
              mock.patch("check_dependabot_review.matching_run", return_value=12) as checks,
              mock.patch("check_dependabot_review.find_result") as long_run,
              mock.patch("check_dependabot_review.kody_skipped_for_license", return_value=True)):
            for scope, production_change, client_checks, requires_long_run in cases:
                with self.subTest(scope=scope, production_change=production_change):
                    github.side_effect = [
                        pr, {"commit": {"sha": base}}, {"merge_base_commit": {"sha": base}},
                        {"object": {"sha": "c" * 40}}, {"parents": [{"sha": base}, {"sha": SOURCE}]},
                    ]
                    select_scope.return_value = scope
                    checks.reset_mock()
                    long_run.reset_mock(return_value=True)
                    long_run.return_value = None
                    attached = {
                        "number": 20, "state": "open", "head": {"sha": SOURCE},
                        "base": {"ref": "main", "repo": {"id": REPO_ID}},
                    }
                    with mock.patch("check_dependabot_review.paginated", return_value=[[attached]]):
                        decision, merge_sha, _ = evaluate(REPO, REPO_ID, 20, SOURCE)
                    client_jobs = set().union(*(call.args[-1] for call in checks.call_args_list
                                                if call.args[2].endswith(("android-client-ci.yml", "windows-client-ci.yml"))))
                    self.assertEqual(client_jobs, client_checks)
                    if requires_long_run:
                        self.assertEqual(decision, "waiting")
                        long_run.assert_called_once_with(REPO, REPO_ID, SOURCE, "web", "wasm", require_pass=True)
                    else:
                        self.assertEqual(decision, "eligible")
                        self.assertEqual(merge_sha, "c" * 40)
                        long_run.assert_not_called()

    def test_dependency_run_requires_actual_audit_step_and_current_base(self):
        base = "b" * 40
        workflow = ".github/workflows/dependency-validation.yml"
        job_name = "Cargo 安全与许可证 (共享核心)"
        job = {"name": job_name, "conclusion": "success", "steps": [
            {"name": "此清单没有相关变更", "conclusion": "success"},
        ]}
        association = {
            "number": 20, "head": {"sha": SOURCE},
            "base": {"ref": "main", "sha": base, "repo": {"id": REPO_ID}},
        }
        run = {
            "head_sha": SOURCE, "head_repository": {"id": REPO_ID}, "path": workflow, "event": "pull_request",
            "status": "completed", "conclusion": "success", "id": 33, "run_attempt": 2, "pull_requests": [association],
        }
        with (mock.patch("check_dependabot_review.github", return_value={"workflow_runs": [run]}),
              mock.patch("check_dependabot_review.paginated", return_value=[{"jobs": [job]}]) as jobs):
            self.assertIsNone(matching_run(REPO, REPO_ID, workflow, SOURCE, base, 20, {job_name}))
            job["steps"] = [{"name": "审计锁定 Rust 依赖", "conclusion": "success"}]
            self.assertEqual(matching_run(REPO, REPO_ID, workflow, SOURCE, base, 20, {job_name}), 33)
            jobs.assert_called_with(f"repos/{REPO}/actions/runs/33/attempts/2/jobs?per_page=100")
            self.assertIsNone(matching_run(REPO, REPO_ID, workflow, SOURCE, "d" * 40, 20, {job_name}))

    def test_missing_test_merge_waits_and_access_errors_fail(self):
        base = "b" * 40
        pr = {
            "state": "open", "draft": False, "user": BOT, "head": {"sha": SOURCE, "repo": {"id": REPO_ID}},
            "base": {"ref": "main", "repo": {"id": REPO_ID}},
        }
        attached = [{**pr, "number": 20}]
        with (mock.patch("check_dependabot_review.github") as api,
              mock.patch("check_dependabot_review.paginated", return_value=[attached]),
              mock.patch("check_dependabot_review.request_github", return_value=b"[package]"),
              mock.patch("check_dependabot_review.trusted_scope", return_value={"tauri"}),
              mock.patch("check_dependabot_review.matching_run", return_value=12),
              mock.patch("check_dependabot_review.kody_skipped_for_license", return_value=True)):
            primary = [pr, {"commit": {"sha": base}}, {"merge_base_commit": {"sha": base}}]
            api.side_effect = [*primary, None]
            self.assertEqual(evaluate(REPO, REPO_ID, 20, SOURCE)[0], "waiting")
            api.assert_called_with(f"repos/{REPO}/git/ref/pull/20/merge", allow_missing=True)
            api.side_effect = [*primary, RuntimeError("HTTP 403")]
            with self.assertRaisesRegex(RuntimeError, "HTTP 403"):
                evaluate(REPO, REPO_ID, 20, SOURCE)

    def test_long_run_requires_a_legitimate_in_budget_pass(self):
        from hashlib import sha256
        from io import BytesIO
        import json
        from zipfile import ZipFile
        from find_long_run_result import proves_result

        summary = {
            "source": {"sha": SOURCE, "dirtyTracked": ""},
            "environment": {"actionsRunId": "3", "platform": "web"},
            "runConfiguration": {"hostingBackend": "wasm", "wasmSha256": "0" * 64},
            "timing": {"endIso": "now", "maxWallSeconds": 10_800, "gameEndWallSeconds": 10_799},
            "freshness": {"verified": True},
            "gates": {
                "pacing": "NOT RUN", "endgame": "PASS", "postEndgame": "NOT RUN",
                "firstReality": {"status": "PASS-BAND", "wallSeconds": 4_450},
            },
            "confirm": {"requiredSeconds": 120, "observedSeconds": 120, "regressions": 0},
            "result": "GAMEEND-PASS",
        }

        def check(required=True):
            buffer = BytesIO()
            with ZipFile(buffer, "w") as archive:
                archive.writestr("summary.json", json.dumps(summary))
            raw = buffer.getvalue()
            return proves_result(raw, "sha256:" + sha256(raw).hexdigest(), 3, SOURCE, "web", "wasm",
                                 require_pass=required)

        self.assertTrue(check())
        summary["timing"]["gameEndWallSeconds"] = 10_801
        self.assertFalse(check())
        summary["result"] = "PACING-FAIL"
        self.assertFalse(check())
        self.assertTrue(check(required=False))
