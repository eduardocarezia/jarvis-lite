// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

package engine

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/store"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/types"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/version"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/wa"
)

var (
	ErrInvalidInput = errors.New("invalid request")
	ErrSendDisabled = errors.New("envio de mensagens está desativado no Jarvis Lite. Ative a chave 'Permitir envio pelo MCP' no painel para liberar")
	ErrNotConnected = errors.New("WhatsApp não está conectado. Escaneie o QR Code no painel do Jarvis Lite")
)

type EventEmitter func(topic, event string, payload map[string]any)

type Config struct {
	Store   *store.Store
	Client  wa.WAClient
	Poller  *version.Poller
	Mode    string
	Emitter EventEmitter
}

type Engine struct {
	store     *store.Store
	client    wa.WAClient
	poller    *version.Poller
	mode      string
	startedAt time.Time

	mu        sync.RWMutex
	emitter   EventEmitter
	allowSend bool
}

func New(cfg Config) (*Engine, error) {
	if cfg.Store == nil {
		return nil, errors.New("store is required")
	}
	if cfg.Client == nil {
		return nil, errors.New("wa client is required")
	}
	if cfg.Poller == nil {
		return nil, errors.New("poller is required")
	}
	mode := cfg.Mode
	if mode == "" {
		mode = "live"
	}

	allowSend := cfg.Store.GetAllowSend(context.Background())

	e := &Engine{
		store:     cfg.Store,
		client:    cfg.Client,
		poller:    cfg.Poller,
		mode:      mode,
		startedAt: time.Now(),
		emitter:   cfg.Emitter,
		allowSend: allowSend,
	}

	cfg.Client.SetCallbacks(wa.EventCallbacks{
		OnPairingState: func(st types.PairingState) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = e.store.SavePairingMeta(ctx, st)
			e.emit("whatsapp", "pairing_state_changed", map[string]any{"pairing": st})
		},
		OnMessage: func(msg types.WhatsAppMessage) {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if err := e.store.UpsertMessage(ctx, msg); err == nil {
				e.emit("whatsapp", "message_received", map[string]any{"message": msg})
			}
		},
		OnHistorySync: func(batch types.HistorySyncBatch) {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			chats, msgs, err := e.store.UpsertHistoryBatch(ctx, batch)
			if err == nil {
				e.emit("whatsapp", "history_synced", map[string]any{
					"chatsCount":    chats,
					"messagesCount": msgs,
				})
			}
		},
		OnContact: func(c types.WhatsAppContact) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = e.store.UpsertContact(ctx, c)
		},
		OnReconnected: func(ctx context.Context) {
			_, _ = e.poller.PollNow(ctx)
		},
		OnClientOutdated: func(ctx context.Context) {
			_, _ = e.poller.PollNow(ctx)
		},
	})

	return e, nil
}

func (e *Engine) SetEmitter(fn EventEmitter) {
	e.mu.Lock()
	e.emitter = fn
	e.mu.Unlock()
}

func (e *Engine) emit(topic, event string, payload map[string]any) {
	e.mu.RLock()
	fn := e.emitter
	e.mu.RUnlock()
	if fn != nil {
		fn(topic, event, payload)
	}
}

func (e *Engine) Start(ctx context.Context) error {
	pollCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	_, _ = e.poller.PollNow(pollCtx)
	cancel()
	e.poller.Start(ctx)
	return e.client.Start(ctx)
}

func (e *Engine) Stop() error {
	e.poller.Stop()
	return e.client.Close()
}

func (e *Engine) IsSendAllowed() bool {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.allowSend
}

func (e *Engine) SetAllowSend(ctx context.Context, allow bool) (bool, error) {
	if err := e.store.SetAllowSend(ctx, allow); err != nil {
		return e.IsSendAllowed(), err
	}
	e.mu.Lock()
	e.allowSend = allow
	e.mu.Unlock()
	e.emit("whatsapp", "settings_changed", map[string]any{"allowSend": allow})
	return allow, nil
}

func (e *Engine) PairingState() types.PairingState {
	return e.client.PairingState()
}

func (e *Engine) StartQRPairing(ctx context.Context) (types.PairingState, error) {
	return e.client.StartQRPairing(ctx)
}

func (e *Engine) StartPhoneCodePairing(ctx context.Context, phone string) (types.PairingState, error) {
	if strings.TrimSpace(phone) == "" {
		return types.PairingState{}, fmt.Errorf("%w: telefone é obrigatório", ErrInvalidInput)
	}
	return e.client.StartPhoneCodePairing(ctx, phone)
}

func (e *Engine) Logout(ctx context.Context) (types.PairingState, error) {
	return e.client.Logout(ctx)
}

func (e *Engine) Stats(ctx context.Context) (types.WhatsAppStats, error) {
	return e.store.Stats(ctx)
}

func (e *Engine) Health(ctx context.Context) types.HealthResponse {
	st := e.client.PairingState()
	stats, _ := e.store.Stats(ctx)
	return types.HealthResponse{
		OK:                true,
		Version:           types.ServiceVersion,
		Mode:              e.mode,
		DBPath:            e.store.Path(),
		AllowSend:         e.IsSendAllowed(),
		WAConnectionState: st.Status,
		WAVersionStatus:   e.poller.Status(),
		Stats:             stats,
		UptimeSec:         time.Since(e.startedAt).Seconds(),
	}
}

func (e *Engine) ListChats(ctx context.Context, filter store.ChatFilter) ([]types.WhatsAppChat, error) {
	return e.store.ListChats(ctx, filter)
}

func (e *Engine) ListMessages(ctx context.Context, filter store.MessageFilter, chatQuery string) ([]types.WhatsAppMessage, *types.WhatsAppChat, error) {
	var resolvedChat *types.WhatsAppChat
	if strings.TrimSpace(filter.ChatJID) == "" && strings.TrimSpace(chatQuery) != "" {
		chat, err := e.store.ResolveChat(ctx, chatQuery)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) {
				return []types.WhatsAppMessage{}, nil, fmt.Errorf("%w: conversa %q não encontrada", store.ErrNotFound, chatQuery)
			}
			return nil, nil, err
		}
		filter.ChatJID = chat.ChatJID
		resolvedChat = &chat
	} else if strings.TrimSpace(filter.ChatJID) != "" {
		if chat, err := e.store.ResolveChat(ctx, filter.ChatJID); err == nil {
			filter.ChatJID = chat.ChatJID
			resolvedChat = &chat
		}
	}

	msgs, err := e.store.ListMessages(ctx, filter)
	if err != nil {
		return nil, resolvedChat, err
	}
	return msgs, resolvedChat, nil
}

func (e *Engine) ListContacts(ctx context.Context, query string, limit int) ([]types.WhatsAppContact, error) {
	return e.store.ListContacts(ctx, query, limit)
}

func (e *Engine) SendText(ctx context.Context, req types.SendTextRequest) (types.SendTextResult, error) {
	if !e.IsSendAllowed() {
		return types.SendTextResult{}, ErrSendDisabled
	}
	if e.client.PairingState().Status != types.PairingStatusPaired {
		return types.SendTextResult{}, ErrNotConnected
	}

	text := strings.TrimSpace(req.Text)
	if text == "" {
		return types.SendTextResult{}, fmt.Errorf("%w: texto da mensagem é obrigatório", ErrInvalidInput)
	}

	targetJID := strings.TrimSpace(req.ChatJID)
	chatName := targetJID
	isGroup := strings.HasSuffix(targetJID, "@g.us")

	lookup := targetJID
	if lookup == "" {
		lookup = strings.TrimSpace(req.Chat)
	}
	if lookup == "" {
		lookup = strings.TrimSpace(req.Phone)
	}
	if lookup == "" {
		return types.SendTextResult{}, fmt.Errorf("%w: informe chatJid, chat (nome) ou phone", ErrInvalidInput)
	}

	if resolved, err := e.store.ResolveChat(ctx, lookup); err == nil {
		targetJID = resolved.ChatJID
		chatName = resolved.ChatName
		isGroup = resolved.IsGroup
	} else if targetJID == "" {
		digits := wa.NormalizePhoneDigits(lookup)
		if len(digits) < 8 {
			return types.SendTextResult{}, fmt.Errorf("%w: contato/conversa %q não encontrado", store.ErrNotFound, lookup)
		}
		targetJID = digits + "@s.whatsapp.net"
		chatName = digits
	}

	msgID, err := e.client.SendText(ctx, targetJID, text, strings.TrimSpace(req.ReplyToMessageID))
	if err != nil {
		return types.SendTextResult{}, err
	}

	meJID := e.client.PairingState().JID
	sentMsg := types.WhatsAppMessage{
		MessageID:  msgID,
		ChatJID:    targetJID,
		ChatName:   chatName,
		IsGroup:    isGroup,
		SenderJID:  meJID,
		SenderName: "Você",
		FromMe:     true,
		Kind:       types.MediaKindText,
		Text:       text,
		Timestamp:  types.NowISO(),
	}
	_ = e.store.UpsertMessage(ctx, sentMsg)
	e.emit("whatsapp", "message_sent", map[string]any{"message": sentMsg})

	return types.SendTextResult{
		Sent:      true,
		MessageID: msgID,
		ChatJID:   targetJID,
		ChatName:  chatName,
		Message:   sentMsg,
	}, nil
}
