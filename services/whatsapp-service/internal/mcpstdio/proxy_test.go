// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

package mcpstdio_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/mcpstdio"
)

func TestMCPStdioProxyHandlesJSONAndSSEWithAuth(t *testing.T) {
	var sawBearer atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer test-secret-token-123456" {
			sawBearer.Add(1)
		}
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		method, _ := req["method"].(string)
		switch method {
		case "notifications/initialized":
			w.WriteHeader(http.StatusAccepted)
			return
		case "initialize":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte("event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2024-11-05\"}}\n\n"))
			return
		default:
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}`))
		}
	}))
	defer srv.Close()

	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
	}, "\n") + "\n"

	var out bytes.Buffer
	err := mcpstdio.Run(context.Background(), mcpstdio.Config{
		EndpointURL: srv.URL,
		AuthToken:   "test-secret-token-123456",
		In:          strings.NewReader(input),
		Out:         &out,
	})
	if err != nil {
		t.Fatalf("proxy run: %v", err)
	}

	if sawBearer.Load() != 3 {
		t.Fatalf("expected Authorization Bearer on all 3 requests, got %d", sawBearer.Load())
	}

	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 output lines (notification suppressed), got %d: %q", len(lines), out.String())
	}
	joined := strings.Join(lines, "\n")
	if !strings.Contains(joined, `"protocolVersion":"2024-11-05"`) {
		t.Fatalf("missing SSE parsed response in output: %s", joined)
	}
	if !strings.Contains(joined, `"tools":[]`) {
		t.Fatalf("missing JSON response in output: %s", joined)
	}
}
