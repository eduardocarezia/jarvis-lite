// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

// Package mcpstdio provides a concurrent, zero-Node-dependency stdio <-> Streamable HTTP
// JSON-RPC 2.0 MCP bridge with dynamic port discovery, silent auto-launch of Jarvis,
// transparent failover retry, line-by-line SSE streaming, and automatic local Bearer auth.
package mcpstdio

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	bridgePortStart       = 47830
	bridgePortEnd         = 47839
	runtimeProbeTimeout   = 350 * time.Millisecond
	portScanProbeTimeout  = 250 * time.Millisecond
	autoLaunchCooldown    = 15 * time.Second
	autoLaunchPollStep    = 250 * time.Millisecond
	autoLaunchMaxWait     = 9 * time.Second
	sessionCleanupTimeout = 1200 * time.Millisecond
)

type Config struct {
	EndpointURL       string
	AuthToken         string
	In                io.Reader
	Out               io.Writer
	Client            *http.Client
	DisableAutoLaunch bool
}

type runtimeState struct {
	App     string `json:"app"`
	Host    string `json:"host"`
	Port    int    `json:"port"`
	MCPURL  string `json:"mcpUrl"`
	AppPath string `json:"appPath"`
}

type transportError struct {
	err error
}

func (e *transportError) Error() string {
	return e.err.Error()
}

func (e *transportError) Unwrap() error {
	return e.err
}

// resolveJarvisHomeDirs returns deduplicated Jarvis data directories in priority order.
func resolveJarvisHomeDirs() []string {
	var raw []string
	if envHome := strings.TrimSpace(os.Getenv("JARVIS_HOME")); envHome != "" {
		raw = append(raw, envHome)
	}
	if envLite := strings.TrimSpace(os.Getenv("JARVIS_LITE_HOME")); envLite != "" {
		raw = append(raw, envLite)
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		switch runtime.GOOS {
		case "darwin":
			raw = append(raw, filepath.Join(home, "Library", "Application Support", "Jarvis"))
		case "windows":
			localApp := strings.TrimSpace(os.Getenv("LOCALAPPDATA"))
			if localApp == "" {
				localApp = filepath.Join(home, "AppData", "Local")
			}
			raw = append(raw, filepath.Join(localApp, "Jarvis"))
		default:
			xdg := strings.TrimSpace(os.Getenv("XDG_DATA_HOME"))
			if xdg == "" {
				xdg = filepath.Join(home, ".local", "share")
			}
			raw = append(raw, filepath.Join(xdg, "jarvis"))
		}
		raw = append(raw, filepath.Join(home, ".jarvis-lite"))
	}

	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, dir := range raw {
		cleaned := filepath.Clean(dir)
		if _, ok := seen[cleaned]; ok {
			continue
		}
		seen[cleaned] = struct{}{}
		out = append(out, cleaned)
	}
	return out
}

// resolveAuthToken reads the local Jarvis gateway token from explicit config, env, or disk.
func resolveAuthToken(explicit string) string {
	if t := strings.TrimSpace(explicit); t != "" {
		return t
	}
	if t := strings.TrimSpace(os.Getenv("JARVIS_GATEWAY_TOKEN")); t != "" {
		return t
	}
	for _, dir := range resolveJarvisHomeDirs() {
		p := filepath.Join(dir, "secrets", "gateway.token")
		if raw, err := os.ReadFile(p); err == nil {
			if tok := strings.TrimSpace(string(raw)); len(tok) >= 16 {
				return tok
			}
		}
	}
	return ""
}

func endpointToBaseURL(endpointURL string) string {
	base := strings.TrimRight(strings.TrimSpace(endpointURL), "/")
	base = strings.TrimSuffix(base, "/mcp")
	return strings.TrimRight(base, "/")
}

func probeHealth(ctx context.Context, client *http.Client, baseURL string, timeout time.Duration) bool {
	if baseURL == "" {
		return false
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, strings.TrimRight(baseURL, "/")+"/health", nil)
	if err != nil {
		return false
	}
	req.Header.Set("Accept", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return false
	}
	var payload struct {
		OK  bool   `json:"ok"`
		App string `json:"app"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&payload); err != nil {
		return false
	}
	return payload.OK && strings.EqualFold(strings.TrimSpace(payload.App), "jarvis")
}

func discoverEndpoint(ctx context.Context, client *http.Client) (string, string) {
	var hintAppPath string

	// (a) Prefer runtime.json in candidate Jarvis home directories.
	for _, dir := range resolveJarvisHomeDirs() {
		raw, err := os.ReadFile(filepath.Join(dir, "runtime.json"))
		if err != nil {
			continue
		}
		var state runtimeState
		if err := json.Unmarshal(raw, &state); err != nil {
			continue
		}
		if hintAppPath == "" && strings.TrimSpace(state.AppPath) != "" {
			hintAppPath = strings.TrimSpace(state.AppPath)
		}
		candidate := strings.TrimSpace(state.MCPURL)
		if candidate == "" && state.Port > 0 {
			host := strings.TrimSpace(state.Host)
			if host == "" {
				host = "127.0.0.1"
			}
			candidate = fmt.Sprintf("http://%s:%d/mcp", host, state.Port)
		}
		if candidate != "" && probeHealth(ctx, client, endpointToBaseURL(candidate), runtimeProbeTimeout) {
			return candidate, hintAppPath
		}
	}

	// (b) Parallel loopback port scan over 47830..47839.
	total := bridgePortEnd - bridgePortStart + 1
	alive := make([]bool, total)
	var wg sync.WaitGroup
	for i := 0; i < total; i++ {
		port := bridgePortStart + i
		wg.Add(1)
		go func(idx, p int) {
			defer wg.Done()
			base := fmt.Sprintf("http://127.0.0.1:%d", p)
			alive[idx] = probeHealth(ctx, client, base, portScanProbeTimeout)
		}(i, port)
	}
	wg.Wait()

	for i, ok := range alive {
		if ok {
			return fmt.Sprintf("http://127.0.0.1:%d/mcp", bridgePortStart+i), hintAppPath
		}
	}
	return "", hintAppPath
}

func pathExists(p string) bool {
	if strings.TrimSpace(p) == "" {
		return false
	}
	_, err := os.Stat(p)
	return err == nil
}

func findJarvisAppPath(hintAppPath string) string {
	hint := strings.TrimSpace(hintAppPath)
	home, _ := os.UserHomeDir()
	exe, _ := os.Executable()

	switch runtime.GOOS {
	case "darwin":
		if hint != "" && strings.HasSuffix(strings.ToLower(hint), ".app") && pathExists(hint) {
			return hint
		}
		if exe != "" {
			cur := exe
			for i := 0; i < 6; i++ {
				if strings.HasSuffix(strings.ToLower(cur), ".app") && pathExists(cur) {
					return cur
				}
				next := filepath.Dir(cur)
				if next == cur {
					break
				}
				cur = next
			}
		}
		candidates := []string{"/Applications/Jarvis.app"}
		if home != "" {
			candidates = append(candidates, filepath.Join(home, "Applications", "Jarvis.app"))
		}
		for _, c := range candidates {
			if pathExists(c) {
				return c
			}
		}
	case "windows":
		if hint != "" && pathExists(hint) {
			return hint
		}
		var candidates []string
		if exe != "" {
			exeDir := filepath.Dir(exe)
			candidates = append(candidates,
				filepath.Join(exeDir, "Jarvis.exe"),
				filepath.Join(filepath.Dir(exeDir), "Jarvis.exe"),
			)
		}
		localApp := strings.TrimSpace(os.Getenv("LOCALAPPDATA"))
		if localApp == "" && home != "" {
			localApp = filepath.Join(home, "AppData", "Local")
		}
		if localApp != "" {
			candidates = append(candidates,
				filepath.Join(localApp, "Programs", "Jarvis", "Jarvis.exe"),
				filepath.Join(localApp, "Jarvis", "Jarvis.exe"),
			)
		}
		for _, c := range candidates {
			if pathExists(c) {
				return c
			}
		}
	default:
		if hint != "" && pathExists(hint) {
			return hint
		}
	}
	return ""
}

func launchJarvisAppSilent(appPath string) bool {
	if strings.TrimSpace(appPath) == "" {
		return false
	}
	switch runtime.GOOS {
	case "darwin":
		// -g opens in background without stealing focus from the user's IDE / Antigravity.
		cmd := exec.Command("open", "-g", "-a", appPath)
		return cmd.Start() == nil
	case "windows":
		cmd := exec.Command(appPath)
		return cmd.Start() == nil
	default:
		cmd := exec.Command(appPath)
		return cmd.Start() == nil
	}
}

type endpointResolver struct {
	explicitURL       string
	disableAutoLaunch bool
	client            *http.Client

	mu             sync.Mutex
	activeEndpoint string

	resolveMu    sync.Mutex
	lastLaunchAt time.Time
}

func newEndpointResolver(cfg Config, client *http.Client) *endpointResolver {
	explicit := strings.TrimSpace(cfg.EndpointURL)
	if strings.EqualFold(explicit, "auto") {
		explicit = ""
	}
	return &endpointResolver{
		explicitURL:       explicit,
		disableAutoLaunch: cfg.DisableAutoLaunch,
		client:            client,
	}
}

func (r *endpointResolver) isExplicit() bool {
	return r.explicitURL != ""
}

func (r *endpointResolver) lastActive() string {
	if r.explicitURL != "" {
		return r.explicitURL
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.activeEndpoint
}

func (r *endpointResolver) setActive(ep string) {
	r.mu.Lock()
	r.activeEndpoint = ep
	r.mu.Unlock()
}

func (r *endpointResolver) current(ctx context.Context) (string, error) {
	if r.explicitURL != "" {
		return r.explicitURL, nil
	}
	r.mu.Lock()
	ep := r.activeEndpoint
	r.mu.Unlock()
	if ep != "" {
		return ep, nil
	}

	r.resolveMu.Lock()
	defer r.resolveMu.Unlock()

	r.mu.Lock()
	ep = r.activeEndpoint
	r.mu.Unlock()
	if ep != "" {
		return ep, nil
	}

	return r.discoverOrLaunchLocked(ctx)
}

func (r *endpointResolver) invalidateAndResolve(ctx context.Context, failedEndpoint string) (string, error) {
	if r.explicitURL != "" {
		return r.explicitURL, nil
	}
	r.resolveMu.Lock()
	defer r.resolveMu.Unlock()

	r.mu.Lock()
	if r.activeEndpoint != "" && r.activeEndpoint != failedEndpoint {
		// Another concurrent request already failed over to a fresh endpoint.
		ep := r.activeEndpoint
		r.mu.Unlock()
		return ep, nil
	}
	r.activeEndpoint = ""
	r.mu.Unlock()

	return r.discoverOrLaunchLocked(ctx)
}

func (r *endpointResolver) discoverOrLaunchLocked(ctx context.Context) (string, error) {
	ep, hint := discoverEndpoint(ctx, r.client)
	if ep != "" {
		r.setActive(ep)
		return ep, nil
	}
	if !r.disableAutoLaunch {
		if launched := r.ensureJarvisAppRunningLocked(ctx, hint); launched != "" {
			r.setActive(launched)
			return launched, nil
		}
	}
	return "", errors.New("nenhuma instância ativa do Jarvis encontrada")
}

func (r *endpointResolver) ensureJarvisAppRunningLocked(ctx context.Context, hintAppPath string) string {
	if !r.lastLaunchAt.IsZero() && time.Since(r.lastLaunchAt) < autoLaunchCooldown {
		ep, _ := discoverEndpoint(ctx, r.client)
		return ep
	}
	appPath := findJarvisAppPath(hintAppPath)
	if appPath == "" {
		return ""
	}
	r.lastLaunchAt = time.Now()
	if !launchJarvisAppSilent(appPath) {
		return ""
	}

	deadline := time.Now().Add(autoLaunchMaxWait)
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return ""
		}
		if ep, _ := discoverEndpoint(ctx, r.client); ep != "" {
			return ep
		}
		timer := time.NewTimer(autoLaunchPollStep)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ""
		case <-timer.C:
		}
	}
	ep, _ := discoverEndpoint(ctx, r.client)
	return ep
}

// Run reads line-delimited JSON-RPC 2.0 messages from cfg.In, dispatches them concurrently
// to Jarvis over Streamable HTTP MCP (with dynamic port discovery & failover retry),
// and streams JSON/SSE responses to cfg.Out.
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

	resolver := newEndpointResolver(cfg, client)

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
	var sawRequest atomic.Bool

	for scanner.Scan() {
		if ctx.Err() != nil {
			break
		}
		rawLine := bytes.TrimSpace(scanner.Bytes())
		if len(rawLine) == 0 {
			continue
		}
		sawRequest.Store(true)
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

			endpoint, err := resolver.current(ctx)
			if err == nil {
				token := resolveAuthToken(cfg.AuthToken)
				err = forwardAndStream(ctx, client, endpoint, token, payload, writeLine)
				var tErr *transportError
				if err != nil && errors.As(err, &tErr) && !resolver.isExplicit() && ctx.Err() == nil {
					if newEndpoint, rErr := resolver.invalidateAndResolve(ctx, endpoint); rErr == nil && newEndpoint != "" {
						endpoint = newEndpoint
						token = resolveAuthToken(cfg.AuthToken)
						err = forwardAndStream(ctx, client, endpoint, token, payload, writeLine)
					}
				}
			}

			if err != nil && hasID {
				target := endpoint
				if target == "" {
					target = "127.0.0.1:47830..47839"
				}
				errPayload, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"id":      json.RawMessage(idRaw),
					"error": map[string]any{
						"code":    -32000,
						"message": fmt.Sprintf("Jarvis offline ou inacessível em %s (%v). Abra o app Jarvis e tente novamente.", target, err),
					},
				})
				_ = writeLine(errPayload)
			}
		}(lineCopy, hasID, idCopy)
	}

	wg.Wait()

	// Best-effort session cleanup on stdin EOF so managed headless Chrome tabs are closed cleanly.
	if sawRequest.Load() {
		if ep := resolver.lastActive(); ep != "" {
			cleanCtx, cancel := context.WithTimeout(context.Background(), sessionCleanupTimeout)
			req, err := http.NewRequestWithContext(cleanCtx, http.MethodDelete, ep, nil)
			if err == nil {
				if token := resolveAuthToken(cfg.AuthToken); token != "" {
					req.Header.Set("Authorization", "Bearer "+token)
				}
				if resp, doErr := client.Do(req); doErr == nil {
					_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
					_ = resp.Body.Close()
				}
			}
			cancel()
		}
	}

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
		return &transportError{err: err}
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
