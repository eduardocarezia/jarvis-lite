// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

package types

import (
	"fmt"
	"time"
)

const (
	ServiceVersion      = "1.2.0"
	DefaultLoopbackHost = "127.0.0.1"
	DefaultPort         = 47831
	DefaultBridgeURL    = "http://127.0.0.1:47830/mcp"
	AuthHeaderName      = "X-Jarvis-Lite-Token"
	ClientSource        = "jarvis_lite_whatsapp"
)

func FormatISO(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func NowISO() string {
	return FormatISO(time.Now())
}

type WAVersionTuple [3]uint32

func (v WAVersionTuple) String() string {
	return fmt.Sprintf("%d.%d.%d", v[0], v[1], v[2])
}

func (v WAVersionTuple) IsZero() bool {
	return v[0] == 0 && v[1] == 0 && v[2] == 0
}

func (v WAVersionTuple) LessThan(other WAVersionTuple) bool {
	if v[0] != other[0] {
		return v[0] < other[0]
	}
	if v[1] != other[1] {
		return v[1] < other[1]
	}
	return v[2] < other[2]
}

type WAVersionStatus struct {
	CurrentClientVersion WAVersionTuple `json:"currentClientVersion"`
	LatestWebVersion     WAVersionTuple `json:"latestWebVersion"`
	IsOutdated           bool           `json:"isOutdated"`
	LastPolledAt         string         `json:"lastPolledAt"`
	NextPollAt           string         `json:"nextPollAt"`
	AutoApplied          bool           `json:"autoApplied"`
	Source               string         `json:"source"`
}

const (
	PairingStatusUnpaired          = "unpaired"
	PairingStatusAwaitingQR        = "awaiting_qr"
	PairingStatusAwaitingPhoneCode = "awaiting_phone_code"
	PairingStatusConnecting        = "connecting"
	PairingStatusPaired            = "paired"
	PairingStatusLoggedOut         = "logged_out"
	PairingStatusReconnecting      = "reconnecting"
	PairingStatusError             = "error"
)

type PairingState struct {
	Status            string `json:"status"`
	Method            string `json:"method,omitempty"`
	QRCodeData        string `json:"qrCodeData,omitempty"`
	PhonePairingCode  string `json:"phonePairingCode,omitempty"`
	PhoneNumberMasked string `json:"phoneNumberMasked,omitempty"`
	JID               string `json:"jid,omitempty"`
	PushName          string `json:"pushName,omitempty"`
	PairedAt          string `json:"pairedAt,omitempty"`
	LastConnectedAt   string `json:"lastConnectedAt,omitempty"`
	Error             string `json:"error,omitempty"`
}

const (
	MediaKindText         = "text"
	MediaKindAudio        = "audio"
	MediaKindPTTVoiceNote = "ptt_voice_note"
	MediaKindImage        = "image"
	MediaKindVideo        = "video"
	MediaKindDocument     = "document"
	MediaKindSticker      = "sticker"
	MediaKindLocation     = "location"
	MediaKindContact      = "contact"
)

type WhatsAppChat struct {
	ChatJID         string `json:"chatJid"`
	ChatName        string `json:"chatName"`
	Phone           string `json:"phone,omitempty"`
	IsGroup         bool   `json:"isGroup"`
	Archived        bool   `json:"archived"`
	UnreadCount     int    `json:"unreadCount"`
	LastMessageID   string `json:"lastMessageId,omitempty"`
	LastMessageText string `json:"lastMessageText,omitempty"`
	LastMessageAt   string `json:"lastMessageAt,omitempty"`
	UpdatedAt       string `json:"updatedAt"`
}

type WhatsAppMessage struct {
	MessageID      string `json:"messageId"`
	ChatJID        string `json:"chatJid"`
	ChatName       string `json:"chatName"`
	IsGroup        bool   `json:"isGroup"`
	SenderJID      string `json:"senderJid"`
	SenderName     string `json:"senderName"`
	FromMe         bool   `json:"fromMe"`
	Kind           string `json:"kind"`
	Text           string `json:"text,omitempty"`
	Caption        string `json:"caption,omitempty"`
	MediaLocalPath string `json:"mediaLocalPath,omitempty"`
	MimeType       string `json:"mimeType,omitempty"`
	Timestamp      string `json:"timestamp"`
}

type WhatsAppContact struct {
	JID       string `json:"jid"`
	Name      string `json:"name"`
	Phone     string `json:"phone,omitempty"`
	IsGroup   bool   `json:"isGroup"`
	UpdatedAt string `json:"updatedAt"`
}

type WhatsAppStats struct {
	TotalChats    int  `json:"totalChats"`
	TotalMessages int  `json:"totalMessages"`
	UnreadChats   int  `json:"unreadChats"`
	HistorySynced bool `json:"historySynced"`
}

type HistorySyncBatch struct {
	Chats    []WhatsAppChat
	Messages []WhatsAppMessage
	Contacts []WhatsAppContact
}

type SendTextRequest struct {
	ChatJID          string `json:"chatJid,omitempty"`
	Chat             string `json:"chat,omitempty"`
	Phone            string `json:"phone,omitempty"`
	Text             string `json:"text"`
	ReplyToMessageID string `json:"replyToMessageId,omitempty"`
}

type SendTextResult struct {
	Sent      bool            `json:"sent"`
	MessageID string          `json:"messageId"`
	ChatJID   string          `json:"chatJid"`
	ChatName  string          `json:"chatName"`
	Message   WhatsAppMessage `json:"message"`
}

type HealthResponse struct {
	OK                bool            `json:"ok"`
	Version           string          `json:"version"`
	Mode              string          `json:"mode"`
	DBPath            string          `json:"dbPath"`
	AllowSend         bool            `json:"allowSend"`
	WAConnectionState string          `json:"waConnectionState"`
	WAVersionStatus   WAVersionStatus `json:"waVersionStatus"`
	Stats             WhatsAppStats   `json:"stats"`
	UptimeSec         float64         `json:"uptimeSec"`
}

type ProtocolError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type ErrorEnvelope struct {
	Error ProtocolError `json:"error"`
}

type WsEventEnvelope struct {
	Type      string         `json:"type"`
	EventID   string         `json:"eventId"`
	Seq       int64          `json:"seq"`
	Topic     string         `json:"topic"`
	Event     string         `json:"event"`
	Timestamp string         `json:"timestamp"`
	Source    string         `json:"source"`
	Payload   map[string]any `json:"payload"`
}
