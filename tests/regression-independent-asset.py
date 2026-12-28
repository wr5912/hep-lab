"""在已登记的独立复核工作区准备固定留出或全量配对输入。"""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tempfile


def digest(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def private_directory(path: Path) -> None:
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or path.resolve() != path or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ValueError("独立评测须使用评测者拥有的私有实体目录")


def private_file(path: Path, *, readonly: bool = False) -> bytes:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                or info.st_mode & (0o277 if readonly else 0o077)):
            raise ValueError("独立留出须为评测者拥有的私有文件")
        return stream.read()


def case_blocks(document: str, catalog: dict, selected: set[str]) -> list[str]:
    lines = document.splitlines(keepends=True)
    blocks = []
    for row in catalog["catalog"]:
        if row["case_id"] not in selected:
            continue
        bounds = catalog["ranges"][row["case_id"]]
        body = "".join(lines[bounds["start_line"]:bounds["end_line"]]).rstrip()
        blocks.append(f"## {row['scene']}\n\n{body}")
    return blocks


def paired_document(parse, development: str, development_ids: list[str], holdout: str) -> str:
    source = parse(development, include_ranges=True)
    reserved = parse(holdout, include_ranges=True)
    selected_ids = [case for case in source["case_ids"] if case in development_ids]
    if set(selected_ids) != set(development_ids) or set(selected_ids) & set(reserved["case_ids"]):
        raise ValueError("开发集缺少选定用例或与留出集重叠")
    blocks = case_blocks(development, source, set(selected_ids)) + case_blocks(holdout, reserved, set(reserved["case_ids"]))
    combined = "# 独立回归评测\n\n" + "\n\n".join(blocks) + "\n"
    catalog = parse(combined)
    expected = {case: source["cases"][case] for case in selected_ids} | reserved["cases"]
    if catalog["case_ids"] != selected_ids + reserved["case_ids"] or catalog["cases"] != expected:
        raise ValueError("配对文档改变了已冻结的用例内容")
    return combined


def write_private(path: Path, content: bytes) -> None:
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400), "wb") as stream:
        stream.write(content)


def stage(args):
    sys.path.insert(0, str(args.program / "packages/host/hep-compute-variants/tools"))
    from evaluation_contract import parse_evaluation

    private_directory(args.data)
    private_directory(args.holdout)
    descriptor = args.data / "workspace.json"
    workspace = json.loads(private_file(descriptor))
    private = workspace.get("privateEvaluation", {})
    origin = private.get("origin_workspace_id")
    approvals = private.get("authorized_manifests")
    if (not re.fullmatch(r"workspace-[a-zA-Z0-9-]+", workspace["id"]) or workspace["id"] == args.origin
            or origin != args.origin or not isinstance(approvals, dict)):
        raise ValueError("独立工作区与交接来源的登记不一致")
    if not re.fullmatch(r"business:security-operations-expert@[a-f0-9]{40}", args.source):
        raise ValueError("当前留出仅适用冻结的本地 Mock 业务来源")
    holdout_manifest = private_file(args.holdout / "manifest.json", readonly=True)
    holdout = private_file(args.holdout / "evaluation.md", readonly=True)
    declared = json.loads(holdout_manifest)
    reserved_ids = parse_evaluation(holdout.decode())["case_ids"]
    if (not isinstance(declared, dict) or digest(holdout_manifest) != args.holdout_manifest_sha256
            or digest(holdout) != args.holdout_sha256 or declared.get("evaluation_file") != "evaluation.md"
            or declared["evaluation_sha256"] != args.holdout_sha256 or reserved_ids != declared["case_ids"]
            or args.holdout_case is not None and sorted(reserved_ids) != sorted(args.holdout_case)):
        raise ValueError("独立留出清单、正文或编号与冻结交接不同")
    content = holdout
    if args.development is not None:
        document = args.development.read_bytes()
        if digest(document) != args.development_sha256 or not args.development_case:
            raise ValueError("开发用例的冻结文档摘要或选定集合不一致")
        content = paired_document(parse_evaluation, document.decode(), args.development_case, holdout.decode()).encode()
    case_ids = parse_evaluation(content.decode())["case_ids"]
    authorization = digest(json.dumps([args.handoff_sha256, args.holdout_manifest_sha256, args.source,
                                       args.development_sha256, case_ids], separators=(",", ":")).encode())
    manifest = json.dumps({"schema_version": 1, "workspace_id": workspace["id"], "origin_workspace_id": origin,
                           "authorization_sha256": authorization, "source_ids": [args.source],
                           "evaluation_sha256": digest(content), "case_ids": case_ids},
                          ensure_ascii=False, indent=2).encode() + b"\n"
    asset = digest(manifest)
    storage = args.data / ".hep"
    local = storage / "state"
    for directory in (storage, local):
        directory.mkdir(mode=0o700, exist_ok=True)
        if not directory.is_dir() or directory.resolve() != directory:
            raise ValueError("独立评测运行目录不应指向其他工作区")
    assets = local / "independent-evaluation"
    assets.mkdir(mode=0o700, exist_ok=True)
    private_directory(assets)
    target = assets / asset
    if target.exists():
        private_directory(target)
        if private_file(target / "manifest.json") != manifest or private_file(target / "evaluation.md") != content:
            raise ValueError("同摘要的已登记资产字节不匹配")
    else:
        temporary = Path(tempfile.mkdtemp(prefix=".staging-", dir=assets))
        try:
            write_private(temporary / "manifest.json", manifest)
            write_private(temporary / "evaluation.md", content)
            temporary.rename(target)
            target.chmod(0o500)
        finally:
            if temporary.exists():
                shutil.rmtree(temporary)
    if approvals.get(asset) != authorization:
        fd, path = tempfile.mkstemp(prefix=".workspace-", dir=args.data)
        temporary = Path(path)
        try:
            approvals[asset] = authorization
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                json.dump(workspace, stream, indent=2, ensure_ascii=False)
                stream.write("\n")
            temporary.replace(descriptor)
        finally:
            temporary.unlink(missing_ok=True)
    return {"workspace_id": workspace["id"], "origin_workspace_id": origin, "manifest_sha256": asset,
            "evaluation_sha256": digest(content), "case_ids": case_ids, "authorization_sha256": authorization}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("data", "program", "holdout"):
        parser.add_argument("--" + key, type=Path, required=True)
    for key in ("origin", "source", "holdout-sha256", "holdout-manifest-sha256", "handoff-sha256"):
        parser.add_argument("--" + key, required=True)
    parser.add_argument("--holdout-case", action="append")
    parser.add_argument("--development", type=Path)
    parser.add_argument("--development-sha256")
    parser.add_argument("--development-case", action="append")
    args = parser.parse_args()
    if not all(re.fullmatch(r"[a-f0-9]{64}", value) for value in (
            args.handoff_sha256, args.holdout_sha256, args.holdout_manifest_sha256)):
        parser.error("交接和独立留出需要有效的 SHA-256 摘要")
    try:
        private_directory(args.data)
        descriptor = os.open(args.data / ".independent-evaluation.lock",
                             os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        with os.fdopen(descriptor, "r+b") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            result = stage(args)
        print(json.dumps(result, ensure_ascii=False))
    except (KeyError, OSError, ValueError) as error:
        parser.exit(1, f"独立评测资产未就绪：{error}\n")


if __name__ == "__main__":
    main()
