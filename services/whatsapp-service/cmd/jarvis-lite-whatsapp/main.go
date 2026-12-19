// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/engine"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/mcpstdio"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/server"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/store"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/types"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/version"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/wa"
	waLog "go.mau.fi/whatsmeow/util/log"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		log.Fatalf("jarvis-lite-whatsapp: %v", err)
	}
}

func run(args []string) error {
	// Fast-path subcommand: native zero-Node stdio <-> Streamable HTTP MCP proxy.
	if len(args) > 0 && (args[0] == "mcp-stdio" || args[0] == "--mcp-stdio") {
		return runMCPStdio(args[1:])
	}
	if len(args) > 0 && args[0] == "serve" {
		args = args[1:]
	}

	homeDir, err := os.UserHomeDir()
	if err != nil {
		return fmt.Errorf("resolve home dir: %w", err)
	}
	defaultLiteDir := filepath.Join(homeDir, ".jarvis-lite")
	defaultDB := envOrDefault("JARVIS_LITE_WA_DB", filepath.Join(defaultLiteDir, "data", "whatsapp.db"))
	defaultTokenFile := envOrDefault("JARVIS_LITE_WA_TOKEN_FILE", filepath.Join(defaultLiteDir, "secrets", "whatsapp.token"))
	defaultMediaDir := envOrDefault("JARVIS_LITE_WA_MEDIA_DIR", filepath.Join(defaultLiteDir, "data", "whatsapp-media"))
	defaultMode := envOrDefault("JARVIS_LITE_WA_MODE", "live")
	defaultPort := envIntOrDefault("JARVIS_LITE_WHATSAPP_PORT", types.DefaultPort)

	fs := flag.NewFlagSet("jarvis-lite-whatsapp", flag.ContinueOnError)
	showVersion := fs.Bool("version", false, "Print version and exit")
	port := fs.Int("port", defaultPort, "Loopback TCP port (always 127.0.0.1)")
	dbPath := fs.String("db", defaultDB, "Path to SQLite database")
	tokenFile := fs.String("token-file", defaultTokenFile, "Path to loopback auth token file")
	mediaDir := fs.String("media-dir", defaultMediaDir, "Directory for downloaded audio/media")
	mode := fs.String("mode", defaultMode, "Mode: live or mock")

	if err := fs.Parse(args); err != nil {
		return err
	}
	if *showVersion {
		fmt.Printf("jarvis-lite-whatsapp %s\n", types.ServiceVersion)
		return nil
	}

	resolvedDB := expandHome(*dbPath, homeDir)
	resolvedTokenFile := expandHome(*tokenFile, homeDir)
	resolvedMediaDir := expandHome(*mediaDir, homeDir)

	token, err := loadOrCreateToken(resolvedTokenFile)
	if err != nil {
		return fmt.Errorf("token: %w", err)
	}

	ctx, stopSignals := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stopSignals()

	st, err := store.Open(ctx, resolvedDB)
	if err != nil {
		return fmt.Errorf("open sqlite: %w", err)
	}
	defer func() { _ = st.Close() }()

	var waClient wa.WAClient
	var pollerFetcher version.Fetcher
	var pollerApplier version.Applier

	switch strings.ToLower(strings.TrimSpace(*mode)) {
	case "live":
		waClient, err = wa.NewWhatsMeowClient(ctx, wa.WhatsMeowConfig{
			DB:       st.DB(),
			MediaDir: resolvedMediaDir,
			Logger:   waLog.Stdout("whatsmeow", "WARN", false),
		})
		if err != nil {
			return fmt.Errorf("init whatsmeow: %w", err)
		}
	case "mock":
		waClient = wa.NewMockWAClient()
		bundled := version.BundledDefaultVersion()
		pollerFetcher = func(_ context.Context) (types.WAVersionTuple, error) { return bundled, nil }
		pollerApplier = func(_ types.WAVersionTuple) {}
	default:
		return fmt.Errorf("invalid --mode %q (expected live or mock)", *mode)
	}

	poller := version.NewPoller(ctx, version.Config{
		Store:     st,
		Interval:  version.DefaultPollInterval,
		AutoApply: true,
		Fetcher:   pollerFetcher,
		Applier:   pollerApplier,
	})

	eng, err := engine.New(engine.Config{
		Store:  st,
		Client: waClient,
		Poller: poller,
		Mode:   strings.ToLower(strings.TrimSpace(*mode)),
	})
	if err != nil {
		return fmt.Errorf("init engine: %w", err)
	}

	srv, err := server.New(server.Config{
		Port:   *port,
		Token:  token,
		Engine: eng,
	})
	if err != nil {
		return fmt.Errorf("init server: %w", err)
	}

	if err := eng.Start(ctx); err != nil {
		log.Printf("jarvis-lite-whatsapp: initial connect warning: %v", err)
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("jarvis-lite-whatsapp %s listening on http://%s (mode=%s)", types.ServiceVersion, srv.ListenAddr(), *mode)
		errCh <- srv.ListenAndServe()
	}()

	select {
	case err := <-errCh:
		_ = eng.Stop()
		return err
	case <-ctx.Done():
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
		_ = eng.Stop()
		return nil
	}
}

func runMCPStdio(args []string) error {
	defaultURL := envOrDefault("JARVIS_MCP_URL", envOrDefault("JARVIS_LITE_MCP_URL", ""))
	fs := flag.NewFlagSet("mcp-stdio", flag.ContinueOnError)
	url := fs.String("url", defaultURL, "Jarvis Streamable HTTP MCP URL (empty or 'auto' for dynamic discovery)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	endpoint := strings.TrimSpace(*url)
	if strings.EqualFold(endpoint, "auto") {
		endpoint = ""
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	return mcpstdio.Run(ctx, mcpstdio.Config{
		EndpointURL: endpoint,
		In:          os.Stdin,
		Out:         os.Stdout,
	})
}

func loadOrCreateToken(path string) (string, error) {
	if raw, err := os.ReadFile(path); err == nil {
		tok := strings.TrimSpace(string(raw))
		if len(tok) >= 16 {
			return tok, nil
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return "", err
	}
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	tok := hex.EncodeToString(buf)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(tok+"\n"), 0o600); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	return tok, nil
}

func expandHome(p, homeDir string) string {
	if p == "~" {
		return homeDir
	}
	if strings.HasPrefix(p, "~/") {
		return filepath.Join(homeDir, p[2:])
	}
	return p
}

func envOrDefault(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func envIntOrDefault(key string, def int) int {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}
