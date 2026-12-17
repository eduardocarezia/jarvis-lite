// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

// Package mcpstdio provides a tiny, zero-Node-dependency stdio <-> Streamable HTTP
// JSON-RPC 2.0 MCP bridge so stdio-only clients (like Claude Desktop) can connect
// seamlessly to the local Jarvis Lite MCP server (http://127.0.0.1:47830/mcp).
package mcpstdio

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

type Config struct {
	EndpointURL string
	In          io.Reader
	Out         io.Writer
	Client      *http.Client
}

// Run reads line-delimited JSON-RPC 2.0 messages from cfg.In, forwards each to
// cfg.EndpointURL over Streamable HTTP MCP, and writes JSON-RPC responses to cfg.Out.
func Run(ctx context.Context, cfg Config) error {
	client := cfg.Client
	if client == nil {
		client = &http.Client{Timeout: 90 * time.Second}
	}

	scanner := bufio.NewScanner(cfg.In)
	// Allow large base64 screenshot payloads (up to 16 MiB per JSON-RPC message).
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)

	for scanner.Scan() {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}

		// Inspect whether this message is a JSON-RPC notification (no id field).
		var probe struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		_ = json.Unmarshal(line, &probe)
		hasID := len(bytes.TrimSpace(probe.ID)) > 0

		responses, err := forwardJSONRPC(ctx, client, cfg.EndpointURL, line)
		if err != nil {
			if hasID {
				errPayload, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"id":      json.RawMessage(bytes.TrimSpace(probe.ID)),
					"error": map[string]any{
						"code":    -32000,
						"message": fmt.Sprintf("Jarvis Lite offline ou inacessível em %s (%v). Abra o app Jarvis Lite e tente novamente.", cfg.EndpointURL, err),
					},
				})
				if _, wErr := fmt.Fprintf(cfg.Out, "%s\n", errPayload); wErr != nil {
					return wErr
				}
			}
			continue
		}

		for _, resp := range responses {
			trimmed := bytes.TrimSpace(resp)
			if len(trimmed) == 0 {
				continue
			}
			var compacted bytes.Buffer
			if err := json.Compact(&compacted, trimmed); err == nil {
				trimmed = compacted.Bytes()
			}
			if _, wErr := fmt.Fprintf(cfg.Out, "%s\n", trimmed); wErr != nil {
				return wErr
			}
		}
	}

	if err := scanner.Err(); err != nil {
		return err
	}
	return nil
}

func forwardJSONRPC(ctx context.Context, client *http.Client, endpointURL string, payload []byte) ([][]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")

	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusAccepted || resp.StatusCode == http.StatusNoContent {
		return nil, nil
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return nil, err
	}

	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	if strings.Contains(ct, "text/event-stream") {
		return parseSSEMessages(raw), nil
	}

	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil
	}
	if resp.StatusCode >= 400 && !json.Valid(trimmed) {
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, string(trimmed))
	}
	return [][]byte{trimmed}, nil
}

func parseSSEMessages(raw []byte) [][]byte {
	var out [][]byte
	var dataLines [][]byte
	flush := func() {
		if len(dataLines) == 0 {
			return
		}
		joined := bytes.TrimSpace(bytes.Join(dataLines, []byte("\n")))
		if len(joined) > 0 && json.Valid(joined) {
			out = append(out, joined)
		}
		dataLines = dataLines[:0]
	}

	sc := bufio.NewScanner(bytes.NewReader(raw))
	sc.Buffer(make([]byte, 64*1024), 16*1024*1024)
	for sc.Scan() {
		line := sc.Bytes()
		if len(bytes.TrimSpace(line)) == 0 {
			flush()
			continue
		}
		if bytes.HasPrefix(line, []byte("data:")) {
			val := bytes.TrimSpace(bytes.TrimPrefix(line, []byte("data:")))
			dataLines = append(dataLines, val)
		}
	}
	flush()
	return out
}
