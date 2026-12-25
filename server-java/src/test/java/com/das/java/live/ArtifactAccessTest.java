package com.das.java.live;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import com.aliyun.sdk.service.dataworks_public20240518.AsyncClient;
import com.aliyun.sdk.service.dataworks_public20240518.models.ListAgentSessionArtifactsRequest;
import com.das.java.config.AppConfig;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

class ArtifactAccessTest {
    private static CompletableFuture<PopAdapter.Output> output(Map<String, Object> result) {
        var out = new PopAdapter.Output();
        out.statusCode = 200;
        out.body = Map.of("RequestId", "fixture-request", "JsonRpcResponse", Map.of("Result", result));
        return CompletableFuture.completedFuture(out);
    }

    @Test void excludesDownloadFieldsAndReadsAllPages() throws Exception {
        var pop = mock(PopAdapter.class);
        var row = Map.of("ArtifactName", "结果.csv", "ArtifactPath", "/结果.csv", "DownloadUrl", "https://files.example.test/signed", "FileSize", 71, "ArtifactId", "id-1");
        when(pop.callRequest(eq("ListAgentSessionArtifacts"), any())).thenReturn(
            output(Map.of("Artifacts", List.of(row), "NextToken", "next")), output(Map.of("Artifacts", List.of())));
        try (var client = new LiveClient(mock(AppConfig.class), pop, mock(AsyncClient.class), mock(AsyncClient.class))) {
            var result = client.artifacts("session-a");
            assertEquals(List.of(Map.of("artifactName", "结果.csv", "artifactPath", "/结果.csv", "fileSize", 71, "artifactId", "id-1")), result.get("artifacts"));
            var requests = ArgumentCaptor.forClass(ListAgentSessionArtifactsRequest.class);
            verify(pop, times(2)).callRequest(eq("ListAgentSessionArtifacts"), requests.capture());
            assertEquals("session-a", requests.getAllValues().get(0).getParams().getSessionId());
            assertEquals("next", requests.getAllValues().get(1).getParams().getNextToken());
        }
    }

    @Test void repeatedCursorFailsWithoutReturningPartialSuccess() throws Exception {
        var pop = mock(PopAdapter.class);
        when(pop.callRequest(eq("ListAgentSessionArtifacts"), any())).thenReturn(output(Map.of("Artifacts", List.of(), "NextToken", "repeat")));
        try (var client = new LiveClient(mock(AppConfig.class), pop, mock(AsyncClient.class), mock(AsyncClient.class))) {
            assertThrows(IllegalStateException.class, () -> client.artifacts("session-a"));
            verify(pop, times(2)).callRequest(eq("ListAgentSessionArtifacts"), any());
        }
    }

    @Test void contentReadsCorrectPathAndPreservesChineseText() throws Exception {
        var pop = mock(PopAdapter.class);
        when(pop.call(eq("GetAgentSessionArtifactMeta"), anyString(), anyMap())).thenReturn(output(Map.of("ArtifactContent", "编号,名称\n1,测试甲")));
        try (var client = new LiveClient(mock(AppConfig.class), pop, mock(AsyncClient.class), mock(AsyncClient.class))) {
            assertEquals(Map.of("content", "编号,名称\n1,测试甲"), client.artifactContent("session-a", "/结果.csv"));
            verify(pop).call(eq("GetAgentSessionArtifactMeta"), anyString(), eq(Map.of("SessionId", "session-a",
                "ArtifactPath", "/结果.csv", "IncludeContent", true, "IncludeDownloadUrl", false)));
        }
    }

    @Test void downloadExcludesContentAndRequiresSignedUrl() throws Exception {
        var pop = mock(PopAdapter.class);
        String url = "https://files.example.test/signed";
        String expiry = "2026-12-25T06:00:00Z";
        when(pop.call(eq("GetAgentSessionArtifactMeta"), anyString(), anyMap())).thenReturn(
            output(Map.of("DownloadUrl", url, "DownloadUrlExpireTime", expiry, "ArtifactContent", "ignored")), output(Map.of()));
        try (var client = new LiveClient(mock(AppConfig.class), pop, mock(AsyncClient.class), mock(AsyncClient.class))) {
            assertEquals(Map.of("downloadUrl", url, "downloadUrlExpireTime", expiry), client.artifactDownload("session-b", "/报告.pdf"));
            verify(pop).call(eq("GetAgentSessionArtifactMeta"), anyString(), eq(Map.of("SessionId", "session-b",
                "ArtifactPath", "/报告.pdf", "IncludeContent", false, "IncludeDownloadUrl", true)));
            assertThrows(IllegalStateException.class, () -> client.artifactDownload("session-b", "/报告.pdf"));
        }
    }

    @Test void invalidCursorCannotSilentlyTruncateAList() throws Exception {
        var pop = mock(PopAdapter.class);
        when(pop.callRequest(eq("ListAgentSessionArtifacts"), any())).thenReturn(output(Map.of("Artifacts", List.of(), "NextToken", 42)));
        try (var client = new LiveClient(mock(AppConfig.class), pop, mock(AsyncClient.class), mock(AsyncClient.class))) {
            assertThrows(IllegalStateException.class, () -> client.artifacts("session-a"));
        }
    }

    @Test void nativeLinksRedirectOnlyToSignedOssLocations() throws Exception {
        var client = mock(LiveClient.class);
        String url = "https://test.oss-cn-shanghai-finance-1.aliyuncs.com/a?signature=%2B%2F";
        when(client.artifactDownload("session-a", "/a")).thenReturn(
            Map.of("downloadUrl", url), Map.of("downloadUrl", "https://unrelated.example/"));
        var api = new com.das.java.web.RestApiController(mock(AppConfig.class), new LiveClientHolder(client));
        var redirect = api.artifactDownload("session-a", "/a", "1");
        assertEquals(302, redirect.getStatusCode().value());
        assertEquals(url, redirect.getHeaders().getFirst("Location"));
        assertEquals("no-store", redirect.getHeaders().getCacheControl());
        assertEquals(502, api.artifactDownload("session-a", "/a", "1").getStatusCode().value());
    }
}
