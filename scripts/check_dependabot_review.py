"""Verify dependency-only pull requests using trusted GitHub metadata."""

import json
import os
import re
import sys
import tomllib

from find_long_run_result import find_result, request_github


DEPENDABOT_ID = 49699333
KODY_APP_ID = 413034
REVIEW_WORKFLOW = ".github/workflows/dependency-validation.yml"
LOCKS = {
    "package-lock.json": "npm",
    "crates/oreki-core/Cargo.lock": "core",
    "src-tauri/Cargo.lock": "tauri",
}
MANIFESTS = {
    "package.json": ("package-lock.json", {"dependencies", "devDependencies", "optionalDependencies", "peerDependencies"}),
    "crates/oreki-core/Cargo.toml": ("crates/oreki-core/Cargo.lock", {"dependencies", "dev-dependencies", "build-dependencies"}),
    "src-tauri/Cargo.toml": ("src-tauri/Cargo.lock", {"dependencies", "dev-dependencies", "build-dependencies"}),
}
CHECKS = {
    "npm": "npm 安全与许可证",
    "core": "Cargo 安全与许可证 (共享核心)",
    "tauri": "Cargo 安全与许可证 (Tauri)",
}
AUDIT_STEPS = {
    CHECKS["npm"]: "审计锁文件及依赖许可证",
    CHECKS["core"]: "审计锁定 Rust 依赖",
    CHECKS["tauri"]: "审计锁定 Rust 依赖",
}


def github(endpoint, *options, **kwargs):
    reply = request_github(endpoint, *options, **kwargs)
    return json.loads(reply) if reply is not None else None


def paginated(endpoint):
    return github(endpoint, "--paginate", "--slurp")


def bot(account):
    return bool(account and account.get("id") == DEPENDABOT_ID
                and account.get("login") == "dependabot[bot]" and account.get("type") == "Bot")


def stable_manifest(source, path, allowed):
    data = json.loads(source) if path.endswith(".json") else tomllib.loads(source.decode())
    return {key: value for key, value in data.items() if key not in allowed}


def production_npm_dependencies(contents):
    lock = json.loads(contents)
    if lock["lockfileVersion"] != 3:
        raise ValueError("unsupported npm lockfile version")
    packages = lock["packages"]
    root = packages[""]
    requirements = {key: root.get(key, {}) for key in ("dependencies", "optionalDependencies", "peerDependencies")}
    graph = {path: entry for path, entry in packages.items() if path and entry.get("dev") is not True}
    return requirements, graph


def trusted_scope(repository, pr, source):
    number = pr["number"]
    path = f"repos/{repository}/pulls/{number}"
    files = [file for page in paginated(f"{path}/files?per_page=100") for file in page]
    if len(files) != pr["changed_files"] or not files:
        return set()
    changed = {file["filename"] for file in files}
    if any(file["status"] != "modified" for file in files) or not changed.issubset(LOCKS.keys() | MANIFESTS.keys()):
        return set()
    if any(path in changed and lock not in changed for path, (lock, _) in MANIFESTS.items()):
        return set()
    commits = [commit for page in paginated(f"{path}/commits?per_page=100") for commit in page]
    if len(commits) != pr["commits"] or not any(commit["sha"] == source for commit in commits):
        return set()
    if not all(bot(item["author"]) and item["commit"]["verification"]["verified"] is True
               and item["commit"]["verification"]["reason"] == "valid" for item in commits):
        return set()
    return {LOCKS[path] for path in changed if path in LOCKS}


def matching_run(repository, repo_id, workflow, source, base, number, names):
    endpoint = f"repos/{repository}/actions/workflows/{workflow.rsplit('/', 1)[1]}/runs"
    runs = github(endpoint, "--method", "GET", "-f", "event=pull_request", "-f", f"head_sha={source}", "-F", "per_page=50")
    candidates = [
        run for run in runs["workflow_runs"] if run["head_sha"] == source and run["path"] == workflow
        and run["head_repository"]["id"] == repo_id and run["event"] == "pull_request"
        and any(pr["number"] == number and pr["base"]["repo"]["id"] == repo_id
                and pr["base"]["ref"] == "main" and pr["base"]["sha"] == base
                and pr["head"]["sha"] == source for pr in run["pull_requests"])
    ]
    if not candidates:
        return None
    run = max(candidates, key=lambda item: item["id"])
    if run["status"] != "completed" or run["conclusion"] != "success":
        return None
    jobs = paginated(f"repos/{repository}/actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100")
    successes = {
        job["name"] for page in jobs for job in page["jobs"]
        if job["conclusion"] == "success"
        and (job["name"] not in AUDIT_STEPS or any(
            step["name"] == AUDIT_STEPS[job["name"]] and step["conclusion"] == "success"
            for step in job["steps"]
        ))
    }
    return run["id"] if names <= successes else None


def kody_skipped_for_license(repository, source):
    endpoint = f"repos/{repository}/commits/{source}/check-runs?check_name=Kody%20Code%20Review&filter=all&per_page=100"
    receipts = [
        check for page in paginated(endpoint) for check in page["check_runs"]
        if check["head_sha"] == source and check["name"] == "Kody Code Review"
        and check["app"]["id"] == KODY_APP_ID and check["app"]["slug"] == "kody-ai"
    ]
    substantive = [
        check for check in receipts
        if not (check["status"] == "completed" and check["conclusion"] == "skipped"
                and check["output"]["title"] == "Code Review Skipped"
                and check["output"]["summary"] == "No changed files in this pull request.")
    ]
    receipt = max(substantive, key=lambda check: check["id"], default=None)
    return bool(receipt and receipt["status"] == "completed" and receipt["conclusion"] == "skipped"
                and receipt["output"]["title"] == "Code Review Skipped"
                and receipt["output"]["summary"] == "User Not Licensed — Assign seat to user")


def evaluate(repository, repo_id, number, source):
    if not re.fullmatch(r"[0-9a-f]{40}", source) or number < 1:
        raise ValueError("需要有效的 PR 编号和精确 HEAD")
    pr = github(f"repos/{repository}/pulls/{number}")
    if (pr["state"] != "open" or pr["draft"] or not bot(pr["user"]) or pr["head"]["sha"] != source
            or pr["head"]["repo"]["id"] != repo_id or pr["base"]["repo"]["id"] != repo_id or pr["base"]["ref"] != "main"):
        return "ordinary", "", ""
    scope = trusted_scope(repository, pr, source)
    if not scope:
        return "ordinary", "", ""
    if not kody_skipped_for_license(repository, source):
        return "review", "", ""

    waiting = "可信 Dependabot 依赖更新，等待最新主干与完整适用验证。"
    base = github(f"repos/{repository}/branches/main")["commit"]["sha"]
    comparison = github(f"repos/{repository}/compare/{base}...{source}?per_page=1")
    if comparison["merge_base_commit"]["sha"] != base:
        return "waiting", "", waiting
    def read_blob(path, ref):
        return request_github(f"repos/{repository}/contents/{path}?ref={ref}",
                              "-H", "Accept: application/vnd.github.raw")

    for path, (lock, allowed) in MANIFESTS.items():
        if LOCKS[lock] not in scope:
            continue
        if stable_manifest(read_blob(path, base), path, allowed) != stable_manifest(read_blob(path, source), path, allowed):
            return "ordinary", "", ""

    required = {REVIEW_WORKFLOW: {CHECKS[item] for item in scope}}
    if "npm" in scope:
        required[".github/workflows/ci.yml"] = {"Node checks", "Mobile Chromium smoke"}
    if "core" in scope:
        required[".github/workflows/oreki-core-ci.yml"] = {"原生与 WASM 托管节拍验证"}
        required[".github/workflows/web-static-candidate.yml"] = {"构建静态站点和共享 WASM"}
    if "tauri" in scope:
        required[".github/workflows/android-client-ci.yml"] = {"Android 双 ABI Debug APK"}
    if scope & {"core", "tauri"}:
        required[".github/workflows/windows-client-ci.yml"] = {"Windows 安装并验证客户端窗口"}

    runs = [matching_run(repository, repo_id, workflow, source, base, number, names)
            for workflow, names in required.items()]
    if not all(runs):
        return "waiting", "", waiting
    npm_affects_production = "npm" in scope and (
        production_npm_dependencies(read_blob("package-lock.json", base)) !=
        production_npm_dependencies(read_blob("package-lock.json", source))
    )
    if "core" in scope or npm_affects_production:
        run = find_result(repository, repo_id, source, "web", "wasm", require_pass=True)
        if not run:
            return "waiting", "", waiting
        runs.append(run)

    associated = paginated(f"repos/{repository}/commits/{source}/pulls?per_page=100")
    eligible = {item["number"] for page in associated for item in page if item["state"] == "open"
                and item["head"]["sha"] == source and item["base"]["repo"]["id"] == repo_id
                and item["base"]["ref"] == "main"}
    if eligible != {number}:
        return "waiting", "", "此提交的主干 PR 归属不唯一，依赖例外未生效。"
    merge_ref = github(f"repos/{repository}/git/ref/pull/{number}/merge", allow_missing=True)
    if merge_ref is None:
        return "waiting", "", "GitHub 尚未提供该 PR 的测试合并提交。"
    merge_sha = merge_ref["object"]["sha"]
    if not re.fullmatch(r"[0-9a-f]{40}", merge_sha) or merge_sha == source:
        return "waiting", "", waiting
    merge = github(f"repos/{repository}/git/commits/{merge_sha}")
    if [item["sha"] for item in merge["parents"]] != [base, source]:
        return "waiting", "", waiting
    if github(f"repos/{repository}/branches/main")["commit"]["sha"] != base:
        return "waiting", "", waiting
    return "eligible", merge_sha, (
        f"PR #{number} 的独立依赖验证 {runs} 已通过，预检符合许可证例外条件。"
        f"受验 HEAD {source}，主干基线 {base}。"
    )


if __name__ == "__main__":
    repository = os.environ["GITHUB_REPOSITORY"]
    number = int(sys.argv[1])
    source = sys.argv[2]
    decision, subject, summary = evaluate(repository, int(os.environ["GITHUB_REPOSITORY_ID"]), number, source)
    base = github(f"repos/{repository}/git/commits/{subject}")["parents"][0]["sha"] if decision == "eligible" else ""
    print(json.dumps({"decision": decision, "subject": subject, "base": base, "summary": summary}, ensure_ascii=False))
