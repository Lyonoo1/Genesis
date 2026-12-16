import os
import re
from typing import Mapping, Optional

# 仅允许透传给子进程的基础安全环境变量白名单
ALLOWED_SUBPROCESS_ENV_KEYS: frozenset[str] = frozenset(
    {
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "LANG",
        "TERM",
        "COLORTERM",
        "TERM_PROGRAM",
        "SHELL",
        "TMPDIR",
        "TEMP",
        "TMP",
        "PWD",
        "NODE_ENV",
        "PYTHONUNBUFFERED",
        "PYTHONIOENCODING",
        "FORCE_COLOR",
        "NO_COLOR",
        "EDITOR",
        "PAGER",
        # Windows 基础运行时环境变量
        "SYSTEMROOT",
        "COMSPEC",
        "PATHEXT",
        "WINDIR",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "COMMONPROGRAMFILES",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "OS",
        "HOMEPATH",
        "HOMEDRIVE",
        "SYSTEMDRIVE",
    }
)

# 明确禁止从宿主机继承的敏感变量名模式（纵深防御，即便误加入白名单也会被拦下）
_FORBIDDEN_ENV_NAME_RE = re.compile(
    r"(?i)(?:^|_)(?:SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|APIKEY|ACCESS_KEY|CREDENTIAL|AUTH)"
    r"|^SUPABASE_|^DATABASE_URL$|^GENESIS_IPC_SECRET$|^JWT_SECRET$|^OPENAI_API_KEY$|^ANTHROPIC_API_KEY$"
)


def _is_allowed_inherited_key(key: str) -> bool:
    if _FORBIDDEN_ENV_NAME_RE.search(key):
        return False
    upper = key.upper()
    if upper in ALLOWED_SUBPROCESS_ENV_KEYS:
        return True
    if upper.startswith("LC_") or upper.startswith("XDG_"):
        return True
    return False


def build_sanitized_subprocess_env(
    *,
    extra: Optional[Mapping[str, str]] = None,
    allow_keys: Optional[set[str]] = None,
    source_env: Optional[Mapping[str, str]] = None,
    ensure_standard_paths: bool = False,
) -> dict[str, str]:
    """构建脱敏后的子进程环境变量字典。

    仅从父进程环境继承白名单基础运行变量，彻底剥离 JWT_SECRET、SUPABASE_*、
    *_API_KEY、DATABASE_URL、GENESIS_IPC_SECRET 等服务端敏感凭据。
    """
    src = source_env if source_env is not None else os.environ
    sanitized: dict[str, str] = {}

    extra_allowed = {k.upper() for k in (allow_keys or set())}
    for k, v in src.items():
        if v is None:
            continue
        if _is_allowed_inherited_key(k) or (
            k.upper() in extra_allowed and not _FORBIDDEN_ENV_NAME_RE.search(k)
        ):
            sanitized[k] = str(v)

    if ensure_standard_paths and os.name != "nt":
        existing_path = sanitized.get("PATH", "")
        standard_paths = [
            "/opt/homebrew/bin",
            "/opt/homebrew/sbin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ]
        parts = [p for p in existing_path.split(":") if p]
        for p in standard_paths:
            if p not in parts and os.path.isdir(p):
                parts.append(p)
        sanitized["PATH"] = ":".join(parts) or "/usr/local/bin:/usr/bin:/bin"

    if extra:
        for k, v in extra.items():
            if v is not None:
                sanitized[str(k)] = str(v)

    return sanitized
