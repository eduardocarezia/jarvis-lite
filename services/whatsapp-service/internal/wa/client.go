// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

package wa

import (
	"context"
	"strings"

	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/types"
)

type EventCallbacks struct {
	OnPairingState   func(types.PairingState)
	OnMessage        func(types.WhatsAppMessage)
	OnHistorySync    func(types.HistorySyncBatch)
	OnContact        func(types.WhatsAppContact)
	OnReconnected    func(context.Context)
	OnClientOutdated func(context.Context)
}

type WAClient interface {
	Start(ctx context.Context) error
	Close() error
	SetCallbacks(cb EventCallbacks)
	PairingState() types.PairingState
	StartQRPairing(ctx context.Context) (types.PairingState, error)
	StartPhoneCodePairing(ctx context.Context, phoneNumber string) (types.PairingState, error)
	Logout(ctx context.Context) (types.PairingState, error)
	SendText(ctx context.Context, chatJID, text, replyToMessageID string) (string, error)
}

func NormalizePhoneDigits(phone string) string {
	var b strings.Builder
	for _, r := range phone {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func MaskPhoneNumber(phone string) string {
	digits := NormalizePhoneDigits(phone)
	if len(digits) < 6 {
		return "****"
	}
	prefix := digits[:min(4, len(digits)-4)]
	suffix := digits[len(digits)-4:]
	return "+" + prefix + "****" + suffix
}
