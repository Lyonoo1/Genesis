import io
import json
import logging
import os
import shutil
import stat
import zipfile
from pathlib import Path
from typing import Any, Optional

from core.database import get_supabase_client
from core.exceptions import AppException, ErrorCode
from core.workspace_guard import get_sandbox_tmp_dir
from plugins.sandbox.executor import SandboxExecutor

logger = logging.getLogger("genesis.skill_engine")

MAX_ZIP_EXTRACT_BYTES = 50 * 1024 * 1024  # 50 MB 解压总上限防 Zip Bomb
MAX_ZIP_FILES = 1000
_COPY_CHUNK_SIZE = 64 * 1024


def validate_skill_storage_path(storage_path: Optional[str]) -> Optional[str]:
    """校验 Skill storage_path，禁止客户端传入任意本地绝对路径或 .. 穿越路径"""
    if storage_path is None:
        return None
    cleaned = str(storage_path).strip()
    if not cleaned:
        return None
    if "\x00" in cleaned:
        raise AppException(
            code=ErrorCode.VALIDATION_ERROR,
            message="非法的 storage_path（包含空字节）",
            status_code=400,
        )
    norm = cleaned.replace("\\", "/")
    if (
        os.path.isabs(cleaned)
        or norm.startswith("/")
        or norm.startswith("file:")
        or (len(norm) >= 2 and norm[1] == ":")
        or ".." in Path(norm).parts
    ):
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message="安全策略拦截：禁止指定本地绝对路径或穿越路径作为 Skill storage_path",
            status_code=403,
        )
    return norm


def _safe_extract_zip(
    zip_ref: zipfile.ZipFile,
    target_dir: str,
    *,
    max_total_bytes: int = MAX_ZIP_EXTRACT_BYTES,
    max_files: int = MAX_ZIP_FILES,
) -> None:
    """安全解压 Zip 归档：逐项拦截 Zip Slip、绝对路径、符号链接与 Zip Bomb"""
    root = Path(target_dir).resolve()
    root.mkdir(parents=True, exist_ok=True)

    infos = zip_ref.infolist()
    if len(infos) > max_files:
        raise AppException(
            code=ErrorCode.VALIDATION_ERROR,
            message=f"Skill 压缩包文件数量超限（>{max_files}）",
            status_code=400,
        )

    total_written = 0
    for info in infos:
        member_name = info.filename
        if not member_name or "\x00" in member_name:
            raise AppException(
                code=ErrorCode.VALIDATION_ERROR,
                message="Skill 压缩包包含非法文件名",
                status_code=400,
            )

        norm_name = member_name.replace("\\", "/")
        if (
            norm_name.startswith("/")
            or (len(norm_name) >= 2 and norm_name[1] == ":")
            or ".." in Path(norm_name).parts
        ):
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message=f"安全策略拦截（Zip Slip）：压缩包包含越权路径 '{member_name}'",
                status_code=400,
            )

        # 拦截 Unix 符号链接项 (S_IFLNK = 0o120000)
        unix_mode = (info.external_attr >> 16) & 0xFFFF
        if stat.S_ISLNK(unix_mode):
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message=f"安全策略拦截：Skill 压缩包禁止包含符号链接 '{member_name}'",
                status_code=400,
            )

        dest = (root / norm_name).resolve()
        if not (dest == root or dest.is_relative_to(root)):
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message=f"安全策略拦截（Zip Slip）：解压目标越出沙箱目录 '{member_name}'",
                status_code=400,
            )

        if info.is_dir():
            dest.mkdir(parents=True, exist_ok=True)
            continue

        dest.parent.mkdir(parents=True, exist_ok=True)
        with zip_ref.open(info, "r") as src, open(dest, "wb") as dst:
            while True:
                chunk = src.read(_COPY_CHUNK_SIZE)
                if not chunk:
                    break
                total_written += len(chunk)
                if total_written > max_total_bytes:
                    raise AppException(
                        code=ErrorCode.VALIDATION_ERROR,
                        message=f"安全策略拦截（Zip Bomb）：解压后总大小超过上限 ({max_total_bytes // (1024 * 1024)}MB)",
                        status_code=400,
                    )
                dst.write(chunk)


def _resolve_safe_entrypoint(sandbox_dir: str, entrypoint: str) -> str:
    """强制校验 entrypoint 严格位于 sandbox_dir 内部，阻断 ../ 与 symlink 逃逸"""
    clean_entry = str(entrypoint or "main.py").strip()
    if not clean_entry or "\x00" in clean_entry:
        raise AppException(
            code=ErrorCode.VALIDATION_ERROR,
            message="非法的 Skill 入口脚本路径",
            status_code=400,
        )
    root = Path(sandbox_dir).resolve()
    entry_candidate = Path(clean_entry)
    if entry_candidate.is_absolute():
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message=f"安全策略拦截：Skill 入口脚本禁止使用绝对路径 '{clean_entry}'",
            status_code=403,
        )
    resolved = (root / entry_candidate).resolve()
    if not resolved.is_relative_to(root):
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message=f"安全策略拦截：Skill 入口脚本 '{clean_entry}' 越出沙箱目录",
            status_code=403,
        )
    return str(resolved)


class SkillEngine:
    """Skill 调度与沙箱自愈引擎：管理无状态容器本地缓存、Supabase Storage 联动与沙箱安全执行。"""

    def __init__(self, base_dir: Optional[str] = None):
        self.base_dir = str(Path(base_dir).resolve()) if base_dir else str(get_sandbox_tmp_dir())
        os.makedirs(self.base_dir, exist_ok=True)

    def get_skill_dir(self, skill_id: str) -> str:
        safe_id = Path(str(skill_id)).name
        root = Path(self.base_dir).resolve()
        target = (root / safe_id).resolve()
        if not target.is_relative_to(root):
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message=f"非法的 skill_id: {skill_id}",
                status_code=403,
            )
        return str(target)

    async def ensure_skill_ready(self, skill: dict[str, Any]) -> tuple[str, str]:
        """检查并确保本地存在该 Skill 的可执行环境。

        若容器重启导致本地目录丢失，自动触发自愈逻辑 (Self-Healing) 从 Storage 重新下载并安全解压。
        """
        skill_id = str(skill["id"])
        sandbox_dir = self.get_skill_dir(skill_id)
        manifest = skill.get("manifest") or {}
        entrypoint = manifest.get("entrypoint", "main.py")
        entry_path = _resolve_safe_entrypoint(sandbox_dir, entrypoint)

        # 检查入口文件是否存在且有效
        if os.path.isfile(entry_path):
            return entry_path, sandbox_dir

        logger.info("检测到 Skill [%s] 本地沙箱未就绪，启动自愈解压流程...", skill_id)
        os.makedirs(sandbox_dir, exist_ok=True)

        storage_path = skill.get("storage_path")
        if not storage_path:
            raise AppException(
                code=ErrorCode.SKILL_NOT_FOUND,
                message=f"Skill [{skill.get('name')}] 缺少 storage_path，无法自愈恢复",
            )

        # 仅允许相对 Storage 对象键，或在显式本地沙箱归档目录内的合法 zip 文件
        base_root = Path(self.base_dir).resolve()
        local_candidate: Optional[Path] = None
        try:
            p = Path(str(storage_path))
            if p.is_absolute():
                resolved_p = p.resolve()
                # 严禁读取沙箱目录之外的任意本地路径
                if resolved_p.is_relative_to(base_root) and resolved_p.is_file():
                    local_candidate = resolved_p
                else:
                    raise AppException(
                        code=ErrorCode.FORBIDDEN,
                        message="安全策略拦截：禁止从沙箱外部本地路径加载 Skill 归档",
                        status_code=403,
                    )
        except AppException:
            raise
        except Exception:
            local_candidate = None

        if local_candidate is not None and str(local_candidate).endswith(".zip"):
            with zipfile.ZipFile(local_candidate, "r") as zip_ref:
                _safe_extract_zip(zip_ref, sandbox_dir)
        else:
            validated_key = validate_skill_storage_path(str(storage_path))
            # 从 Supabase Storage 跨节点拉取
            try:
                client = get_supabase_client()
                file_bytes = client.storage.from_("skills").download(validated_key)
                with zipfile.ZipFile(io.BytesIO(file_bytes), "r") as zip_ref:
                    _safe_extract_zip(zip_ref, sandbox_dir)
            except AppException:
                raise
            except Exception as exc:
                logger.error("从 Storage 下载 Skill [%s] 失败: %s", storage_path, str(exc))
                raise AppException(
                    code=ErrorCode.SANDBOX_ERROR,
                    message=f"自愈下载 Skill 归档失败: {str(exc)}",
                    details={"storage_path": storage_path, "error": str(exc)},
                )

        # 解压后再次严格校验入口脚本仍在沙箱内
        entry_path = _resolve_safe_entrypoint(sandbox_dir, entrypoint)
        if not os.path.isfile(entry_path):
            raise AppException(
                code=ErrorCode.SANDBOX_ERROR,
                message=f"解压后未在 Skill 根目录找到入口脚本: {entrypoint}",
                details={"expected_entry_path": entry_path},
            )

        return entry_path, sandbox_dir

    async def execute_skill(
        self,
        skill: dict[str, Any],
        arguments: dict[str, Any],
        timeout: int = 30,
    ) -> dict[str, Any]:
        """自愈调度并执行沙箱任务"""
        entry_path, sandbox_dir = await self.ensure_skill_ready(skill)
        return await SandboxExecutor.run_skill(
            entry_path=entry_path,
            working_dir=sandbox_dir,
            input_args=arguments,
            timeout=timeout,
        )

    def unpack_and_validate_zip(self, zip_bytes: bytes, target_dir: str) -> dict[str, Any]:
        """安全解压用户上传的 Skill zip 包并校验 manifest.json 结构与 entrypoint 边界"""
        os.makedirs(target_dir, exist_ok=True)
        try:
            with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zip_ref:
                _safe_extract_zip(zip_ref, target_dir)
        except AppException:
            shutil.rmtree(target_dir, ignore_errors=True)
            raise
        except Exception as exc:
            shutil.rmtree(target_dir, ignore_errors=True)
            raise AppException(
                code=ErrorCode.VALIDATION_ERROR,
                message=f"无法解析上传的 Zip 压缩归档: {str(exc)}",
            )

        manifest_path = os.path.join(target_dir, "manifest.json")
        if not os.path.isfile(manifest_path):
            raise AppException(
                code=ErrorCode.VALIDATION_ERROR,
                message="Skill 压缩包根目录必须包含 manifest.json 清单文件",
            )

        try:
            with open(manifest_path, "r", encoding="utf-8") as f:
                manifest_data = json.load(f)
        except Exception as exc:
            raise AppException(
                code=ErrorCode.VALIDATION_ERROR,
                message=f"manifest.json 格式非法: {str(exc)}",
            )

        entrypoint = manifest_data.get("entrypoint", "main.py")
        entry_path = _resolve_safe_entrypoint(target_dir, entrypoint)
        if not os.path.isfile(entry_path):
            raise AppException(
                code=ErrorCode.VALIDATION_ERROR,
                message=f"未找到 manifest.json 声明的入口脚本: {entrypoint}",
            )

        return manifest_data

    def cleanup_sandbox(self, skill_id: str) -> None:
        """卸载或清理本地缓存"""
        sandbox_dir = self.get_skill_dir(skill_id)
        if os.path.exists(sandbox_dir):
            shutil.rmtree(sandbox_dir, ignore_errors=True)


# 全局单例
skill_engine = SkillEngine()
