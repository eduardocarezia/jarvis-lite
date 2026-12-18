// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

// Package mcpstdio provides a concurrent, zero-Node-dependency stdio <-> Streamable HTTP
// JSON-RPC 2.0 MCP bridge with line-by-line SSE streaming and automatic local Bearer token
// authentication so stdio-only clients (like Claude Desktop) connect reliably to Jarvis.
package mcpstdio

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

type Config struct {
	EndpointURL string
	AuthToken   string
	In          io.Reader
	Out         io.Writer
	Client      *http.Client
}

// resolveAuthToken reads the local Jarvis gateway token from explicit config, env, or disk.
func resolveAuthToken(explicit string) string {
	if t := strings.TrimSpace(explicit); t != "" {
		return t
	}
	if t := strings.TrimSpace(os.Getenv("JARVIS_GATEWAY_TOKEN")); t != "" {
		return t
	}
	candidates := []string{}
	if envHome := strings.TrimSpace(os.Getenv("JARVIS_HOME")); envHome != "" {
		candidates = append(candidates, filepath.Join(envHome, "secrets", "gateway.token"))
	}
	if envLite := strings.TrimSpace(os.Getenv("JARVIS_LITE_HOME")); envLite != "" {
		candidates = append(candidates, filepath.Join(envLite, "secrets", "gateway.token"))
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		switch runtime.GOOS {
		case "darwin":
			candidates = append(candidates, filepath.Join(home, "Library", "Application Support", "Jarvis", "secrets", "gateway.token"))
		case "windows":
			localApp := os.Getenv("LOCALAPPDATA")
			if localApp == "" {
				localApp = filepath.Join(home, "AppData", "Local")
			}
			candidates = append(candidates, filepath.Join(localApp, "Jarvis", "secrets", "gateway.token"))
		default:
			candidates = append(candidates, filepath.Join(home, ".local", "share", "jarvis", "secrets", "gateway.token"))
		}
		candidates = append(candidates, filepath.Join(home, ".jarvis-lite", "secrets", "gateway.token"))
	}

	for _, p := range candidates {
		if raw, err := os.ReadFile(p); err == nil {
			if tok := strings.TrimSpace(string(raw)); len(tok) >= 16 {
				return tok
			}
		}
	}
	return ""
}

// Run reads line-delimited JSON-RPC 2.0 messages from cfg.In, dispatches them concurrently
// to cfg.EndpointURL over Streamable HTTP MCP, and streams JSON/SSE responses to cfg.Out.
func Run(ctx context.Context, cfg Config) error {
	client := cfg.Client
	if client == nil {
		// No blanket short timeout so SSE streams & long tool calls do not abort prematurely;
		// per-request timeouts are controlled via ctx / server-side Two-Phase Async bounds.
		client = &http.Client{
			Transport: &http.Transport{
				ResponseHeaderTimeout: 35 * time.Second,
				IdleConnTimeout:       90 * time.Second,
			},
		}
	}

	var outMu sync.Mutex
	writeLine := func(payload []byte) error {
		trimmed := bytes.TrimSpace(payload)
		if len(trimmed) == 0 {
			return nil
		}
		var compacted bytes.Buffer
		if err := json.Compact(&compacted, trimmed); err == nil {
			trimmed = compacted.Bytes()
		}
		outMu.Lock()
		defer outMu.Unlock()
		_, err := fmt.Fprintf(cfg.Out, "%s\n", trimmed)
		return err
	}

	scanner := bufio.NewScanner(cfg.In)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)

	var wg sync.WaitGroup
	// Concurrency cap prevents runaway fan-out while keeping pings & tool calls unblocked.
	sem := make(chan struct{}, 8)

	for scanner.Scan() {
		if ctx.Err() != nil {
			break
		}
		rawLine := bytes.TrimSpace(scanner.Bytes())
		if len(rawLine) == 0 {
			continue
		}
		lineCopy := append([]byte(nil), rawLine...)

		var probe struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		_ = json.Unmarshal(lineCopy, &probe)
		hasID := len(bytes.TrimSpace(probe.ID)) > 0
		idCopy := append([]byte(nil), bytes.TrimSpace(probe.ID)...)

		sem <- struct{}{}
		wg.Add(1)
		go func(payload []byte, hasID bool, idRaw []byte) {
			defer wg.Done()
			defer func() { <-sem }()

			token := resolveAuthToken(cfg.AuthToken)
			err := forwardAndStream(ctx, client, cfg.EndpointURL, token, payload, writeLine)
			if err != nil && hasID {
				errPayload, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"id":      json.RawMessage(idRaw),
					"error": map[string]any{
						"code":    -32000,
						"message": fmt.Sprintf("Jarvis offline ou inacessível em %s (%v). Abra o app Jarvis e tente novamente.", cfg.EndpointURL, err),
					},
				})
				_ = writeLine(errPayload)
			}
		}(lineCopy, hasID, idCopy)
	}

	wg.Wait()
	if err := scanner.Err(); err != nil {
		return err
	}
	return ctx.Err()
}

func forwardAndStream(
	ctx context.Context,
	client *http.Client,
	endpointURL string,
	authToken string,
	payload []byte,
	emit func([]byte) error,
) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if authToken != "" {
		req.Header.Set("Authorization", "Bearer "+authToken)
	}

	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusAccepted || resp.StatusCode == http.StatusNoContent {
		return nil
	}

	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	if strings.Contains(ct, "text/event-stream") {
		return streamSSE(resp.Body, emit)
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return err
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	if resp.StatusCode >= 400 && !json.Valid(trimmed) {
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, string(trimmed))
	}
	return emit(trimmed)
}

// streamSSE flushes each SSE `data:` event immediately line-by-line instead of waiting for EOF (GAP-05).
func streamSSE(r io.Reader, emit func([]byte) error) error {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 16*1024*1024)
	var dataLines [][]byte
	flush := func() error {
		if len(dataLines) == 0 {
			return nil
		}
		joined := bytes.TrimSpace(bytes.Join(dataLines, []byte("\n")))
		dataLines = dataLines[:0]
		if len(joined) > 0 && json.Valid(joined) {
			return emit(joined)
		}
		return nil
	}

	for sc.Scan() {
		line := sc.Bytes()
		if len(bytes.TrimSpace(line)) == 0 {
			if err := flush(); err != nil {
				return err
			}
			continue
		}
		if bytes.HasPrefix(line, []byte("data:")) {
			val := bytes.TrimSpace(bytes.TrimPrefix(line, []byte("data:")))
			dataLines = append(dataLines, append([]byte(nil), val...))
		}
	}
	if err := flush(); err != nil {
		return err
	}
	return sc.Err()
}
