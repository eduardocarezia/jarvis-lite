// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

package mcpstdio_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/mcpstdio"
)

func TestMCPStdioProxyHandlesJSONAndSSEWithAuth(t *testing.T) {
	var sawBearer atomic.Int32
	var sawDelete atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			if r.Header.Get("Authorization") == "Bearer test-secret-token-123456" {
				sawDelete.Add(1)
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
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
		EndpointURL:       srv.URL,
		AuthToken:         "test-secret-token-123456",
		In:                strings.NewReader(input),
		Out:               &out,
		DisableAutoLaunch: true,
	})
	if err != nil {
		t.Fatalf("proxy run: %v", err)
	}

	if sawBearer.Load() != 3 {
		t.Fatalf("expected Authorization Bearer on all 3 POST requests, got %d", sawBearer.Load())
	}
	if sawDelete.Load() != 1 {
		t.Fatalf("expected 1 authenticated DELETE cleanup on stdin EOF, got %d", sawDelete.Load())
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

func newMockJarvisServer(t *testing.T, tag string, expectedToken string) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/health" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"app":"jarvis","version":"1.2.1"}`))
			return
		}
		if r.Method == http.MethodDelete && r.URL.Path == "/mcp" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.URL.Path != "/mcp" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if expectedToken != "" && r.Header.Get("Authorization") != "Bearer "+expectedToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%s,"result":{"server":"%s","method":"%s"}}`, string(req.ID), tag, req.Method)
	}))
}

func writeRuntimeJSON(t *testing.T, homeDir, mcpURL string) {
	t.Helper()
	payload, err := json.Marshal(map[string]any{
		"app":    "jarvis",
		"mcpUrl": mcpURL,
	})
	if err != nil {
		t.Fatalf("marshal runtime.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(homeDir, "runtime.json"), payload, 0o600); err != nil {
		t.Fatalf("write runtime.json: %v", err)
	}
}

func TestMCPStdioAutoDiscoveryFromRuntimeJSON(t *testing.T) {
	homeDir := t.TempDir()
	token := "auto-discovery-token-9876543210"
	if err := os.MkdirAll(filepath.Join(homeDir, "secrets"), 0o700); err != nil {
		t.Fatalf("mkdir secrets: %v", err)
	}
	if err := os.WriteFile(filepath.Join(homeDir, "secrets", "gateway.token"), []byte(token+"\n"), 0o600); err != nil {
		t.Fatalf("write token: %v", err)
	}

	srv := newMockJarvisServer(t, "discovered-1", token)
	defer srv.Close()
	writeRuntimeJSON(t, homeDir, srv.URL+"/mcp")

	t.Setenv("JARVIS_HOME", homeDir)
	t.Setenv("JARVIS_LITE_HOME", "")
	t.Setenv("JARVIS_GATEWAY_TOKEN", "")

	var out bytes.Buffer
	err := mcpstdio.Run(context.Background(), mcpstdio.Config{
		EndpointURL:       "", // auto-discovery mode
		In:                strings.NewReader(`{"jsonrpc":"2.0","id":7,"method":"tools/list","params":{}}` + "\n"),
		Out:               &out,
		DisableAutoLaunch: true,
	})
	if err != nil {
		t.Fatalf("proxy run: %v", err)
	}

	got := strings.TrimSpace(out.String())
	if !strings.Contains(got, `"server":"discovered-1"`) || !strings.Contains(got, `"id":7`) {
		t.Fatalf("expected auto-discovered response from server 1, got: %s", got)
	}
}

func TestMCPStdioPortFailoverOnConnectionRefused(t *testing.T) {
	homeDir := t.TempDir()
	token := "failover-token-1234567890abcdef"
	if err := os.MkdirAll(filepath.Join(homeDir, "secrets"), 0o700); err != nil {
		t.Fatalf("mkdir secrets: %v", err)
	}
	if err := os.WriteFile(filepath.Join(homeDir, "secrets", "gateway.token"), []byte(token+"\n"), 0o600); err != nil {
		t.Fatalf("write token: %v", err)
	}

	srv1 := newMockJarvisServer(t, "srv-1", token)
	srv2 := newMockJarvisServer(t, "srv-2", token)
	defer srv2.Close()

	writeRuntimeJSON(t, homeDir, srv1.URL+"/mcp")
	t.Setenv("JARVIS_HOME", homeDir)
	t.Setenv("JARVIS_LITE_HOME", "")
	t.Setenv("JARVIS_GATEWAY_TOKEN", "")

	inR, inW := io.Pipe()
	outR, outW := io.Pipe()

	runErrCh := make(chan error, 1)
	go func() {
		runErrCh <- mcpstdio.Run(context.Background(), mcpstdio.Config{
			EndpointURL:       "", // auto mode
			In:                inR,
			Out:               outW,
			DisableAutoLaunch: true,
		})
		_ = outW.Close()
	}()

	reader := bufio.NewReader(outR)

	// 1st request hits srv1
	if _, err := io.WriteString(inW, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`+"\n"); err != nil {
		t.Fatalf("write req 1: %v", err)
	}
	line1, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("read resp 1: %v", err)
	}
	if !strings.Contains(line1, `"server":"srv-1"`) {
		t.Fatalf("expected first request on srv-1, got: %s", line1)
	}

	// Simulate Jarvis restart on a new port: close srv1 and update runtime.json -> srv2
	srv1.Close()
	writeRuntimeJSON(t, homeDir, srv2.URL+"/mcp")

	// 2nd request must transparently detect connection refused, re-discover srv2, and succeed!
	if _, err := io.WriteString(inW, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`+"\n"); err != nil {
		t.Fatalf("write req 2: %v", err)
	}
	line2, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("read resp 2: %v", err)
	}
	if !strings.Contains(line2, `"server":"srv-2"`) || strings.Contains(line2, `"error"`) {
		t.Fatalf("expected transparent failover to srv-2 without error, got: %s", line2)
	}

	_ = inW.Close()
	if err := <-runErrCh; err != nil {
		t.Fatalf("proxy run exit: %v", err)
	}
}
