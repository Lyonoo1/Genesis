import ipaddress
import socket
from typing import Iterable, Optional
from urllib.parse import urlparse

from fastapi import status

from core.config import settings
from core.exceptions import AppException, ErrorCode

_ALLOWED_SCHEMES = {"http", "https"}
# RFC 2544 基准测试网段，Clash / Mihomo / Surge / Shadowrocket 等本地 TUN 代理默认用作 Fake-IP 池
_PROXY_FAKE_IP_NETWORK = ipaddress.ip_network("198.18.0.0/15")


def _get_allowed_local_hosts() -> set[str]:
    raw = (settings.ALLOW_LOCAL_LLM_HOSTS or "").strip()
    if not raw:
        return set()
    return {item.strip().lower() for item in raw.split(",") if item.strip()}


def _allow_proxy_fake_ip() -> bool:
    """是否允许域名 DNS 解析结果落在代理 Fake-IP 网段 (198.18.0.0/15)"""
    if settings.ALLOW_PROXY_FAKE_IP is not None:
        return bool(settings.ALLOW_PROXY_FAKE_IP)
    if settings.STANDALONE_MODE:
        return True
    return (settings.ENVIRONMENT or "").strip().lower() != "production"


def _is_proxy_fake_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip_obj, ipaddress.IPv6Address):
        if ip_obj.ipv4_mapped is not None:
            return ip_obj.ipv4_mapped in _PROXY_FAKE_IP_NETWORK
        return False
    return ip_obj in _PROXY_FAKE_IP_NETWORK


def _is_blocked_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """判定 IP 地址是否落入内网/回环/元数据/CGNAT/保留等非公网可路由地址段"""
    if isinstance(ip_obj, ipaddress.IPv6Address):
        if ip_obj.ipv4_mapped is not None:
            return _is_blocked_ip(ip_obj.ipv4_mapped)
        if ip_obj.sixtofour is not None and _is_blocked_ip(ip_obj.sixtofour):
            return True
        if ip_obj.teredo is not None:
            server_ip, client_ip = ip_obj.teredo
            if _is_blocked_ip(server_ip) or _is_blocked_ip(client_ip):
                return True

    return bool(
        (not ip_obj.is_global)
        or ip_obj.is_loopback
        or ip_obj.is_private
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
    )


def _resolve_host_ips(hostname: str, port: int) -> list[str]:
    try:
        infos = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise AppException(
            code=ErrorCode.VALIDATION_ERROR,
            message=f"无法解析目标主机地址: {hostname}",
            details={"hostname": hostname, "error": str(exc)},
            status_code=status.HTTP_400_BAD_REQUEST,
        )
    ips: list[str] = []
    for info in infos:
        sockaddr = info[4]
        if sockaddr and sockaddr[0]:
            ips.append(str(sockaddr[0]))
    return ips


def validate_outbound_url(
    url: str,
    *,
    allow_localhost_if_configured: bool = False,
    extra_allowed_hosts: Optional[Iterable[str]] = None,
) -> str:
    """统一出站 HTTP/HTTPS URL SSRF 守卫。

    1. 仅放行 http:// 与 https:// 协议，阻断 file://、gopher:// 等非 HTTP 协议；
    2. 禁止空主机、凭据注入 (userinfo/@)、反斜杠混淆、控制字符与非法端口（含 0 端口）；
    3. 对主机执行 DNS 解析并校验全部返回 IP（含 IPv4-mapped / 6to4 / Teredo IPv6），
       基于 not is_global 拦截 127.0.0.0/8、10.0.0.0/8、172.16.0.0/12、192.168.0.0/16、
       169.254.0.0/16、100.64.0.0/10（含阿里云元数据 100.100.100.200）、::1、fc00::/7 等非公网段；
    4. 本地 Ollama/vLLM 仅在显式配置 ALLOW_LOCAL_LLM_HOSTS（或传入白名单）时放行。
    """
    cleaned = (url or "").strip()
    if not cleaned:
        raise AppException(
            code=ErrorCode.VALIDATION_ERROR,
            message="目标 URL 不能为空",
            status_code=status.HTTP_400_BAD_REQUEST,
        )

    if any(ch in cleaned for ch in ("\r", "\n", "\t")):
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message="SSRF 安全拦截：目标 URL 包含非法控制字符",
            status_code=status.HTTP_403_FORBIDDEN,
        )

    parsed = urlparse(cleaned)
    scheme = (parsed.scheme or "").lower()
    if scheme not in _ALLOWED_SCHEMES:
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message=f"安全策略拦截：不支持的 URL 协议 '{scheme or 'unknown'}'，仅允许 http/https",
            status_code=status.HTTP_403_FORBIDDEN,
        )

    raw_netloc = parsed.netloc or ""
    if "\\" in raw_netloc:
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message="SSRF 安全拦截：目标 URL 主机段包含非法反斜杠字符",
            status_code=status.HTTP_403_FORBIDDEN,
        )

    if parsed.username is not None or parsed.password is not None or "@" in raw_netloc:
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message="SSRF 安全拦截：禁止在目标 URL 中携带凭据信息 (userinfo)",
            status_code=status.HTTP_403_FORBIDDEN,
        )

    raw_hostname = (parsed.hostname or "").strip().lower()
    hostname = raw_hostname.rstrip(".")
    if not hostname:
        raise AppException(
            code=ErrorCode.VALIDATION_ERROR,
            message="目标 URL 缺少有效主机名",
            status_code=status.HTTP_400_BAD_REQUEST,
        )

    try:
        parsed_port = parsed.port
    except ValueError:
        raise AppException(
            code=ErrorCode.VALIDATION_ERROR,
            message="目标 URL 端口格式非法",
            status_code=status.HTTP_400_BAD_REQUEST,
        )

    if parsed_port is not None:
        if parsed_port < 1 or parsed_port > 65535:
            raise AppException(
                code=ErrorCode.VALIDATION_ERROR,
                message=f"目标 URL 端口超出合法范围: {parsed_port}",
                status_code=status.HTTP_400_BAD_REQUEST,
            )
        port = parsed_port
    else:
        port = 443 if scheme == "https" else 80

    allowed_hosts = {h.strip().lower().rstrip(".") for h in (extra_allowed_hosts or ()) if h and h.strip()}
    if allow_localhost_if_configured:
        allowed_hosts |= {h.rstrip(".") for h in _get_allowed_local_hosts()}

    if hostname in allowed_hosts:
        return cleaned

    # 1. 若 hostname 本身是字面 IP，直接校验
    try:
        literal_ip = ipaddress.ip_address(hostname)
    except ValueError:
        literal_ip = None

    if literal_ip is not None:
        if _is_blocked_ip(literal_ip):
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message=f"SSRF 安全拦截：禁止访问内网、回环或保留地址 ({hostname})",
                status_code=status.HTTP_403_FORBIDDEN,
            )
        return cleaned

    # 2. 对常见本地域名快速阻断（已规范化去除尾部点号，拦截 localhost. 等变体）
    if hostname in ("localhost", "localhost.localdomain") or hostname.endswith(".local"):
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message=f"SSRF 安全拦截：禁止访问本地主机地址 ({hostname})",
            status_code=status.HTTP_403_FORBIDDEN,
        )

    # 3. DNS 解析校验全部 A/AAAA 记录
    resolved_ips = _resolve_host_ips(hostname, port)
    if not resolved_ips:
        raise AppException(
            code=ErrorCode.FORBIDDEN,
            message=f"SSRF 安全拦截：主机名 '{hostname}' 未解析到任何有效地址",
            status_code=status.HTTP_403_FORBIDDEN,
        )

    allow_fake_ip = _allow_proxy_fake_ip()
    for ip_str in resolved_ips:
        try:
            ip_obj = ipaddress.ip_address(ip_str)
        except ValueError:
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message=f"SSRF 安全拦截：解析到非法 IP 地址 ({ip_str})",
                status_code=status.HTTP_403_FORBIDDEN,
            )
        if allow_fake_ip and _is_proxy_fake_ip(ip_obj):
            continue
        if _is_blocked_ip(ip_obj):
            raise AppException(
                code=ErrorCode.FORBIDDEN,
                message=f"SSRF 安全拦截：域名 '{hostname}' 解析到受限内网或回环地址 ({ip_str})",
                status_code=status.HTTP_403_FORBIDDEN,
            )

    return cleaned
