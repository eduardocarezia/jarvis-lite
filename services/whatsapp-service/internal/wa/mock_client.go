// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

package wa

import (
	"context"
	"errors"
	"fmt"
	"sync"

	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/types"
	"github.com/google/uuid"
)

type MockSentText struct {
	ChatJID          string
	Text             string
	ReplyToMessageID string
}

type MockWAClient struct {
	mu       sync.RWMutex
	state    types.PairingState
	cb       EventCallbacks
	SentList []MockSentText
}

func NewMockWAClient() *MockWAClient {
	return &MockWAClient{
		state: types.PairingState{Status: types.PairingStatusUnpaired},
	}
}

func (m *MockWAClient) Start(_ context.Context) error { return nil }
func (m *MockWAClient) Close() error                  { return nil }

func (m *MockWAClient) SetCallbacks(cb EventCallbacks) {
	m.mu.Lock()
	m.cb = cb
	m.mu.Unlock()
}

func (m *MockWAClient) PairingState() types.PairingState {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.state
}

func (m *MockWAClient) StartQRPairing(_ context.Context) (types.PairingState, error) {
	st := types.PairingState{
		Status:     types.PairingStatusAwaitingQR,
		Method:     "qr",
		QRCodeData: "2@MOCK-JARVIS-LITE-QR-DATA-" + uuid.NewString()[:8],
	}
	m.updateState(st)
	return st, nil
}

func (m *MockWAClient) StartPhoneCodePairing(_ context.Context, phoneNumber string) (types.PairingState, error) {
	digits := NormalizePhoneDigits(phoneNumber)
	if len(digits) < 8 {
		return types.PairingState{}, errors.New("informe o número com DDI + DDD")
	}
	st := types.PairingState{
		Status:            types.PairingStatusAwaitingPhoneCode,
		Method:            "phone_code",
		PhonePairingCode:  "JRVL-2026",
		PhoneNumberMasked: MaskPhoneNumber(digits),
	}
	m.updateState(st)
	return st, nil
}

func (m *MockWAClient) Logout(_ context.Context) (types.PairingState, error) {
	st := types.PairingState{Status: types.PairingStatusLoggedOut}
	m.updateState(st)
	return st, nil
}

func (m *MockWAClient) SendText(_ context.Context, chatJID, text, replyToMessageID string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.state.Status != types.PairingStatusPaired {
		return "", errors.New("WhatsApp não está conectado")
	}
	m.SentList = append(m.SentList, MockSentText{
		ChatJID:          chatJID,
		Text:             text,
		ReplyToMessageID: replyToMessageID,
	})
	return fmt.Sprintf("mock-msg-%s", uuid.NewString()[:8]), nil
}

func (m *MockWAClient) SimulatePaired(jid, pushName string) {
	now := types.NowISO()
	m.updateState(types.PairingState{
		Status:          types.PairingStatusPaired,
		Method:          "qr",
		JID:             jid,
		PushName:        pushName,
		PairedAt:        now,
		LastConnectedAt: now,
	})
}

func (m *MockWAClient) SimulateHistorySync(batch types.HistorySyncBatch) {
	m.mu.RLock()
	cb := m.cb.OnHistorySync
	m.mu.RUnlock()
	if cb != nil {
		cb(batch)
	}
}

func (m *MockWAClient) SimulateIncoming(msg types.WhatsAppMessage) {
	m.mu.RLock()
	cb := m.cb.OnMessage
	m.mu.RUnlock()
	if cb != nil {
		cb(msg)
	}
}

func (m *MockWAClient) updateState(st types.PairingState) {
	m.mu.Lock()
	m.state = st
	cb := m.cb.OnPairingState
	m.mu.Unlock()
	if cb != nil {
		cb(st)
	}
}
