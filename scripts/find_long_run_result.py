"""Find a completed long run with verified, reusable terminal evidence."""

import argparse
from hashlib import sha256
from io import BytesIO
import json
import os
import re
import subprocess
import sys
from zlib import error as InvalidCompressedData
from zipfile import BadZipFile, ZipFile


MAX_ARCHIVE_BYTES = 1_048_576
TERMINAL_RESULTS = {"GAMEEND-PASS", "PACING-FAIL", "TIMEOUT-FAIL", "GAMEEND-FAIL", "POST-ENDGAME-FAIL"}
WORKFLOW_PATHS = {
    "web": ".github/workflows/gameplay-long-run.yml",
    "android-webview": ".github/workflows/android-client-ci.yml",
}


def request_github(endpoint, *options, allow_missing=False):
    response = subprocess.run(
        ["gh", "api", *options, endpoint], capture_output=True, timeout=30, check=False,
    )
    if response.returncode == 0:
        return response.stdout
    detail = response.stderr.decode("utf-8", errors="replace").strip()
    if allow_missing and re.search(r"\(HTTP (?:404|410)\)$", detail):
        print(f"GitHub 对象已不可用：{endpoint}", file=sys.stderr)
        return None
    raise RuntimeError(f"GitHub 查询失败：{endpoint}：{detail}")


def proves_result(archive, digest, run_id, source, platform, backend, *, require_pass=False, wasm_sha256=None):
    if len(archive) > MAX_ARCHIVE_BYTES or "sha256:" + sha256(archive).hexdigest() != digest:
        return False
    try:
        with ZipFile(BytesIO(archive)) as package:
            if package.namelist() != ["summary.json"] or package.getinfo("summary.json").file_size > MAX_ARCHIVE_BYTES:
                return False
            summary = json.loads(package.read("summary.json"))
        configuration = summary["runConfiguration"]
        environment = summary["environment"]
        if (summary["source"]["sha"] != source or summary["source"]["dirtyTracked"] != ""
                or environment["actionsRunId"] != str(run_id) or environment["platform"] != platform
                or configuration["hostingBackend"] != backend or summary["freshness"]["verified"] is not True
                or not summary["timing"]["endIso"] or summary["timing"]["maxWallSeconds"] != 10_800
                or summary["result"] not in TERMINAL_RESULTS):
            return False
        if require_pass:
            gates = summary["gates"]
            confirm = summary["confirm"]
            game_end_seconds = summary["timing"]["gameEndWallSeconds"]
            # 长跑证明实际终局与持续观察。节奏全程、终局后存档等独立验收由发布回执证明。
            if (summary["result"] != "GAMEEND-PASS" or gates["endgame"] != "PASS"
                    or not 4_200 <= gates["firstReality"]["wallSeconds"] <= game_end_seconds <= 10_800
                    or any(gates[gate] not in {"PASS", "NOT RUN"} for gate in ("pacing", "postEndgame"))
                    or not 120 <= confirm["requiredSeconds"] <= confirm["observedSeconds"]
                    or confirm["regressions"] != 0):
                return False
        if backend == "wasm" and not re.fullmatch("[0-9a-f]{64}", configuration["wasmSha256"]):
            return False
        if wasm_sha256 is not None and configuration["wasmSha256"] != wasm_sha256:
            return False
        if platform == "android-webview":
            android = summary["android"]
            return (android["freshInstall"] is True and android["sourceSha"] == source
                    and android["wasmSha256"] == configuration["wasmSha256"]
                    and re.fullmatch("[0-9a-f]{64}", android["apkSha256"]) is not None)
        return True
    except (BadZipFile, InvalidCompressedData, EOFError, KeyError, TypeError, ValueError, RuntimeError):
        return False


def find_result(repository, repository_id, source, platform, backend, *,
                require_pass=False, expected_run_id=None, wasm_sha256=None):
    if platform == "android-webview" and backend != "wasm":
        raise ValueError("Android 长跑仅支持 WASM")
    name = (f"android-long-run-verdict-{source}" if platform == "android-webview"
            else f"web-long-run-verdict-{backend}-{source}")
    pages = json.loads(request_github(f"repos/{repository}/actions/artifacts?name={name}&per_page=100",
                           "--paginate", "--slurp"))
    for page in pages:
        for artifact in page["artifacts"]:
            candidate = artifact.get("workflow_run") or {}
            if (artifact["name"] != name or artifact["expired"] is not False
                    or candidate.get("head_sha") != source or candidate.get("repository_id") != repository_id
                    or candidate.get("head_repository_id") != repository_id
                    or not 0 < artifact["size_in_bytes"] <= MAX_ARCHIVE_BYTES):
                continue
            run_id = candidate["id"]
            if expected_run_id is not None and run_id != expected_run_id:
                continue
            producer = request_github(f"repos/{repository}/actions/runs/{run_id}", allow_missing=True)
            if producer is None:
                continue
            run = json.loads(producer)
            if (run["repository"]["id"] != repository_id or run["head_repository"]["id"] != repository_id
                    or run["head_sha"] != source or run["path"] != WORKFLOW_PATHS[platform]
                    or run["event"] not in {"push", "workflow_dispatch"} or run["status"] != "completed"
                    or run["conclusion"] not in ({"success"} if require_pass else {"success", "failure"})):
                continue
            archive = request_github(f"repos/{repository}/actions/artifacts/{artifact['id']}/zip",
                                     allow_missing=True)
            if archive is not None and proves_result(archive, artifact.get("digest"), run_id, source, platform,
                                                      backend, require_pass=require_pass, wasm_sha256=wasm_sha256):
                return run_id
    return None


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source")
    parser.add_argument("platform", choices=WORKFLOW_PATHS)
    parser.add_argument("backend", choices=("default", "wasm"))
    parser.add_argument("--release-run-id", type=int)
    parser.add_argument("--release-wasm-sha256")
    args = parser.parse_args()
    if not re.fullmatch("[0-9a-f]{40}", args.source):
        parser.error("源码 SHA 无效")
    release = args.release_run_id is not None or args.release_wasm_sha256 is not None
    if release and (not args.release_run_id or args.release_run_id < 0 or args.backend != "wasm"
                    or not re.fullmatch("[0-9a-f]{64}", args.release_wasm_sha256 or "")):
        parser.error("发布核验要求有效的 WASM SHA-256 与长跑 Run ID")
    result = find_result(os.environ["GITHUB_REPOSITORY"], int(os.environ["GITHUB_REPOSITORY_ID"]),
                         args.source, args.platform, args.backend, require_pass=release,
                         expected_run_id=args.release_run_id, wasm_sha256=args.release_wasm_sha256)
    if result is not None:
        print(result)
    elif release:
        parser.exit(1, "发布制品缺少同一 WASM 的合格真实新档长跑回执\n")
