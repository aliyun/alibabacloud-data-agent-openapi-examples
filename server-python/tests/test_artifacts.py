"""Artifact list/content contracts; all POP calls are mocked offline."""
from unittest.mock import AsyncMock
from types import SimpleNamespace
import pytest
from das_python import live


@pytest.mark.asyncio
async def test_artifact_pages_exclude_download_fields_and_preserve_cursor(monkeypatch):
    row = {"artifactName": "结果.csv", "artifactPath": "/结果.csv", "downloadUrl": "https://files.example.test/signed", "fileSize": 71, "artifactId": "id-1"}
    call = AsyncMock(side_effect=[{"result": {"artifacts": [row], "nextToken": "next"}}, {"result": {"artifacts": []}}])
    monkeypatch.setattr(live, "rpc", call)
    result = await live._artifacts_result(SimpleNamespace(), "session-a")
    assert result["artifacts"] == [{k: v for k, v in row.items() if k != "downloadUrl"}]
    assert call.call_args_list[1].args[2] == {"SessionId": "session-a", "MaxResults": 1000, "NextToken": "next"}


@pytest.mark.asyncio
@pytest.mark.parametrize("result", [{"artifacts": None}, {"artifacts": [], "nextToken": 42}])
async def test_artifact_invalid_results_are_not_empty_success(monkeypatch, result):
    monkeypatch.setattr(live, "rpc", AsyncMock(return_value={"result": result}))
    with pytest.raises(ValueError):
        await live._artifacts_result(SimpleNamespace(), "session-a")


@pytest.mark.asyncio
async def test_artifact_stalled_cursor_is_bounded(monkeypatch):
    call = AsyncMock(return_value={"result": {"artifacts": [], "nextToken": "repeat"}})
    monkeypatch.setattr(live, "rpc", call)
    with pytest.raises(ValueError, match="pagination"):
        await live._artifacts_result(SimpleNamespace(), "session-a")
    assert call.await_count == 2


@pytest.mark.asyncio
async def test_artifact_content_preserves_utf8_and_path(monkeypatch):
    call = AsyncMock(return_value={"result": {"artifactContent": "编号,名称\n1,测试甲"}})
    monkeypatch.setattr(live, "rpc", call)
    assert await live._artifact_content_result(SimpleNamespace(), "session-a", "/结果.csv") == {"content": "编号,名称\n1,测试甲"}
    assert call.call_args.args[2] == {"SessionId": "session-a", "ArtifactPath": "/结果.csv", "IncludeContent": True, "IncludeDownloadUrl": False}


@pytest.mark.asyncio
async def test_download_without_content(monkeypatch):
    expected = {"downloadUrl": "https://files.example.test/signed", "downloadUrlExpireTime": "2026-12-25T06:00:00Z"}
    call = AsyncMock(side_effect=[{"result": {**expected, "artifactContent": "ignored"}}, {"result": {}}])
    monkeypatch.setattr(live, "rpc", call)
    assert await live._artifact_download_result(SimpleNamespace(), "session-b", "/报告.pdf") == expected
    assert call.call_args.args[2] == {"SessionId": "session-b", "ArtifactPath": "/报告.pdf", "IncludeContent": False, "IncludeDownloadUrl": True}
    with pytest.raises(ValueError):
        await live._artifact_download_result(SimpleNamespace(), "session-b", "/报告.pdf")


def test_download_route_sends_json_rpc_and_disables_caching(monkeypatch):
    import json
    from fastapi.testclient import TestClient
    from das_python import main

    monkeypatch.setenv("MOCK", "false")
    monkeypatch.setenv("ALIBABA_CLOUD_ACCESS_KEY_ID", "test-id")
    monkeypatch.setenv("ALIBABA_CLOUD_ACCESS_KEY_SECRET", "test-secret")
    url = "https://files.example.test/signed"
    rpc_result = {"DownloadUrl": url, "ArtifactContent": "ignored"}
    call = AsyncMock(return_value={"body": {"RequestId": "test", "JsonRpcResponse": {"Result": rpc_result}}})
    monkeypatch.setattr(main, "create_sdk_client", lambda cfg: SimpleNamespace(call_api_async=call))
    path = "/结果 #1+2.pdf"
    with TestClient(main.create_app()) as client:
        endpoint = "/api/sessions/session-a/artifacts/download"
        response = client.get(endpoint, params={"path": path})
        assert response.headers["cache-control"] == "no-store"
        assert response.json() == {"ok": True, "result": {"downloadUrl": url}}
        assert call.call_args.args[0].action == "GetAgentSessionArtifactMeta"
        assert json.loads(call.call_args.args[1].body["Params"]) == {
            "SessionId": "session-a", "ArtifactPath": path, "IncludeContent": False, "IncludeDownloadUrl": True,
        }
        assert client.get(endpoint, params={"path": ""}).json()["ok"] is False
        assert call.await_count == 1
        params = {"path": path, "redirect": "1"}
        assert client.get(endpoint, params=params, follow_redirects=False).status_code == 502
        signed = "https://test.oss-cn-shanghai-finance-1.aliyuncs.com/a?signature=%2B%2F"
        rpc_result["DownloadUrl"] = signed
        redirect = client.get(endpoint, params=params, follow_redirects=False)
        assert redirect.status_code == 302
        assert redirect.headers["location"] == signed
        assert redirect.headers["cache-control"] == "no-store"
