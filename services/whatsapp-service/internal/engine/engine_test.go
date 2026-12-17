// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

package engine_test

import (
	"context"
	"errors"
	"testing"

	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/engine"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/store"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/types"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/version"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/wa"
)

func setupTestEngine(t *testing.T) (*engine.Engine, *wa.MockWAClient) {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(ctx, ":memory:")
	if err != nil {
		t.Fatalf("open memory store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	mock := wa.NewMockWAClient()
	poller := version.NewPoller(ctx, version.Config{
		Store: st,
		Fetcher: func(_ context.Context) (types.WAVersionTuple, error) {
			return types.WAVersionTuple{2, 3000, 1}, nil
		},
		Applier: func(_ types.WAVersionTuple) {},
	})
	eng, err := engine.New(engine.Config{
		Store:  st,
		Client: mock,
		Poller: poller,
		Mode:   "mock",
	})
	if err != nil {
		t.Fatalf("new engine: %v", err)
	}
	return eng, mock
}

func TestHistorySyncAndFuzzyLookup(t *testing.T) {
	eng, mock := setupTestEngine(t)
	ctx := context.Background()

	mock.SimulatePaired("5511999990000@s.whatsapp.net", "Eduardo")
	mock.SimulateHistorySync(types.HistorySyncBatch{
		Contacts: []types.WhatsAppContact{
			{JID: "5511988887777@s.whatsapp.net", Name: "Maria Silva"},
		},
		Chats: []types.WhatsAppChat{
			{
				ChatJID:         "5511988887777@s.whatsapp.net",
				ChatName:        "Maria Silva",
				UnreadCount:     2,
				LastMessageText: "Oi, conseguiu ver a proposta?",
				LastMessageAt:   "2026-12-17T18:00:00.000Z",
			},
			{
				ChatJID:         "120363000000000001@g.us",
				ChatName:        "Equipe Produto",
				IsGroup:         true,
				LastMessageText: "Deploy concluído",
				LastMessageAt:   "2026-12-17T19:00:00.000Z",
			},
		},
		Messages: []types.WhatsAppMessage{
			{
				MessageID:  "hist-1",
				ChatJID:    "5511988887777@s.whatsapp.net",
				ChatName:   "Maria Silva",
				SenderJID:  "5511988887777@s.whatsapp.net",
				SenderName: "Maria Silva",
				Kind:       types.MediaKindText,
				Text:       "Oi, conseguiu ver a proposta?",
				Timestamp:  "2026-12-17T18:00:00.000Z",
			},
			{
				MessageID:  "hist-2",
				ChatJID:    "120363000000000001@g.us",
				ChatName:   "Equipe Produto",
				IsGroup:    true,
				SenderJID:  "5511977776666@s.whatsapp.net",
				SenderName: "Lucas",
				Kind:       types.MediaKindText,
				Text:       "Deploy concluído",
				Timestamp:  "2026-12-17T19:00:00.000Z",
			},
		},
	})

	stats, err := eng.Stats(ctx)
	if err != nil {
		t.Fatalf("stats: %v", err)
	}
	if !stats.HistorySynced || stats.TotalChats != 2 || stats.TotalMessages != 2 {
		t.Fatalf("unexpected stats: %+v", stats)
	}

	// Fuzzy chat lookup by name ("Maria")
	msgs, chat, err := eng.ListMessages(ctx, store.MessageFilter{Limit: 20}, "Maria")
	if err != nil {
		t.Fatalf("list messages by name: %v", err)
	}
	if chat == nil || chat.ChatJID != "5511988887777@s.whatsapp.net" {
		t.Fatalf("expected Maria chat resolved, got %+v", chat)
	}
	if len(msgs) != 1 || msgs[0].Text != "Oi, conseguiu ver a proposta?" {
		t.Fatalf("unexpected messages: %+v", msgs)
	}

	// Full-text search
	found, _, err := eng.ListMessages(ctx, store.MessageFilter{Query: "proposta", Limit: 10}, "")
	if err != nil || len(found) != 1 {
		t.Fatalf("expected 1 search result, got %d (err=%v)", len(found), err)
	}
}

func TestAllowSendToggleEnforcement(t *testing.T) {
	eng, mock := setupTestEngine(t)
	ctx := context.Background()

	mock.SimulatePaired("5511999990000@s.whatsapp.net", "Eduardo")

	// Default MUST be read-only (allowSend == false)
	if eng.IsSendAllowed() {
		t.Fatal("expected allowSend to default to false")
	}

	_, err := eng.SendText(ctx, types.SendTextRequest{
		Phone: "5511988887777",
		Text:  "Teste bloqueado",
	})
	if !errors.Is(err, engine.ErrSendDisabled) {
		t.Fatalf("expected ErrSendDisabled, got %v", err)
	}
	if len(mock.SentList) != 0 {
		t.Fatalf("expected 0 sent messages while disabled, got %d", len(mock.SentList))
	}

	// Enable allowSend toggle
	if _, err := eng.SetAllowSend(ctx, true); err != nil {
		t.Fatalf("enable allowSend: %v", err)
	}
	res, err := eng.SendText(ctx, types.SendTextRequest{
		Phone: "5511988887777",
		Text:  "Teste liberado",
	})
	if err != nil {
		t.Fatalf("send after enabling: %v", err)
	}
	if !res.Sent || res.ChatJID != "5511988887777@s.whatsapp.net" {
		t.Fatalf("unexpected send result: %+v", res)
	}
	if len(mock.SentList) != 1 || mock.SentList[0].Text != "Teste liberado" {
		t.Fatalf("unexpected mock SentList: %+v", mock.SentList)
	}

	// Disable again -> must block immediately
	if _, err := eng.SetAllowSend(ctx, false); err != nil {
		t.Fatalf("disable allowSend: %v", err)
	}
	_, err = eng.SendText(ctx, types.SendTextRequest{
		Phone: "5511988887777",
		Text:  "Bloqueado novamente",
	})
	if !errors.Is(err, engine.ErrSendDisabled) {
		t.Fatalf("expected ErrSendDisabled after disabling, got %v", err)
	}
}
