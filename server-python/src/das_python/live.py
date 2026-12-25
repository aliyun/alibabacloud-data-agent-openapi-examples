"""真实上游调用。**所有 LIVE 路径都在这里，一处也不散到路由里**。

与 Node 实现的 server-node/live.ts 同源同语义。贯穿全文件的约定：
 1. 每个函数都自己 try/except 并返回 ApiResult，业务错误一律 HTTP 200 承载。
 2. 拿不到的东西就说拿不到，绝不编造。
"""

from __future__ import annotations

import inspect
import asyncio
from copy import copy
import time
from collections.abc import AsyncGenerator
from dataclasses import dataclass
from typing import Any

from alibabacloud_dataworks_public20240518.client import Client as SdkClient
from alibabacloud_dataworks_public20240518 import models as sdk_models
from alibabacloud_tea_openapi.models import Config
from darabonba.policy.retry import RetryOptions as DaraRetryOptions
from darabonba.runtime import RuntimeOptions

from .config import AppConfig
from .constants import DEFAULT_READ_TIMEOUT_MS, HISTORY_READ_TIMEOUT_MS
from .errors import api_error, create_empty_body_error, redact_api_error, safe_request_id
from .frames import frame_from_sdk_body, pop_ack_request_id
from .normalize import (SdkError, lower_first_keys, missing_result_error, read_non_stream_body,
                        remote_request_id, to_api_error, with_request_id)
from .rid import count_frames_for_rid
from .turn import reduce_history
from .pop import rpc, prompt_events, session_events
from .session_options import creation_options, validate_agent_name
from .prompt_recovery import recover_prompt_frames
from .load_recovery import read_load_snapshot

JSONRPC_VERSION = "2.0"
MAX_PAGES = 10  # 列表分页的硬上限。上游没承诺页数收敛，不设上限等于把死循环留给线上。
PAGE_SIZE = 100
SESSION_PAGE_SIZE = 10

_rpc_id_counter = 0


def _next_rpc_id() -> str:
    """上游要求 Id 存在；它是 JSON-RPC 的请求标识，与 RequestId（rid）不是一回事。"""
    global _rpc_id_counter  # noqa: PLW0603
    _rpc_id_counter += 1
    return str(_rpc_id_counter)


@dataclass
class LiveContext:
    client: SdkClient
    cfg: AppConfig


# ---------------------------------------------------------------------------
# SDK client / RuntimeOptions
# ---------------------------------------------------------------------------


def create_sdk_client(cfg: AppConfig) -> SdkClient:
    """构造 SDK Client 的唯一入口。全工程只在这里 new 一次。

    三件必须写死的事（与 Node 版 sdk.ts 相同）：
      1. 凭证只从 cfg 来：不读 ~/.aliyun/config.json、不挂默认凭证链；
      2. endpoint 留空交给 SDK 按 regionId 推导（生产 region 成立）；
         预发/日常网关不在映射表里，必须 END_POINT 显式覆盖；
      3. 构造完立刻断言两个 SSE 变体存在（assert_sse_capable）。
    """
    if not cfg.accessKeyId or not cfg.accessKeySecret:
        raise SdkError(_transport_error("缺少 ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET"))

    # Config 在 alibabacloud_tea_openapi.models（**不在**产品包的 models 里）；
    # RetryOptions 在 darabonba.policy.retry。写成 sdk_models.Config 会在
    # 启动期直接 AttributeError——MOCK 契约套件不构造 client，盖不住这个错。
    client = SdkClient(
        Config(
            access_key_id=cfg.accessKeyId,
            access_key_secret=cfg.accessKeySecret,
            security_token=getattr(cfg, "securityToken", None),
            region_id=cfg.regionId,
            # 留空时 SDK 按 regionId 走内置映射；非空时直接当 host，覆盖映射（预发/日常网关靠它）。
            endpoint=cfg.endpoint,
            connect_timeout=10_000,
            # **关掉重试的唯一有效开关在这里**：重试循环由 retry_options 驱动，
            # 显式写死 retryable:false，把"不重试"变成本工程自己的断言——
            # 否则 SDK 升级改了默认值，prompt（写操作）就会被重发。
            retry_options=DaraRetryOptions(retryable=False),
        )
    )
    assert_sse_capable(client)
    return client


def runtime_for(read_timeout_ms: int = DEFAULT_READ_TIMEOUT_MS) -> RuntimeOptions:
    """每次调用现造一个 RuntimeOptions。真正生效的是两个超时；autoretry/maxAttempts 是死字段。"""
    return RuntimeOptions(autoretry=False, max_attempts=1, read_timeout=read_timeout_ms, connect_timeout=10_000)


def assert_sse_capable(client: SdkClient) -> None:
    """启动即断言两个 SSE 变体存在。

    缺了它们的后果不是报错，而是**静默退化成整体 buffer**：长轮 7~220s 一帧也拿不到，
    最后必然超时。与其让用户对着"卡住不动"的界面猜，不如启动时把版本要求说清楚。
    """
    missing = [name for name in ("prompt_agent_session_with_sse", "load_agent_session_with_sse") if not hasattr(client, name)]
    if missing:
        raise SdkError(
            _transport_error(
                f"SDK 缺少 {' / '.join(missing)}，需要 alibabacloud-dataworks-public20240518 >= 9.9.0"
                "（当前安装版本见 pip show）。没有 SSE 变体就只能整体 buffer，长轮必然超时。"
            )
        )


def _transport_error(message: str):
    from .errors import api_error

    return api_error("transport", message)


def _guard_async_iterable(value: Any, api_name: str) -> AsyncGenerator:
    """*WithSSE 的返回值在 .d.ts/.pyi 里偏宽松；拿到非可迭代对象时换成可读错误。"""
    if value is None or not inspect.isasyncgen(value) and not hasattr(value, "__aiter__"):
        raise SdkError(
            _transport_error(f"{api_name} 没有返回可迭代的 SSE 流（拿到 {type(value).__name__}）；SDK 版本或上游形态可能不匹配")
        )
    return value


def _sse_client(ctx: LiveContext, header_ids: list[str], observed_ids: list[str] | None) -> Any:
    """Capture headers before the generated SDK parses SSE JSON, per call only.

    A shallow client view preserves credentials/runtime and the generated request
    construction, while leaving the shared client's methods and retry policy intact.
    """
    if not isinstance(ctx.client, SdkClient):
        return ctx.client
    scoped = copy(ctx.client)

    async def capture(*args, **kwargs):
        stream = ctx.client.call_sseapi_async(*args, **kwargs)
        stream = await stream if inspect.isawaitable(stream) else stream
        try:
            async for response in stream:
                request_id = remote_request_id(response)
                if request_id:
                    header_ids[:] = [request_id]
                    if observed_ids is not None and (not observed_ids or observed_ids[-1] != request_id):
                        observed_ids.append(request_id)
                yield response
        finally:
            close = getattr(stream, "aclose", None)
            if close is not None:
                await close()

    scoped.call_sseapi_async = capture
    return scoped


def _str(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def _num(value: Any) -> float | None:
    return value if isinstance(value, (int, float)) else None


async def _agents_result(ctx: LiveContext) -> dict[str, Any]:
    api = "ListAgents"
    resp = await ctx.client.list_agents_with_options_async(
        sdk_models.ListAgentsRequest(id=_next_rpc_id(), jsonrpc=JSONRPC_VERSION, params=sdk_models.ListAgentsRequestParams(max_results=PAGE_SIZE)),
        runtime_for(),
    )
    body = read_non_stream_body(resp)
    if body["result"] is None:
        raise missing_result_error(api, body)
    agents = [_str(r.get("agentName")) for r in body["result"].get("agents", []) if isinstance(r, dict)]
    return {
        "agents": [a for a in agents if a],
        "totalCount": _num(body["result"].get("totalCount")),
        "requestId": body["requestId"],
    }


async def _list_sessions_result(ctx: LiveContext, archived: bool = False, *, agent_name: str | None = None) -> dict[str, Any]:
    selected_agent = validate_agent_name(ctx.cfg.agentName if agent_name is None else agent_name)
    api = "ListAgentSessions"
    collected: list[dict[str, Any]] = []
    next_token: str | None = None
    total_count: int | None = None
    truncated = False

    for page in range(MAX_PAGES):
        response = await rpc(ctx, api, {
            "AgentName": selected_agent, "SessionSourceList": [ctx.cfg.sessionSource],
            "MaxResults": SESSION_PAGE_SIZE, "Archived": archived,
            **({"NextToken": next_token} if next_token else {}),
        })
        body = response
        total_count = total_count if total_count is not None else _num(body["result"].get("totalCount"))
        for row in body["result"].get("agentSessions", []) or []:
            summary = _to_session_summary(row)
            if summary:
                collected.append(summary)

        next_token = _str(body["result"].get("nextToken"))
        if not next_token:
            break
        if page == MAX_PAGES - 1:
            truncated = True

    return {
        "sessions": collected,
        # TotalCount 与已收集条数之差。归因不唯一（分页上限截断时含"没取的页"），
        # 所以必须一并返回 truncated，不把差额说成"被过滤掉 N 条"。
        "filteredOut": max(0, (total_count or len(collected)) - len(collected)),
        "total": total_count if total_count is not None else len(collected),
        "truncated": truncated,
    }


def _to_session_summary(row: Any) -> dict[str, Any] | None:
    if not isinstance(row, dict):
        row = _model_to_map(row)
        if row is None:
            return None
    session_id = _str(row.get("sessionId"))
    if not session_id:
        return None
    meta = row.get("meta") if isinstance(row.get("meta"), dict) else {}
    tags = [
        t.get("sessionTagCode")
        for t in (meta.get("sessionTagList") or [])
        if isinstance(t, dict) and isinstance(t.get("sessionTagCode"), str)
    ]
    created_at = row.get("sessionCreatedAt") if isinstance(row.get("sessionCreatedAt"), int) else 0
    return {
        "sessionId": session_id,
        # SessionTitle = 首条 prompt 原文（可能带注入的校验码说明），剥离由前端做。
        "title": _str(row.get("sessionTitle")) or _str(row.get("sessionDescription")) or "",
        "createdAt": created_at,
        # 恒等于 createdAt（实测 29/29）。照原样透传，运行态一律以前端流为准。
        "updatedAt": row.get("sessionUpdatedAt") if isinstance(row.get("sessionUpdatedAt"), int) else created_at,
        # 恒为 RELEASED，同样不能当运行态用。
        "status": _str(meta.get("sessionStatus")) or "UNKNOWN",
        "source": _str(meta.get("sessionSource")),
        **({"archived": meta["archived"]} if isinstance(meta.get("archived"), bool) else {}),
        "tags": tags,
        **{key: row[key] for key in ("hasActivePrompt", "isWaitingForPermission") if isinstance(row.get(key), bool)},
        **({"clientCount": row["clientCount"]} if isinstance(row.get("clientCount"), int)
           and not isinstance(row["clientCount"], bool) and row["clientCount"] >= 0 else {}),
    }


def _model_to_map(model: Any) -> dict[str, Any] | None:
    if isinstance(model, dict):
        return model
    to_map = getattr(model, "to_map", None)
    mapped = to_map() if callable(to_map) else None
    return mapped if isinstance(mapped, dict) else None


async def _usage_result(ctx: LiveContext, session_id: str) -> dict[str, Any]:
    started_ms = int(time.time() * 1000)
    resp = await ctx.client.get_agent_session_token_usage_with_options_async(
        sdk_models.GetAgentSessionTokenUsageRequest(
            id=_next_rpc_id(), jsonrpc=JSONRPC_VERSION, params=sdk_models.GetAgentSessionTokenUsageRequestParams(session_id=session_id)
        ),
        runtime_for(),
    )
    body = read_non_stream_body(resp)
    if body["result"] is None:
        raise missing_result_error("GetAgentSessionTokenUsage", body)
    r = body["result"]
    return {
        "promptTokens": _num(r.get("promptTokens")),
        "completionTokens": _num(r.get("completionTokens")),
        "totalTokens": _num(r.get("totalTokens")),
        "cachedTokens": _num(r.get("cachedTokens")),
        "thoughtsTokens": _num(r.get("thoughtsTokens")),
        "elapsedMs": int(time.time() * 1000) - started_ms,
        "requestId": body["requestId"],
    }


async def _artifacts_result(ctx: LiveContext, session_id: str) -> dict[str, Any]:
    started_ms = int(time.time() * 1000)
    artifacts: list[Any] = []
    cursor = None
    seen: set[str] = set()
    for _ in range(1001):
        params = {"SessionId": session_id, "MaxResults": 1000}
        if cursor:
            params["NextToken"] = cursor
        result = (await rpc(ctx, "ListAgentSessionArtifacts", params))["result"]
        if not isinstance(result.get("artifacts"), list):
            raise ValueError("Invalid artifact list response")
        for item in result["artifacts"]:
            artifacts.append({key: item[key] for key in ("artifactName", "artifactPath", "artifactType", "artifactId", "fileSize") if key in item})
        cursor = result.get("nextToken") or None
        if len(artifacts) > 1000 or cursor is not None and (not isinstance(cursor, str) or cursor in seen):
            raise ValueError("Artifact list pagination limit exceeded")
        if not cursor:
            return {"artifacts": artifacts, "elapsedMs": int(time.time() * 1000) - started_ms}
        seen.add(cursor)
    raise ValueError("Artifact list pagination limit exceeded")


async def _artifact_download_result(ctx: LiveContext, session_id: str, path: str) -> dict[str, Any]:
    result = (await rpc(ctx, "GetAgentSessionArtifactMeta", {
        "SessionId": session_id, "ArtifactPath": path, "IncludeContent": False, "IncludeDownloadUrl": True,
    }))["result"]
    url = result.get("downloadUrl")
    if not isinstance(url, str) or not url.startswith("https://"):
        raise ValueError("产物未返回有效下载地址")
    download = {"downloadUrl": url}
    if isinstance(result.get("downloadUrlExpireTime"), str):
        download["downloadUrlExpireTime"] = result["downloadUrlExpireTime"]
    return download


async def _artifact_content_result(ctx: LiveContext, session_id: str, path: str) -> dict[str, Any]:
    result = (await rpc(ctx, "GetAgentSessionArtifactMeta", {
        "SessionId": session_id, "ArtifactPath": path, "IncludeContent": True, "IncludeDownloadUrl": False,
    }))["result"]
    if not isinstance(result.get("artifactContent"), str):
        raise ValueError("Invalid artifact content response")
    return {"content": result["artifactContent"]}


async def _cancel_result(ctx: LiveContext, session_id: str) -> dict[str, Any]:
    """Use explicit flags or the verified matching-session legacy ACK.

    The generic transport retains JSON-RPC Error that the old SDK model drops.
    A successful idle no-op is distinct from delivery to an active daemon turn.
    """
    response = await rpc(ctx, "CancelAgentSession", {"SessionId": session_id})
    result = response["result"]
    # Legacy deployments acknowledge only the matching public SessionId. This
    # proves acceptance, not daemon delivery, idleness, or a cancelled terminal.
    # Never let this compatibility path override explicit false/invalid flags.
    if set(result) == {"sessionId"} and result["sessionId"] == session_id:
        return {
            "accepted": True,
            "delivered": False,
            "warning": "cancel-accepted-legacy",
            "detail": "上游已受理匹配会话的取消请求；未确认送达，实际终态以真实事件为准。",
        }
    delivered = result.get("delivered")
    noop = result.get("noop", False)
    if not isinstance(delivered, bool) or not isinstance(noop, bool):
        raise SdkError(api_error("rpc_error", "CancelAgentSession: invalid Delivered/Noop result", requestId=response["requestId"]))
    return {
        "requestId": response["requestId"],
        "delivered": delivered,
        "noop": noop,
        "warning": "cancel-accepted" if delivered else "cancel-noop" if noop else "cancel-upstream-error",
        "detail": ("上游确认取消请求已送达；执行终态以真实事件为准。" if delivered
                   else "上游确认会话空闲，取消为空操作。" if noop
                   else "上游未确认取消请求送达，执行可能仍在继续。"),
    }


async def _reply_result(ctx: LiveContext, session_id: str, input_: dict[str, Any]) -> dict[str, Any]:
    """回覆人卡交互。【LIVE 09-17】实测：accepted=true 后原 prompt 流继续，绝不重发 prompt。"""
    api = "ReplyAgentSession"
    resp = await ctx.client.reply_agent_session_with_options_async(
        sdk_models.ReplyAgentSessionRequest(
            id=_next_rpc_id(),
            jsonrpc=JSONRPC_VERSION,
            params=sdk_models.ReplyAgentSessionRequestParams(
                session_id=session_id,
                permission_request_id=input_["permissionRequestId"],
                **({"answers": input_["answers"]} if input_.get("answers") else {}),
                outcome=sdk_models.ReplyAgentSessionRequestParamsOutcome(
                    **({"option_id": input_["optionId"]} if input_.get("optionId") else {}),
                    outcome=input_["outcome"],
                ),
            ),
        ),
        runtime_for(),
    )
    # 与其它非流式调用不同：ReplyAgentSession 的响应模型声明了 Error 字段，
    # 业务错误能穿过 SDK 的 cast 被原样读出。
    body = getattr(resp, "body", None)
    rpc = getattr(body, "jsonRpcResponse", None) or getattr(body, "json_rpc_response", None)
    mapped = _model_to_map(body) or {}
    request_id = safe_request_id(mapped.get("RequestId")) or safe_request_id(getattr(body, "request_id", None)) or remote_request_id(resp)
    rpc_map = mapped.get("JsonRpcResponse") if isinstance(mapped.get("JsonRpcResponse"), dict) else {}
    # to_map 一律给 PascalCase 线格式键（{"Error":{"Message":…}}）：lower_first 归一为 camelCase 再读。
    error = lower_first_keys(rpc_map["Error"]) if isinstance(rpc_map.get("Error"), dict) else getattr(rpc, "error", None)
    result = lower_first_keys(rpc_map["Result"]) if isinstance(rpc_map.get("Result"), dict) else (
        getattr(rpc, "result", None) if rpc is not None else None)
    accepted = result.get("accepted") if isinstance(result, dict) and isinstance(result.get("accepted"), bool) else None

    if isinstance(error, dict):
        message = error.get("message") or "无 message"
        err_code = error.get("errorCode")
        code = error.get("code")
        # 回覆被上游拒绝：异常化（路由层 live_error 包信封），与其它非流式调用对齐。
        raise SdkError(
            redact_api_error(
                api_error(
                    "rpc_error",
                    f"{api} 被上游拒绝：{message}"
                    + (f" [{err_code}]" if isinstance(err_code, str) else "")
                    + (f" (code={code})" if isinstance(code, int) else "")
                    + (f"，RequestId {request_id}" if request_id else ""),
                    requestId=request_id,
                )
            )
        )
    if accepted is None:
        raise SdkError(
            redact_api_error(
                api_error(
                    "rpc_error",
                    f"{api} 返回 HTTP 200 但没有 JsonRpcResponse.Result.accepted"
                    + (f"（RequestId {request_id}）" if request_id else ""),
                    requestId=request_id,
                )
            )
        )
    # 一律回"结果字典"，信封 {ok,result} 由路由层包一次（双层包封会断前端与契约断言）。
    return {
        "accepted": accepted,
        "requestId": request_id,
        "detail": (
            "上游已接受回覆。后续执行事件从原 PromptAgentSession 流上继续收，不要重发 prompt。"
            if accepted
            else "上游明确返回 accepted=false：回覆未被采纳（requestId 可能已过期或已被他人回覆）。"
        ),
    }


async def _load_stream(ctx: LiveContext, session_id: str, rpc_id: str, offset: int | None,
                       timeout_ms: int, pop_request_ids: list[str] | None = None) -> AsyncGenerator[dict[str, Any], None]:
    """历史快照与在途续传分别设置读预算；BeginLogOffset 是旧 LSP 的续点。"""
    # Recovery awaits the previous source's aclose() before advancing here.
    # This shared list represents only this RPC, including when it has no ID.
    if pop_request_ids is not None:
        pop_request_ids.clear()
    header_ids: list[str] = []
    stream = _sse_client(ctx, header_ids, pop_request_ids).load_agent_session_with_sse_async(
        sdk_models.LoadAgentSessionRequest(
            id=rpc_id,
            jsonrpc=JSONRPC_VERSION,
            params=sdk_models.LoadAgentSessionRequestParams(
                session_id=session_id, meta=sdk_models.LoadAgentSessionRequestParamsMeta(is_reload=True, begin_log_offset=offset)
            ),
        ),
        runtime_for(timeout_ms),
    )
    stream = await stream if hasattr(stream, "__await__") else stream
    pop_id = None
    try:
        async for resp in _guard_async_iterable(stream, "LoadAgentSession"):
            # SDK 的 resp.body 是模型对象，必须 to_map() 成线格式 dict——直接交给
            # frame_from_sdk_body 会被 is_object(dict) 拒掉，全部漏成 unrecognized（LIVE 实测）。
            mapped = _model_to_map(_body_of(resp))
            frame = frame_from_sdk_body(mapped)
            header_id = remote_request_id(resp)
            if header_id:
                header_ids[:] = [header_id]
            observed = (header_ids or [None])[-1] or (safe_request_id(pop_ack_request_id(mapped)) if not frame else None)
            if observed:
                pop_id = observed
                if pop_request_ids is not None and (not pop_request_ids or pop_request_ids[-1] != pop_id):
                    pop_request_ids.append(pop_id)
            if frame:
                yield frame
    except Exception as exc:
        raise SdkError(with_request_id(to_api_error(exc, "LoadAgentSession"), (header_ids or [pop_id])[-1], prefer=bool(header_ids))) from exc
    finally:
        close = getattr(stream, "aclose", None)
        if close is not None:
            await close()


async def _load_frames(ctx: LiveContext, session_id: str) -> list[dict[str, Any]]:
    pop_request_ids: list[str] = []

    def open_stream(timeout_ms: int):
        rpc_id = _next_rpc_id()
        pop_request_ids.clear()
        return rpc_id, _load_stream(ctx, session_id, rpc_id, None, timeout_ms, pop_request_ids)

    return await read_load_snapshot(open_stream, budget_ms=HISTORY_READ_TIMEOUT_MS, pop_request_ids=pop_request_ids)


async def _probe_result(ctx: LiveContext, session_id: str, rid: str, baseline_tokens: float | None) -> dict[str, Any]:
    """探测"断流的那一轮到底跑完了没有"。两个判据都只能给"完成"信号。

    **绝不自动重发 prompt**——重发等于把同一个写操作执行两遍。
    """
    started_ms = int(time.time() * 1000)
    loads_issued = 0
    by: list[str] = []

    frames = await _load_frames(ctx, session_id)
    loads_issued = 1
    frames_for_rid = count_frames_for_rid(frames, rid)

    usage = await _usage_result(ctx, session_id)
    total_tokens = usage.get("totalTokens")

    frames_say = frames_for_rid > 2
    tokens_say = baseline_tokens is not None and total_tokens is not None and total_tokens > baseline_tokens
    if frames_say:
        by.append("frames")
    if tokens_say:
        by.append("tokens")

    return {
        "done": len(by) > 0,
        "by": by,
        "framesForRid": frames_for_rid,
        "totalTokens": total_tokens,
        "loadsIssued": loads_issued,
        "elapsedMs": int(time.time() * 1000) - started_ms,
    }


def _body_of(resp: Any) -> Any:
    return getattr(resp, "body", None)


async def _create_session_result(ctx: LiveContext, mode: str | None = None, *, options: dict[str, Any] | None = None) -> dict[str, Any]:
    selected = creation_options(ctx.cfg, options if options is not None else ({"mode": mode} if mode else {}))
    initial = sdk_models.CreateAgentSessionRequestParamsMetaInitialConfigOptions(
        mode=selected["mode"], model=selected.get("model"),
        reasoning_effort=selected.get("reasoningEffort"), cu=selected["cu"],
        resource_group_id=ctx.cfg.resourceGroupId or None,
    ).to_map()
    response = await rpc(ctx, "CreateAgentSession", {"Meta": {
        "Agent": {"AgentName": selected["agentName"]},
        "Config": {"SessionSource": ctx.cfg.sessionSource,
                   "SessionTags": [{"SessionTagCode": ctx.cfg.sessionSource}]},
        "InitialConfigOptions": initial,
    }})
    session_id = _str(response["result"].get("sessionId"))
    if not session_id:
        raise SdkError(create_empty_body_error("CreateAgentSession returned an empty SessionId", response["requestId"]))
    return {"sessionId": session_id, "requestId": response["requestId"]}


async def _mutate_session_result(ctx: LiveContext, session_id: str, action: str, value: Any = None) -> dict[str, Any]:
    params = {"SessionId": session_id}
    if action == "UpdateAgentSessionTitle":
        params["Title"] = value
    elif action == "ArchiveAgentSession":
        params["Archived"] = value
    response = await rpc(ctx, action, params)
    result = response["result"]
    if action == "UpdateAgentSessionTitle" and (not isinstance(result.get("title"), str) or not result["title"].strip()):
        raise SdkError(api_error("rpc_error", f"{action}: missing Result.Title", requestId=response["requestId"]))
    if action == "ArchiveAgentSession" and result.get("archived") is not value:
        raise SdkError(api_error("rpc_error", f"{action}: Result.Archived does not confirm the requested state", requestId=response["requestId"]))
    return result


async def _prompt_frames(
    ctx: LiveContext, session_id: str, outbound_text: str, acks: list[str] | None = None,
    followup: bool | None = None,
) -> AsyncGenerator[dict[str, Any], None]:
    rpc_id = _next_rpc_id()

    def events(cursor, timeout_ms):
        return _resumed_prompt_frames(ctx, session_id, rpc_id, cursor, timeout_ms, acks)

    recovering = recover_prompt_frames(
        rpc_id, _initial_prompt_frames(ctx, session_id, outbound_text, rpc_id, acks, followup), events, session_id=session_id
    )
    try:
        async for frame in recovering:
            yield frame
    finally:
        await recovering.aclose()


async def _resumed_prompt_frames(ctx, session_id, rpc_id, cursor, timeout_ms, acks):
    if acks is not None:
        acks.clear()
    receipt, held = False, None
    source = session_events(ctx, session_id, cursor["eventId"], event_epoch=cursor["eventEpoch"], expose_headers=True)
    try:
        async for envelope in source:
            if "responseHeaders" in envelope:
                if acks is not None:
                    acks.clear()
                    request_id = safe_request_id(envelope["responseHeaders"].get("x-acs-request-id"))
                    if request_id:
                        acks.append(request_id)
                continue
            if envelope.get("heartbeat"):
                continue
            event = envelope["data"]
            kind, data = event["type"], event["data"]
            if kind == "replay_complete":
                receipt = True
                if held is not None:
                    yield held
                    return
                continue
            if kind in ("stream_open", "slow_client_warning"):
                continue
            if event.get("promptId", data.get("promptId")) != cursor["promptId"]:
                continue
            if held is not None:
                if kind != "pending_prompt_completed":
                    raise SdkError(api_error("stream_break", "原生终态后出现同轮业务内容"))
                continue
            frame = {"Jsonrpc": JSONRPC_VERSION, "_meta": {**event.get("_meta", {}), "eventCursor": {
                "sessionId": session_id, "eventEpoch": cursor["eventEpoch"], "eventId": str(event["id"]),
                "promptId": cursor["promptId"], "eventType": kind}}}
            if kind == "turn_complete":
                frame.update(Id=rpc_id, Result=data)
            elif kind == "turn_error":
                frame.update(Id=rpc_id, Error={"code": -32000, "errorCode": data.get("code", "NATIVE_TURN_FAILED"),
                                              "message": data.get("message", "原生执行失败"), "data": data})
            else:
                frame.update(Method="session/update" if kind == "session_update" else "_qwen/notify",
                             Params=data if kind == "session_update" else {"kind": kind, "data": data})
            if kind in ("turn_complete", "turn_error"):
                if not receipt:
                    held = frame
                else:
                    yield frame
                    return
            else:
                yield frame
    finally:
        await source.aclose()


async def _initial_prompt_frames(ctx: LiveContext, session_id: str, outbound_text: str,
                                 rpc_id: str, acks: list[str] | None = None,
                                 followup: bool | None = None) -> AsyncGenerator[dict[str, Any], None]:
    """发一轮 prompt，返回**线格式帧**的异步流。

    三件事在这里定死（与 Node 版 live.ts 相同）：
      1. 走 SDK core SSE，保留生成模型尚未声明的原生游标；
      2. 每帧过 frame_from_sdk_body（SDK 的 cast 键名与线格式不同名，不归一化下游全瞎）；
      3. 抛出的异常不在这里吞，交给流管道归一化。
    """
    if acks is not None:
        acks.clear()
    header_ids: list[str] = []
    stream = prompt_events(_sse_client(ctx, header_ids, acks), session_id, outbound_text, rpc_id, runtime_for(), followup)
    stream = await stream if hasattr(stream, "__await__") else stream

    unrecognized = 0
    pop_id = None
    try:
        async for resp in _guard_async_iterable(stream, "PromptAgentSession"):
            # SDK 的 resp.body 是模型对象，必须 to_map() 成线格式 dict——直接交给
            # frame_from_sdk_body 会被 is_object(dict) 拒掉，全部漏成 unrecognized（LIVE 实测）。
            body = _model_to_map(_body_of(resp))
            frame = frame_from_sdk_body(body)
            header_id = remote_request_id(resp)
            if header_id:
                header_ids[:] = [header_id]
            observed = (header_ids or [None])[-1] or (safe_request_id(pop_ack_request_id(body)) if not frame else None)
            if observed:
                pop_id = observed
                if acks is not None and (not acks or acks[-1] != pop_id):
                    acks.append(pop_id)
            if frame:
                yield frame
                continue
            # 不是帧的载荷两种：POP 回执（只有 RequestId，零帧场景唯一可查的线索）；
            # 真认不出来的形状（上游改了载荷，warn 一条）。
            if observed:
                continue
            unrecognized += 1
    except Exception as exc:
        raise SdkError(with_request_id(to_api_error(exc, "PromptAgentSession"), (header_ids or [pop_id])[-1], prefer=bool(header_ids))) from exc
    finally:
        close = getattr(stream, "aclose", None)
        if close is not None:
            await close()
        # 放 finally：生成器可能被外层提前关闭（例如客户端断开）。
        if unrecognized > 0:
            pass  # 日志由路由层记（Python 侧没有注入 logger 的对称结构，保持契约即可）
