// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

package server

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/engine"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/store"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/types"
)

type Config struct {
	Port   int
	Token  string
	Engine *engine.Engine
	Hub    *EventHub
}

type Server struct {
	port       int
	token      string
	engine     *engine.Engine
	hub        *EventHub
	httpServer *http.Server
	handler    http.Handler
}

func New(cfg Config) (*Server, error) {
	if cfg.Engine == nil {
		return nil, errors.New("engine is required")
	}
	if strings.TrimSpace(cfg.Token) == "" {
		return nil, errors.New("token must not be empty")
	}
	port := cfg.Port
	if port == 0 {
		port = types.DefaultPort
	}
	hub := cfg.Hub
	if hub == nil {
		hub = NewEventHub()
	}
	cfg.Engine.SetEmitter(hub.Emit)

	s := &Server{
		port:   port,
		token:  cfg.Token,
		engine: cfg.Engine,
		hub:    hub,
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("GET /api/v1/status", s.handleStatus)
	mux.HandleFunc("PUT /api/v1/settings", s.handleSettings)

	mux.HandleFunc("POST /api/v1/pairing/qr", s.handlePairingQR)
	mux.HandleFunc("POST /api/v1/pairing/code", s.handlePairingCode)
	mux.HandleFunc("POST /api/v1/pairing/logout", s.handlePairingLogout)

	mux.HandleFunc("GET /api/v1/chats", s.handleListChats)
	mux.HandleFunc("GET /api/v1/messages", s.handleListMessages)
	mux.HandleFunc("GET /api/v1/messages/search", s.handleSearchMessages)
	mux.HandleFunc("GET /api/v1/contacts", s.handleListContacts)
	mux.HandleFunc("POST /api/v1/send", s.handleSendText)

	mux.HandleFunc("GET /ws/events", s.handleWSEvents)

	s.handler = s.securityMiddleware(mux)
	s.httpServer = &http.Server{
		Addr:              s.ListenAddr(),
		Handler:           s.handler,
		ReadHeaderTimeout: 10 * time.Second,
	}
	return s, nil
}

func (s *Server) ListenAddr() string {
	return fmt.Sprintf("%s:%d", types.DefaultLoopbackHost, s.port)
}

func (s *Server) Handler() http.Handler { return s.handler }

func (s *Server) ListenAndServe() error {
	ln, err := net.Listen("tcp", s.ListenAddr())
	if err != nil {
		return fmt.Errorf("listen %s: %w", s.ListenAddr(), err)
	}
	err = s.httpServer.Serve(ln)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func (s *Server) Shutdown(ctx context.Context) error {
	s.hub.Close()
	return s.httpServer.Shutdown(ctx)
}

func (s *Server) securityMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isLoopbackHost(r.Host) {
			writeProtocolError(w, http.StatusForbidden, "FORBIDDEN_HOST", "somente loopback 127.0.0.1 permitido")
			return
		}
		if r.URL.Path != "/health" {
			if !s.isAuthorized(r) {
				writeProtocolError(w, http.StatusUnauthorized, "UNAUTHORIZED", "token inválido ou ausente")
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) isAuthorized(r *http.Request) bool {
	if provided := strings.TrimSpace(r.Header.Get(types.AuthHeaderName)); provided != "" {
		return subtle.ConstantTimeCompare([]byte(provided), []byte(s.token)) == 1
	}
	if qTok := strings.TrimSpace(r.URL.Query().Get("token")); qTok != "" {
		return subtle.ConstantTimeCompare([]byte(qTok), []byte(s.token)) == 1
	}
	return false
}

func isLoopbackHost(hostHeader string) bool {
	h := strings.TrimSpace(hostHeader)
	if h == "" {
		return false
	}
	if host, _, err := net.SplitHostPort(h); err == nil {
		h = host
	}
	h = strings.ToLower(strings.Trim(h, "[]"))
	return h == "127.0.0.1" || h == "localhost" || h == "::1"
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.engine.Health(r.Context()))
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	pairing := s.engine.PairingState()
	stats, _ := s.engine.Stats(r.Context())
	health := s.engine.Health(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"running":   true,
		"connected": pairing.Status == types.PairingStatusPaired,
		"allowSend": s.engine.IsSendAllowed(),
		"pairing":   pairing,
		"stats":     stats,
		"waVersion": health.WAVersionStatus.CurrentClientVersion.String(),
	})
}

func (s *Server) handleSettings(w http.ResponseWriter, r *http.Request) {
	var body struct {
		AllowSend *bool `json:"allowSend"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeProtocolError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	if body.AllowSend != nil {
		if _, err := s.engine.SetAllowSend(r.Context(), *body.AllowSend); err != nil {
			writeEngineError(w, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"allowSend": s.engine.IsSendAllowed(),
	})
}

func (s *Server) handlePairingQR(w http.ResponseWriter, r *http.Request) {
	st, err := s.engine.StartQRPairing(r.Context())
	if err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handlePairingCode(w http.ResponseWriter, r *http.Request) {
	var body struct {
		PhoneNumber string `json:"phoneNumber"`
		Phone       string `json:"phone"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeProtocolError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	phone := strings.TrimSpace(body.PhoneNumber)
	if phone == "" {
		phone = strings.TrimSpace(body.Phone)
	}
	st, err := s.engine.StartPhoneCodePairing(r.Context(), phone)
	if err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handlePairingLogout(w http.ResponseWriter, r *http.Request) {
	st, err := s.engine.Logout(r.Context())
	if err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleListChats(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	chats, err := s.engine.ListChats(r.Context(), store.ChatFilter{
		Query:           strings.TrimSpace(q.Get("query")),
		IncludeArchived: q.Get("includeArchived") == "true",
		GroupsOnly:      q.Get("groupsOnly") == "true",
		DirectOnly:      q.Get("directOnly") == "true",
		UnreadOnly:      q.Get("unreadOnly") == "true",
		Limit:           parseIntDefault(q.Get("limit"), 50),
	})
	if err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"chats": chats, "count": len(chats)})
}

func (s *Server) handleListMessages(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	var fromMePtr *bool
	if fm := strings.TrimSpace(q.Get("fromMe")); fm == "true" || fm == "false" {
		v := fm == "true"
		fromMePtr = &v
	}
	msgs, chat, err := s.engine.ListMessages(r.Context(), store.MessageFilter{
		ChatJID: strings.TrimSpace(q.Get("chatJid")),
		Query:   strings.TrimSpace(q.Get("query")),
		Kind:    strings.TrimSpace(q.Get("kind")),
		FromMe:  fromMePtr,
		Limit:   parseIntDefault(q.Get("limit"), 50),
		Offset:  parseIntDefault(q.Get("offset"), 0),
	}, strings.TrimSpace(q.Get("chat")))
	if err != nil {
		writeEngineError(w, err)
		return
	}
	resp := map[string]any{"messages": msgs, "count": len(msgs)}
	if chat != nil {
		resp["chat"] = chat
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleSearchMessages(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	queryText := strings.TrimSpace(q.Get("query"))
	if queryText == "" {
		queryText = strings.TrimSpace(q.Get("q"))
	}
	if queryText == "" {
		writeProtocolError(w, http.StatusBadRequest, "INVALID_REQUEST", "parâmetro query é obrigatório")
		return
	}
	msgs, chat, err := s.engine.ListMessages(r.Context(), store.MessageFilter{
		ChatJID: strings.TrimSpace(q.Get("chatJid")),
		Query:   queryText,
		Limit:   parseIntDefault(q.Get("limit"), 50),
		Offset:  parseIntDefault(q.Get("offset"), 0),
	}, strings.TrimSpace(q.Get("chat")))
	if err != nil {
		writeEngineError(w, err)
		return
	}
	resp := map[string]any{"query": queryText, "messages": msgs, "count": len(msgs)}
	if chat != nil {
		resp["chat"] = chat
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleListContacts(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	contacts, err := s.engine.ListContacts(r.Context(), strings.TrimSpace(q.Get("query")), parseIntDefault(q.Get("limit"), 100))
	if err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"contacts": contacts, "count": len(contacts)})
}

func (s *Server) handleSendText(w http.ResponseWriter, r *http.Request) {
	var req types.SendTextRequest
	if err := decodeJSON(r, &req); err != nil {
		writeProtocolError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
		return
	}
	res, err := s.engine.SendText(r.Context(), req)
	if err != nil {
		writeEngineError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleWSEvents(w http.ResponseWriter, r *http.Request) {
	s.hub.ServeWS(w, r)
}

func decodeJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(r.Body, 2<<20))
	if err != nil {
		return err
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil
	}
	return json.Unmarshal(raw, dst)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeProtocolError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, types.ErrorEnvelope{
		Error: types.ProtocolError{Code: code, Message: message},
	})
}

func writeEngineError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeProtocolError(w, http.StatusNotFound, "NOT_FOUND", err.Error())
	case errors.Is(err, engine.ErrInvalidInput):
		writeProtocolError(w, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, engine.ErrSendDisabled):
		writeProtocolError(w, http.StatusForbidden, "SEND_DISABLED", err.Error())
	case errors.Is(err, engine.ErrNotConnected):
		writeProtocolError(w, http.StatusServiceUnavailable, "NOT_CONNECTED", err.Error())
	default:
		writeProtocolError(w, http.StatusInternalServerError, "INTERNAL_ERROR", err.Error())
	}
}

func parseIntDefault(raw string, def int) int {
	if strings.TrimSpace(raw) == "" {
		return def
	}
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil {
		return def
	}
	return n
}
