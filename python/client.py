"""Agent-side client for the Mantis API. The model processor credential never enters this client."""
from __future__ import annotations

import asyncio
import base64
import binascii
import json
import math
import os
import re
from secrets import token_hex
from time import monotonic
from urllib.parse import quote, urlencode, urlsplit

import aiohttp
from mcp.server.mcpserver.exceptions import ToolError


_ORIGIN = "https://app.runmantis.si"
_KEY = re.compile(r"rm_agent_[a-f0-9]{64}")
_CODE = re.compile(r"[a-z][a-z0-9_]{0,63}")
_ERROR_ID = re.compile(r"[0-9a-f]{16}")
_ERROR_FIELDS = {"code", "message", "category", "next_action", "error_id"}
_API_CODES = frozenset({
    "agent_authentication_required", "agent_scope_required", "ambiguous_studio_credentials",
    "authentication_required", "authentication_storage_unavailable", "origin_rejected",
    "invalid_request", "invalid_content_type", "request_body_too_large", "request_deadline_elapsed",
    "route_unavailable", "service_unavailable", "invalid_catalog_request", "unknown_model",
    "invalid_model_selection", "price_estimate_unavailable", "price_estimate_not_numeric",
    "invalid_studio_request", "studio_item_unavailable", "studio_state_conflict", "wallet_session_required",
    "generation_credit_unavailable", "generation_check_timed_out", "generation_unavailable",
    "generation_model_unavailable", "generation_estimate_unavailable", "media_unavailable",
    "pricing_inputs_required", "draft_unavailable", "generation_media_mismatch",
    "reference_unavailable", "reference_upload_unavailable", "invalid_reference_request",
    "unsupported_reference", "reference_limit", "reference_too_large",
})
_MEDIA = frozenset({
    "image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "video/mp4", "video/quicktime", "video/webm",
})


class MantisClientError(ToolError):
    """Carry only a fixed client or own-API code and a quotable Error ID."""

    def __init__(self, code: str, *, error_id: str | None = None) -> None:
        if type(code) is not str or _CODE.fullmatch(code) is None:
            code = "studio_request_failed"
        if type(error_id) is not str or _ERROR_ID.fullmatch(error_id) is None:
            error_id = token_hex(8)
        self.code = code
        self.error_id = error_id
        super().__init__(f"{code} ({error_id})")


class MantisClient:
    def __init__(self, *, origin=_ORIGIN, token=None, local_port=None):
        if local_port is not None and (type(local_port) is not int or not 1 <= local_port <= 65535):
            raise MantisClientError("invalid_local_port")
        if local_port is None and origin != _ORIGIN:
            raise MantisClientError("invalid_studio_origin")
        try:
            url = urlsplit(origin)
            port = url.port
        except (AttributeError, TypeError, ValueError):
            raise MantisClientError("invalid_studio_origin") from None
        if (
            url.scheme != "https" or not url.hostname or url.username or url.password
            or url.path or url.query or url.fragment or origin != "https://" + url.netloc
            or port == 0 or not url.netloc.isascii() or not re.fullmatch(r"[a-z0-9.:-]{1,253}", url.netloc)
        ):
            raise MantisClientError("invalid_studio_origin")
        if token is not None and (type(token) is not str or _KEY.fullmatch(token) is None):
            raise MantisClientError("invalid_studio_credential")
        self._origin = origin
        self._base = _ORIGIN if local_port is None else "http://127.0.0.1:" + str(local_port)
        self._authority = url.netloc
        self._token = token

    @classmethod
    def configured(cls):
        port = os.environ.get("MANTIS_LOCAL_PORT")
        if port and (len(port) > 5 or not port.isascii() or not port.isdecimal()):
            raise MantisClientError("invalid_local_port")
        token = os.environ.get("MANTIS_AGENT_KEY")
        if port and token is not None:
            raise MantisClientError("invalid_studio_origin")
        return cls(origin=os.environ.get("MANTIS_API_ORIGIN", _ORIGIN),
                   token=token, local_port=int(port) if port else None)

    async def request(self, method, path, *, payload=None, query=None, body=None, mime=None, public=False, media=False):
        deadline = monotonic() + 35
        if not path.startswith("/v1/") or not re.fullmatch(r"/v1/[a-zA-Z0-9/_-]+", path):
            raise MantisClientError("invalid_studio_operation")
        if payload is not None:
            try:
                encoded = json.dumps(payload, allow_nan=False, ensure_ascii=True, separators=(",", ":")).encode("ascii")
            except (ValueError, TypeError, RecursionError):
                raise MantisClientError("invalid_studio_request") from None
            if len(encoded) > 96 * 1024:
                raise MantisClientError("tool_input_too_large")
            if body is not None or mime is not None:
                raise MantisClientError("invalid_studio_operation")
            body, mime = encoded, "application/json"
        headers = {"Host": self._authority, "Origin": self._origin, "Accept-Encoding": "identity"}
        if not public:
            if self._token is None:
                raise MantisClientError("studio_agent_key_required")
            headers["Authorization"] = "Bearer " + self._token
        if mime:
            headers["Content-Type"] = mime
        url = self._base + path + ("?" + urlencode(query) if query else "")
        try:
            async with asyncio.timeout(_remaining(deadline)):
                async with aiohttp.ClientSession(
                    trust_env=False, cookie_jar=aiohttp.DummyCookieJar(), auto_decompress=False,
                    timeout=aiohttp.ClientTimeout(total=_remaining(deadline)),
                ) as http:
                    _remaining(deadline)
                    async with http.request(
                        method, url, headers=headers, data=body, allow_redirects=False, max_field_size=8192,
                    ) as response:
                        result = await _read_result(response, media, deadline)
                    _remaining(deadline)
                    return result
        except (aiohttp.ClientError, TimeoutError, UnicodeError):
            raise MantisClientError("studio_request_unavailable") from None


async def _read_result(response, media: bool, deadline: float) -> dict:
    _remaining(deadline)
    status = response.status
    if 300 <= status < 400:
        raise MantisClientError("unexpected_studio_redirect")
    encoding = response.headers.getall("Content-Encoding", [])
    if encoding and encoding != ["identity"]:
        raise MantisClientError("unexpected_studio_response")
    limit = 32 * 1024 * 1024 if media and status == 200 else 256 * 1024
    if response.content_length is not None and response.content_length > limit:
        raise MantisClientError("tool_result_too_large")
    result = bytearray()
    chunks = 0
    while True:
        _remaining(deadline)
        chunk = await response.content.read(64 * 1024)
        _remaining(deadline)
        if not chunk:
            break
        chunks += 1
        if len(result) + len(chunk) > limit or chunks > 4096:
            raise MantisClientError("tool_result_too_large")
        result.extend(chunk)
    if status >= 400:
        raise _api_error(result, response.content_type)
    if not 200 <= status < 300:
        raise MantisClientError("unexpected_studio_response")
    if media:
        if status != 200 or response.content_type not in _MEDIA or not result:
            raise MantisClientError("unexpected_media_type")
        return {"mime_type": response.content_type, "base64": base64.b64encode(result).decode("ascii")}
    if response.content_type != "application/json":
        raise MantisClientError("unexpected_studio_response")
    try:
        decoded = _json_object(result)
    except (ValueError, UnicodeError, RecursionError):
        raise MantisClientError("unexpected_studio_response") from None
    _remaining(deadline)
    return decoded


def _api_error(body, content_type: str) -> MantisClientError:
    try:
        if content_type != "application/json":
            raise ValueError()
        obj = _json_object(body)
        fields = obj["error"]
        if set(obj) != {"error"} or type(fields) is not dict or set(fields) != _ERROR_FIELDS:
            raise ValueError()
        code, incident = fields["code"], fields["error_id"]
        if (type(code) is not str or code not in _API_CODES
                or type(incident) is not str or _ERROR_ID.fullmatch(incident) is None):
            raise ValueError()
    except (ValueError, KeyError, TypeError, UnicodeError, RecursionError):
        return MantisClientError("studio_request_failed")
    return MantisClientError(code, error_id=incident)


def _json_object(body: bytes | bytearray) -> dict:
    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError()
        return obj

    def finite(value):
        number = float(value)
        if not math.isfinite(number):
            raise ValueError()
        return number

    decoded = json.loads(body.decode("utf-8"), object_pairs_hook=unique, parse_float=finite, parse_constant=finite)
    if type(decoded) is not dict:
        raise ValueError()
    return decoded


def _remaining(deadline: float) -> float:
    remaining = deadline - monotonic()
    if remaining <= 0:
        raise TimeoutError()
    return remaining


def segment(value, pattern):
    if type(value) is not str or re.fullmatch(pattern, value) is None:
        raise MantisClientError("invalid_studio_identifier")
    return quote(value, safe="")


def inline_media(data):
    if not isinstance(data, str) or len(data) > 44_739_244:
        raise MantisClientError("tool_input_too_large")
    try:
        raw = base64.b64decode(data, validate=True)
    except (binascii.Error, ValueError):
        raise MantisClientError("invalid_media_encoding") from None
    if not raw or len(raw) > 32 * 1024 * 1024:
        raise MantisClientError("tool_input_too_large")
    return raw
