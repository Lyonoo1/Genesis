import asyncio
import os
import subprocess
from pathlib import Path
from typing import Optional, Any
from fastapi import APIRouter, Query, HTTPException, Depends
from pydantic import BaseModel, Field
from core.env_sanitizer import build_sanitized_subprocess_env
from core.security import get_current_user, AuthenticatedUser
from core.workspace_guard import is_forbidden_workspace_path
from services.chat_service import chat_service
from services.workspace_tool_executor import WorkspaceToolExecutor
from services.workspace.patch_reverter import PatchConflictError, SafePatchReverter

router = APIRouter(prefix="/workspace", tags=["workspace"])

IGNORE_NAMES = {
    ".git",
    "node_modules",
    ".next",
    "__pycache__",
    ".venv",
    "venv",
    "dist",
    "build",
    "release",
    "out",
    ".DS_Store",
    ".turbo",
    ".cache",
    ".output",
    ".genesis_outputs",
    ".idea",
    ".vscode",
}

IGNORE_EXTS = {
    ".pyc",
    ".pyo",
    ".pyd",
    ".exe",
    ".dll",
    ".so",
    ".dylib",
    ".class",
    ".jar",
    ".zip",
    ".tar",
    ".gz",
    ".7z",
    ".rar",
    ".dmg",
    ".iso",
    ".bin",
    ".o",
    ".a",
}


class WorkspaceFileWriteRequest(BaseModel):
    path: str = Field(..., description="文件相对路径")
    content: str = Field(..., description="文件内容")
    session_id: Optional[str] = Field(default=None, description="会话ID")
    project_id: Optional[str] = Field(default=None, description="项目ID")
    overwrite: bool = Field(default=True, description="是否覆写")


def build_file_tree(
    base_dir: Path,
    current_dir: Path,
    max_depth: int = 5,
    depth: int = 0,
    count_ref: Optional[list[int]] = None,
    max_nodes: int = 2000,
) -> list[dict[str, Any]]:
    if count_ref is None:
        count_ref = [0]

    if depth > max_depth or count_ref[0] >= max_nodes or not current_dir.exists() or not current_dir.is_dir():
        return []

    nodes: list[dict[str, Any]] = []
    try:
        entries = sorted(os.scandir(current_dir), key=lambda e: (not e.is_dir(), e.name.lower()))
    except (PermissionError, OSError):
        return []

    for entry in entries:
        if count_ref[0] >= max_nodes:
            break

        if (
            entry.name in IGNORE_NAMES
            or entry.name.startswith(".")
            or entry.name.endswith(".app")
            or any(entry.name.lower().endswith(ext) for ext in IGNORE_EXTS)
        ):
            continue

        rel_path = os.path.relpath(entry.path, base_dir).replace(os.sep, "/")
        if entry.is_dir(follow_symlinks=False):
            count_ref[0] += 1
            children = build_file_tree(base_dir, Path(entry.path), max_depth, depth + 1, count_ref, max_nodes)
            nodes.append({
                "name": entry.name,
                "path": rel_path,
                "kind": "directory",
                "children": children,
            })
        elif entry.is_file(follow_symlinks=False):
            count_ref[0] += 1
            size = 0
            try:
                size = entry.stat().st_size
            except OSError:
                pass
            nodes.append({
                "name": entry.name,
                "path": rel_path,
                "kind": "file",
                "size": size,
            })

    return nodes


SEARCH_IGNORE_DIRS = (
    IGNORE_NAMES
    | WorkspaceToolExecutor.EXCLUDED_SEARCH_DIRS
    | {
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".next",
        "out",
        "dist",
        "build",
        "node_modules",
        ".git",
        "__pycache__",
        ".venv",
        "venv",
        ".turbo",
        ".cache",
        "coverage",
        ".genesis",
        ".idea",
        ".vscode",
        ".nuxt",
        ".output",
        ".genesis_outputs",
        "target",
        "vendor",
        ".gemini",
        "release",
    }
)


def _is_within_root(p: Path, root: Path) -> bool:
    try:
        resolved = p.resolve()
        return resolved == root or resolved.is_relative_to(root)
    except OSError:
        return False


def _is_subsequence(needle: str, haystack: str) -> bool:
    if not needle:
        return True
    it = iter(haystack)
    return all(ch in it for ch in needle)


def _score_search_candidate(rel_path: str, name: str, q_lower: str) -> Optional[int]:
    if not q_lower:
        depth = rel_path.count("/")
        return max(1, 50 - depth * 5)
    name_lower = name.lower()
    rel_lower = rel_path.lower()
    if rel_lower == q_lower:
        return 110
    if name_lower == q_lower:
        return 100
    if name_lower.startswith(q_lower):
        return 90
    if q_lower in name_lower:
        return 80
    if q_lower in rel_lower:
        return 70
    if _is_subsequence(q_lower, name_lower):
        return 55
    if _is_subsequence(q_lower, rel_lower):
        return 45
    return None


def _flatten_bridge_tree_nodes(
    nodes: list[dict[str, Any]],
    out: list[dict[str, Any]],
    max_items: int = 6000,
) -> None:
    for node in nodes:
        if len(out) >= max_items:
            return
        if not isinstance(node, dict):
            continue
        name = str(node.get("name") or "")
        path = str(node.get("path") or name).replace("\\", "/").lstrip("./")
        raw_kind = str(node.get("kind") or "file").lower()
        item_kind = "folder" if raw_kind in ("directory", "folder", "dir") else "file"
        if name in SEARCH_IGNORE_DIRS or name == ".DS_Store" or name.endswith(".app"):
            continue
        if item_kind == "file" and any(name.lower().endswith(ext) for ext in IGNORE_EXTS):
            continue
        if path:
            out.append(
                {
                    "path": path,
                    "name": name or Path(path).name,
                    "kind": item_kind,
                    "size": node.get("size"),
                }
            )
        children = node.get("children")
        if isinstance(children, list) and children:
            _flatten_bridge_tree_nodes(children, out, max_items=max_items)


@router.get("/search_paths", summary="毫秒级工作区相对路径模糊搜索")
async def search_workspace_paths(
    q: str = Query(default="", max_length=200, description="模糊搜索关键词"),
    limit: int = Query(default=30, ge=1, le=100, description="最大返回条数"),
    kind: str = Query(default="any", pattern="^(any|file|folder)$", description="条目类型过滤"),
    session_id: Optional[str] = Query(default=None, description="会话ID"),
    project_id: Optional[str] = Query(default=None, description="项目ID"),
    user: AuthenticatedUser = Depends(get_current_user),
):
    ws_info = await chat_service.resolve_workspace_info(
        user_id=user.id,
        session_id=session_id,
        project_id=project_id,
    )
    ws_root = str(ws_info["workspace_root"])
    is_bound = bool(ws_info.get("bound", True))
    workspace_mode = str(ws_info.get("workspace_mode", "bound"))
    q_lower = q.strip().lower()

    def _rank_candidates(candidates: list[dict[str, Any]], scanned_truncated: bool) -> dict[str, Any]:
        scored: list[tuple[tuple[int, int, int, str], dict[str, Any]]] = []
        for entry in candidates:
            entry_kind = entry["kind"]
            if kind != "any" and entry_kind != kind:
                continue
            score = _score_search_candidate(entry["path"], entry["name"], q_lower)
            if score is None:
                continue
            depth = entry["path"].count("/")
            sort_key = (
                -score,
                depth,
                len(entry["path"]),
                entry["path"].lower(),
            )
            scored.append(
                (
                    sort_key,
                    {
                        "path": entry["path"],
                        "name": entry["name"],
                        "kind": entry_kind,
                        "size": entry.get("size"),
                        "score": score,
                    },
                )
            )
        scored.sort(key=lambda pair: pair[0])
        total_matched = len(scored)
        items = [item for _, item in scored[:limit]]
        return {
            "success": True,
            "bound": True,
            "workspace_mode": workspace_mode,
            "items": items,
            "total": total_matched,
            "truncated": scanned_truncated or total_matched > limit,
        }

    if ws_root.startswith("bridge://"):
        from services.bridge_manager import BridgeManager

        bridge = BridgeManager.get_instance()
        uid = ws_root[len("bridge://") :].split("::", 1)[0]
        try:
            res = await bridge.call_rpc(uid, "fs.getTree", {}, timeout=10)
            if res.get("success"):
                flat: list[dict[str, Any]] = []
                _flatten_bridge_tree_nodes(res.get("tree", []), flat, max_items=6000)
                return _rank_candidates(flat, len(flat) >= 6000)
        except Exception:
            pass
        return {
            "success": True,
            "bound": False,
            "workspace_mode": "bridge",
            "items": [],
            "total": 0,
            "truncated": False,
        }

    if not is_bound or is_forbidden_workspace_path(ws_root):
        return {
            "success": True,
            "bound": False,
            "items": [],
            "total": 0,
            "truncated": False,
        }

    root_path = Path(ws_root).resolve()
    if not root_path.exists() or not root_path.is_dir():
        return {
            "success": True,
            "bound": False,
            "items": [],
            "total": 0,
            "truncated": False,
        }

    def _scan_local() -> tuple[list[dict[str, Any]], bool]:
        max_depth = 8
        max_scanned = 6000
        collected: list[dict[str, Any]] = []
        scanned = 0
        hit_cap = False

        for dirpath, dirnames, filenames in os.walk(str(root_path), followlinks=False):
            curr_dir = Path(dirpath)
            try:
                rel_dir = curr_dir.relative_to(root_path)
                depth = len(rel_dir.parts)
            except Exception:
                depth = 0

            if depth >= max_depth:
                dirnames.clear()
                continue

            filtered_dirs: list[str] = []
            for d in sorted(dirnames, key=str.lower):
                if d in SEARCH_IGNORE_DIRS or d == ".DS_Store" or d.endswith(".app"):
                    continue
                dp = curr_dir / d
                if not _is_within_root(dp, root_path):
                    continue
                filtered_dirs.append(d)
                scanned += 1
                rel_posix = os.path.relpath(dp, root_path).replace(os.sep, "/")
                collected.append(
                    {
                        "path": rel_posix,
                        "name": d,
                        "kind": "folder",
                        "size": None,
                    }
                )
                if scanned >= max_scanned:
                    hit_cap = True
                    break

            dirnames[:] = filtered_dirs
            if hit_cap:
                break

            for f in sorted(filenames, key=str.lower):
                if (
                    f == ".DS_Store"
                    or f in SEARCH_IGNORE_DIRS
                    or any(f.lower().endswith(ext) for ext in IGNORE_EXTS)
                ):
                    continue
                fp = curr_dir / f
                if not _is_within_root(fp, root_path):
                    continue
                scanned += 1
                size = 0
                try:
                    size = fp.stat().st_size
                except OSError:
                    pass
                rel_posix = os.path.relpath(fp, root_path).replace(os.sep, "/")
                collected.append(
                    {
                        "path": rel_posix,
                        "name": f,
                        "kind": "file",
                        "size": size,
                    }
                )
                if scanned >= max_scanned:
                    hit_cap = True
                    break

            if hit_cap:
                break

        return collected, hit_cap

    candidates, scanned_truncated = await asyncio.to_thread(_scan_local)
    return _rank_candidates(candidates, scanned_truncated)


@router.get("/git_diff", summary="获取工作区未提交 Git Diff")
async def get_workspace_git_diff(
    path: Optional[str] = Query(default=None, description="指定文件相对路径（可选）"),
    session_id: Optional[str] = Query(default=None, description="会话ID"),
    project_id: Optional[str] = Query(default=None, description="项目ID"),
    max_chars: int = Query(default=48000, ge=100, le=500000, description="最大返回字符数"),
    user: AuthenticatedUser = Depends(get_current_user),
):
    ws_info = await chat_service.resolve_workspace_info(
        user_id=user.id,
        session_id=session_id,
        project_id=project_id,
    )
    ws_root = str(ws_info["workspace_root"])

    if ws_root.startswith("bridge://") or is_forbidden_workspace_path(ws_root):
        return {
            "success": True,
            "is_git_repo": False,
            "branch": None,
            "diff": "",
            "files_changed": 0,
            "truncated": False,
        }

    root_path = Path(ws_root).resolve()
    if not root_path.exists() or not root_path.is_dir():
        return {
            "success": True,
            "is_git_repo": False,
            "branch": None,
            "diff": "",
            "files_changed": 0,
            "truncated": False,
        }

    rel_target: Optional[str] = None
    if path is not None and path.strip():
        try:
            safe_target = WorkspaceToolExecutor.resolve_safe_path(str(root_path), path)
            rel_target = (
                "."
                if safe_target == root_path
                else os.path.relpath(safe_target, root_path).replace(os.sep, "/")
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc))

    def _run_git_diff() -> dict[str, Any]:
        env = build_sanitized_subprocess_env(ensure_standard_paths=True)

        def _git(args: list[str]) -> subprocess.CompletedProcess[str]:
            return subprocess.run(
                ["git", *args],
                cwd=str(root_path),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=5,
                check=False,
            )

        inside = _git(["rev-parse", "--is-inside-work-tree"])
        if inside.returncode != 0 or inside.stdout.strip().lower() != "true":
            return {
                "success": True,
                "is_git_repo": False,
                "branch": None,
                "diff": "",
                "files_changed": 0,
                "truncated": False,
            }

        head_ok = _git(["rev-parse", "--verify", "HEAD"]).returncode == 0
        branch_res = _git(["rev-parse", "--abbrev-ref", "HEAD"])
        branch: Optional[str] = (
            branch_res.stdout.strip() if branch_res.returncode == 0 else None
        )
        if not branch or branch == "HEAD":
            sym_res = _git(["symbolic-ref", "--short", "HEAD"])
            if sym_res.returncode == 0 and sym_res.stdout.strip():
                branch = sym_res.stdout.strip()

        path_args = ["--", rel_target] if rel_target and rel_target != "." else []
        if head_ok:
            diff_res = _git(["diff", "HEAD", *path_args])
            diff_text = diff_res.stdout or ""
        else:
            staged_res = _git(["diff", "--cached", *path_args])
            unstaged_res = _git(["diff", *path_args])
            parts = [p for p in (staged_res.stdout, unstaged_res.stdout) if p]
            diff_text = "\n".join(parts)

        status_res = _git(["status", "--porcelain", *path_args])
        status_lines = [
            ln for ln in (status_res.stdout or "").splitlines() if ln.strip()
        ]
        files_changed = len(status_lines)

        untracked_files = [
            ln[3:].strip() for ln in status_lines if ln.startswith("?? ")
        ]
        if untracked_files:
            untracked_section = "\n".join(
                f"?? {uf}" for uf in untracked_files[:50]
            )
            if len(untracked_files) > 50:
                untracked_section += f"\n... ({len(untracked_files) - 50} more untracked files)"
            if diff_text:
                diff_text = f"{diff_text.rstrip()}\n\n[Untracked Files]\n{untracked_section}\n"
            else:
                diff_text = f"[Untracked Files]\n{untracked_section}\n"

        truncated = len(diff_text) > max_chars
        if truncated:
            diff_text = diff_text[:max_chars]

        return {
            "success": True,
            "is_git_repo": True,
            "branch": branch,
            "diff": diff_text,
            "files_changed": files_changed,
            "truncated": truncated,
        }

    try:
        return await asyncio.to_thread(_run_git_diff)
    except subprocess.TimeoutExpired:
        return {
            "success": True,
            "is_git_repo": True,
            "branch": None,
            "diff": "",
            "files_changed": 0,
            "truncated": True,
        }


@router.get("/tree", summary="获取服务端工作区目录树结构")
async def get_workspace_tree(
    session_id: Optional[str] = Query(default=None, description="会话ID"),
    project_id: Optional[str] = Query(default=None, description="项目ID"),
    user: AuthenticatedUser = Depends(get_current_user),
):
    ws_info = await chat_service.resolve_workspace_info(
        user_id=user.id,
        session_id=session_id,
        project_id=project_id,
    )
    ws_root = str(ws_info["workspace_root"])
    is_bound = bool(ws_info.get("bound", True))
    workspace_mode = str(ws_info.get("workspace_mode", "bound"))
    is_sandbox = bool(ws_info.get("is_sandbox", False))

    if ws_root.startswith("bridge://"):
        from services.bridge_manager import BridgeManager
        bridge = BridgeManager.get_instance()
        uid = ws_root[len("bridge://"):].split("::", 1)[0]
        meta = bridge.get_metadata(uid) or {}
        local_cwd = meta.get("cwd", ".")
        root_name = Path(local_cwd).name or "local-workspace"
        res = await bridge.call_rpc(uid, "fs.getTree", {}, timeout=15)
        if res.get("success"):
            return {
                "success": True,
                "bound": True,
                "workspace_mode": "bridge",
                "is_sandbox": False,
                "workspace_root": local_cwd,
                "name": root_name,
                "tree": res.get("tree", []),
                "is_bridge": True,
            }
        return {
            "success": False,
            "bound": True,
            "workspace_mode": "bridge",
            "is_sandbox": False,
            "workspace_root": local_cwd,
            "name": root_name,
            "tree": [],
            "error": res.get("error", "通过本地 Bridge 获取文件树失败"),
            "is_bridge": True,
        }

    if is_forbidden_workspace_path(ws_root):
        return {
            "success": True,
            "bound": False,
            "workspace_mode": "unbound",
            "is_sandbox": True,
            "workspace_root": "",
            "name": "",
            "tree": [],
            "is_bridge": False,
        }

    root_path = Path(ws_root).resolve()
    if not root_path.exists() or not root_path.is_dir():
        return {
            "success": False,
            "bound": is_bound,
            "workspace_mode": workspace_mode,
            "is_sandbox": is_sandbox,
            "workspace_root": str(root_path) if is_bound else "",
            "name": (root_path.name or "workspace") if is_bound else "",
            "tree": [],
            "error": "工作区目录不存在",
            "is_bridge": False,
        }

    tree = build_file_tree(root_path, root_path)
    return {
        "success": True,
        "bound": is_bound,
        "workspace_mode": workspace_mode,
        "is_sandbox": is_sandbox,
        "workspace_root": str(root_path) if is_bound else "",
        "name": (root_path.name or "workspace") if is_bound else "",
        "tree": tree,
        "is_bridge": False,
    }


@router.get("/file", summary="读取服务端工作区文件内容")
async def get_workspace_file(
    path: str = Query(..., description="文件相对路径"),
    session_id: Optional[str] = Query(default=None, description="会话ID"),
    project_id: Optional[str] = Query(default=None, description="项目ID"),
    user: AuthenticatedUser = Depends(get_current_user),
):
    ws_root = await chat_service.resolve_workspace_root(
        user_id=user.id,
        session_id=session_id,
        project_id=project_id,
    )

    if ws_root.startswith("bridge://"):
        from services.bridge_manager import BridgeManager
        bridge = BridgeManager.get_instance()
        uid = ws_root[len("bridge://"):].split("::", 1)[0]
        res = await bridge.call_rpc(uid, "fs.readFile", {"path": path}, timeout=15)
        if not res.get("success"):
            raise HTTPException(status_code=404, detail=res.get("error", f"文件不存在: {path}"))
        content = res.get("content", "")
        return {
            "success": True,
            "path": path,
            "name": Path(path).name,
            "content": content,
            "size": len(content.encode("utf-8")),
            "is_bridge": True,
        }

    if is_forbidden_workspace_path(ws_root):
        raise HTTPException(status_code=403, detail="安全策略拦截：禁止访问受限工作区目录")

    try:
        full_path = WorkspaceToolExecutor.resolve_safe_path(ws_root, path)
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e))

    if not full_path.exists():
        raise HTTPException(status_code=404, detail=f"文件不存在: {path}")
    if full_path.is_dir():
        raise HTTPException(status_code=400, detail=f"指定路径是目录而不是文件: {path}")

    # 读取文件文本内容（二进制流限长读取 1MB，防止超大文件引发服务端 OOM）
    try:
        stat = full_path.stat()
        max_bytes = 1024 * 1024
        with open(full_path, "rb") as f:
            raw_bytes = f.read(max_bytes)
        content = raw_bytes.decode("utf-8", errors="replace")
        return {
            "success": True,
            "path": path,
            "name": full_path.name,
            "content": content,
            "size": stat.st_size,
            "truncated": stat.st_size > max_bytes,
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"读取文件失败: {exc}")


@router.post("/file", summary="向服务端工作区写入或创建文件")
async def write_workspace_file(
    body: WorkspaceFileWriteRequest,
    user: AuthenticatedUser = Depends(get_current_user),
):
    ws_root = await chat_service.resolve_workspace_root(
        user_id=user.id,
        session_id=body.session_id,
        project_id=body.project_id,
    )

    if not ws_root.startswith("bridge://") and is_forbidden_workspace_path(ws_root):
        raise HTTPException(status_code=403, detail="安全策略拦截：禁止写入受限工作区目录")

    if ws_root.startswith("bridge://"):
        from services.bridge_manager import BridgeManager
        from services.context_compiler import workspace_dirty_tracker
        bridge = BridgeManager.get_instance()
        uid = ws_root[len("bridge://"):].split("::", 1)[0]
        res = await bridge.call_rpc(uid, "fs.writeFile", {"path": body.path, "content": body.content}, timeout=15)
        if not res.get("success"):
            raise HTTPException(status_code=500, detail=res.get("error", f"写入文件失败: {body.path}"))
        workspace_dirty_tracker.record_user_external_modification(
            session_id=body.session_id,
            path=body.path,
            old_content=None,
            new_content=body.content,
            source="monaco_edit",
            workspace_root=ws_root,
        )
        return {
            "success": True,
            "path": body.path,
            "size": len(body.content.encode("utf-8")),
            "is_bridge": True,
        }

    old_content: Optional[str] = None
    try:
        full_path = WorkspaceToolExecutor.resolve_safe_path(ws_root, body.path)
        if full_path.exists() and full_path.is_file():
            old_content = full_path.read_text(encoding="utf-8", errors="replace")
    except Exception:
        pass

    try:
        res = WorkspaceToolExecutor.write_file(
            workspace_root=ws_root,
            path=body.path,
            content=body.content,
            overwrite=body.overwrite,
        )
        if not res.get("success"):
            raise HTTPException(status_code=500, detail=res.get("error", f"写入文件失败: {body.path}"))

        from services.context_compiler import workspace_dirty_tracker
        workspace_dirty_tracker.record_user_external_modification(
            session_id=body.session_id,
            path=body.path,
            old_content=old_content,
            new_content=body.content,
            source="monaco_edit",
            workspace_root=ws_root,
        )
        return res
    except PermissionError as e:
        raise HTTPException(status_code=403, detail=str(e))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"写入文件失败: {exc}")


class RevertPatchRequest(BaseModel):
    patch_id: Optional[str] = Field(default=None, description="快照补丁ID")
    session_id: Optional[str] = Field(default=None, description="会话ID")
    path: Optional[str] = Field(default=None, description="文件相对路径")
    project_id: Optional[str] = Field(default=None, description="项目ID")
    hunk_indices: Optional[list[int]] = Field(
        default=None, description="指定局部回滚的 unified diff hunk 索引列表（可选）"
    )
    force: bool = Field(
        default=False, description="是否忽略磁盘 SHA-256 冲突强行回滚"
    )


class AcceptPatchRequest(BaseModel):
    patch_id: str = Field(..., description="快照补丁ID")


class PlanDecisionRequest(BaseModel):
    session_id: str = Field(..., description="会话ID")
    approved: bool = Field(..., description="是否批准规划")
    feedback: Optional[str] = Field(default=None, description="驳回时的修改意见或补充说明")


def _verify_session_ownership(user_id: str, session_id: Optional[str]) -> None:
    """校验目标会话归属当前登录用户，阻断跨用户 IDOR"""
    if not session_id:
        raise HTTPException(status_code=403, detail="缺少有效会话标识")
    from core.sqlite_db import db_get_session

    sess = db_get_session(str(user_id), str(session_id))
    if not sess:
        raise HTTPException(status_code=403, detail="无权操作该会话下的工作区补丁或规划状态")


@router.post("/revert_patch", summary="回滚指定文件补丁并压入脏状态感知告警")
async def revert_patch(
    body: RevertPatchRequest,
    user: AuthenticatedUser = Depends(get_current_user),
):
    from core.sqlite_db import (
        db_get_file_snapshot,
        db_get_latest_file_snapshot,
        db_update_file_snapshot_status,
    )
    from services.context_compiler import workspace_dirty_tracker

    snapshot: Optional[dict[str, Any]] = None
    if body.patch_id:
        snapshot = db_get_file_snapshot(body.patch_id)
    elif body.session_id and body.path:
        _verify_session_ownership(user.id, body.session_id)
        snapshot = db_get_latest_file_snapshot(body.session_id, body.path)

    if not snapshot:
        raise HTTPException(status_code=404, detail="未找到对应的文件快照")

    sid = snapshot.get("session_id") or body.session_id
    _verify_session_ownership(user.id, sid)
    file_path = snapshot["file_path"]
    orig_content = snapshot.get("original_content")

    ws_root = await chat_service.resolve_workspace_root(
        user_id=user.id,
        session_id=sid,
        project_id=body.project_id,
    )

    current_disk_content = ""
    reverted_new_content = orig_content or ""
    if not ws_root.startswith("bridge://"):
        try:
            revert_res = SafePatchReverter.revert_patch(
                ws_root,
                snapshot,
                hunk_indices=body.hunk_indices,
                force=body.force,
            )
            current_disk_content = revert_res.get("previous_content", "")
            reverted_new_content = revert_res.get("reverted_content", "")
        except PatchConflictError as conflict:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "PATCH_CONFLICT",
                    "message": conflict.message,
                    "file_path": conflict.file_path,
                    "expected_sha256": conflict.expected_sha256,
                    "current_sha256": conflict.current_sha256,
                },
            )
        except PermissionError as e:
            raise HTTPException(status_code=403, detail=str(e))
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"文件还原失败: {e}")
    else:
        from services.bridge_manager import BridgeManager

        bridge = BridgeManager.get_instance()
        uid = ws_root[len("bridge://") :].split("::", 1)[0]
        await bridge.call_rpc(
            uid,
            "fs.writeFile",
            {"path": file_path, "content": orig_content or ""},
            timeout=15,
        )

    db_update_file_snapshot_status(snapshot["id"], "rejected")

    workspace_dirty_tracker.record_user_external_modification(
        session_id=sid,
        path=file_path,
        old_content=current_disk_content or snapshot.get("modified_content"),
        new_content=reverted_new_content,
        source="diff_rejected",
        patch_id=snapshot["id"],
        workspace_root=ws_root,
    )

    return {
        "success": True,
        "patch_id": snapshot["id"],
        "status": "rejected",
        "file_path": file_path,
        "message": f"补丁 {snapshot['id']} 已成功回滚并标记为 rejected",
    }


@router.post("/accept_patch", summary="接受并锁定指定文件补丁")
async def accept_patch(
    body: AcceptPatchRequest,
    user: AuthenticatedUser = Depends(get_current_user),
):
    from core.sqlite_db import db_get_file_snapshot, db_update_file_snapshot_status

    snapshot = db_get_file_snapshot(body.patch_id)
    if not snapshot:
        raise HTTPException(status_code=404, detail="未找到对应的文件快照")

    _verify_session_ownership(user.id, snapshot.get("session_id"))

    db_update_file_snapshot_status(body.patch_id, "accepted")
    return {
        "success": True,
        "patch_id": body.patch_id,
        "status": "accepted",
        "message": f"补丁 {body.patch_id} 已成功接受",
    }


@router.post("/plan_decision", summary="在 Plan 模式下对计划做出批准或驳回决策")
async def plan_decision(
    body: PlanDecisionRequest,
    user: AuthenticatedUser = Depends(get_current_user),
):
    from datetime import datetime, timezone
    from core.sqlite_db import db_upsert_agent_goal
    from services.agent_state_machine import AgentStateMachine

    _verify_session_ownership(user.id, body.session_id)

    sm = AgentStateMachine.get_active(body.session_id)
    if sm:
        if body.approved:
            sm.approve_plan()
        else:
            sm.reject_plan(feedback=body.feedback)
        current_state = sm.state.value
        current_mode = sm.mode.value
    else:
        current_mode = "act" if body.approved else "plan"
        current_state = "COMPILING_CONTEXT" if body.approved else "PLANNING"

    db_upsert_agent_goal({
        "session_id": body.session_id,
        "mode": current_mode,
        "lifecycle_state": current_state,
        "proposed_plan": body.feedback if not body.approved else None,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    })

    return {
        "success": True,
        "session_id": body.session_id,
        "approved": body.approved,
        "mode": current_mode,
        "state": current_state,
        "feedback": body.feedback,
        "message": "计划已批准，进入 ACT 执行模式" if body.approved else "计划已驳回，返回规划重构模式",
    }

