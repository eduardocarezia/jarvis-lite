// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

package wa

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"mime"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/types"
	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waCompanionReg"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/proto/waHistorySync"
	wmstore "go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	wmtypes "go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
)

type WhatsMeowConfig struct {
	DB       *sql.DB
	MediaDir string
	Logger   waLog.Logger
}

type WhatsMeowClient struct {
	container *sqlstore.Container
	device    *wmstore.Device
	client    *whatsmeow.Client
	mediaDir  string
	logger    waLog.Logger

	mu           sync.RWMutex
	state        types.PairingState
	cb           EventCallbacks
	connectedOnc bool
	qrCancel     context.CancelFunc
}

func configureDeviceProps() {
	wmstore.DeviceProps.Os = proto.String("Jarvis Lite")
	wmstore.DeviceProps.PlatformType = waCompanionReg.DeviceProps_DESKTOP.Enum()
	wmstore.DeviceProps.RequireFullSync = proto.Bool(true)
	if wmstore.DeviceProps.HistorySyncConfig == nil {
		wmstore.DeviceProps.HistorySyncConfig = &waCompanionReg.DeviceProps_HistorySyncConfig{}
	}
	wmstore.DeviceProps.HistorySyncConfig.FullSyncDaysLimit = proto.Uint32(90)
	wmstore.DeviceProps.HistorySyncConfig.RecentSyncDaysLimit = proto.Uint32(90)
	wmstore.DeviceProps.HistorySyncConfig.FullSyncSizeMbLimit = proto.Uint32(512)
	wmstore.DeviceProps.HistorySyncConfig.InitialSyncMaxMessagesPerChat = proto.Uint32(200)
	wmstore.DeviceProps.HistorySyncConfig.SupportInlineContacts = proto.Bool(true)
}

func NewWhatsMeowClient(ctx context.Context, cfg WhatsMeowConfig) (*WhatsMeowClient, error) {
	if cfg.DB == nil {
		return nil, errors.New("sqlite *sql.DB is required")
	}
	logger := cfg.Logger
	if logger == nil {
		logger = waLog.Noop
	}
	configureDeviceProps()

	container := sqlstore.NewWithDB(cfg.DB, "sqlite", logger)
	if err := container.Upgrade(ctx); err != nil {
		return nil, fmt.Errorf("upgrade whatsmeow sqlstore: %w", err)
	}
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		return nil, fmt.Errorf("load whatsmeow device: %w", err)
	}

	cli := whatsmeow.NewClient(device, logger)
	w := &WhatsMeowClient{
		container: container,
		device:    device,
		client:    cli,
		mediaDir:  cfg.MediaDir,
		logger:    logger,
		state: types.PairingState{
			Status: types.PairingStatusUnpaired,
		},
	}
	if device.ID != nil {
		w.state = types.PairingState{
			Status:   types.PairingStatusConnecting,
			JID:      device.ID.String(),
			PushName: device.PushName,
		}
	}
	cli.AddEventHandler(w.handleEvent)
	return w, nil
}

func (w *WhatsMeowClient) SetCallbacks(cb EventCallbacks) {
	w.mu.Lock()
	w.cb = cb
	w.mu.Unlock()
}

func (w *WhatsMeowClient) Start(_ context.Context) error {
	if w.device.ID == nil {
		return nil
	}
	if err := w.client.Connect(); err != nil {
		w.updateState(types.PairingState{
			Status: types.PairingStatusError,
			JID:    w.device.ID.String(),
			Error:  err.Error(),
		})
		return err
	}
	return nil
}

func (w *WhatsMeowClient) Close() error {
	w.mu.Lock()
	if w.qrCancel != nil {
		w.qrCancel()
		w.qrCancel = nil
	}
	w.mu.Unlock()
	if w.client != nil {
		w.client.Disconnect()
	}
	return nil
}

func (w *WhatsMeowClient) PairingState() types.PairingState {
	w.mu.RLock()
	defer w.mu.RUnlock()
	return w.state
}

func (w *WhatsMeowClient) StartQRPairing(ctx context.Context) (types.PairingState, error) {
	if w.device.ID != nil && w.client.IsLoggedIn() {
		return w.PairingState(), nil
	}
	if w.client.IsConnected() {
		w.client.Disconnect()
	}

	w.mu.Lock()
	if w.qrCancel != nil {
		w.qrCancel()
	}
	qrCtx, cancel := context.WithCancel(context.Background())
	w.qrCancel = cancel
	w.mu.Unlock()

	qrChan, err := w.client.GetQRChannel(qrCtx)
	if err != nil {
		cancel()
		return types.PairingState{}, fmt.Errorf("open QR channel: %w", err)
	}
	if err := w.client.Connect(); err != nil {
		cancel()
		return types.PairingState{}, fmt.Errorf("connect for QR pairing: %w", err)
	}

	firstReady := make(chan types.PairingState, 1)
	go func() {
		sentFirst := false
		for item := range qrChan {
			var st types.PairingState
			switch item.Event {
			case "code":
				st = types.PairingState{
					Status:     types.PairingStatusAwaitingQR,
					Method:     "qr",
					QRCodeData: item.Code,
				}
			case "success":
				now := types.NowISO()
				jid := ""
				push := ""
				if w.device.ID != nil {
					jid = w.device.ID.String()
					push = w.device.PushName
				}
				st = types.PairingState{
					Status:          types.PairingStatusPaired,
					Method:          "qr",
					JID:             jid,
					PushName:        push,
					PairedAt:        now,
					LastConnectedAt: now,
				}
			case "timeout":
				st = types.PairingState{
					Status: types.PairingStatusUnpaired,
					Method: "qr",
					Error:  "QR Code expirou antes da leitura. Clique em Gerar QR Code novamente.",
				}
			default:
				st = types.PairingState{
					Status: types.PairingStatusError,
					Method: "qr",
					Error:  fmt.Sprintf("evento de pareamento: %s", item.Event),
				}
			}
			w.updateState(st)
			if !sentFirst {
				sentFirst = true
				firstReady <- st
			}
		}
		if !sentFirst {
			close(firstReady)
		}
	}()

	select {
	case st, ok := <-firstReady:
		if !ok {
			return w.PairingState(), nil
		}
		return st, nil
	case <-ctx.Done():
		return w.PairingState(), ctx.Err()
	case <-time.After(15 * time.Second):
		return w.PairingState(), errors.New("tempo esgotado aguardando QR Code do WhatsApp")
	}
}

func (w *WhatsMeowClient) StartPhoneCodePairing(ctx context.Context, phoneNumber string) (types.PairingState, error) {
	digits := NormalizePhoneDigits(phoneNumber)
	if len(digits) < 8 {
		return types.PairingState{}, errors.New("informe o número com DDI + DDD (ex.: 5511999998888)")
	}
	if w.device.ID != nil && w.client.IsLoggedIn() {
		return w.PairingState(), nil
	}
	if !w.client.IsConnected() {
		if err := w.client.Connect(); err != nil {
			return types.PairingState{}, fmt.Errorf("connect for phone pairing: %w", err)
		}
		select {
		case <-time.After(1200 * time.Millisecond):
		case <-ctx.Done():
			return types.PairingState{}, ctx.Err()
		}
	}

	displayName := "Chrome (macOS)"
	if runtime.GOOS == "windows" {
		displayName = "Chrome (Windows)"
	} else if runtime.GOOS == "linux" {
		displayName = "Chrome (Linux)"
	}
	code, err := w.client.PairPhone(ctx, digits, true, whatsmeow.PairClientChrome, displayName)
	if err != nil {
		st := types.PairingState{
			Status:            types.PairingStatusError,
			Method:            "phone_code",
			PhoneNumberMasked: MaskPhoneNumber(digits),
			Error:             err.Error(),
		}
		w.updateState(st)
		return st, err
	}

	st := types.PairingState{
		Status:            types.PairingStatusAwaitingPhoneCode,
		Method:            "phone_code",
		PhonePairingCode:  code,
		PhoneNumberMasked: MaskPhoneNumber(digits),
	}
	w.updateState(st)
	return st, nil
}

func (w *WhatsMeowClient) Logout(ctx context.Context) (types.PairingState, error) {
	w.mu.Lock()
	if w.qrCancel != nil {
		w.qrCancel()
		w.qrCancel = nil
	}
	w.mu.Unlock()

	if w.client.IsLoggedIn() {
		if err := w.client.Logout(ctx); err != nil {
			return types.PairingState{}, fmt.Errorf("logout whatsmeow: %w", err)
		}
	} else if w.client.IsConnected() {
		w.client.Disconnect()
	}

	st := types.PairingState{Status: types.PairingStatusLoggedOut}
	w.updateState(st)
	return st, nil
}

func (w *WhatsMeowClient) SendText(ctx context.Context, chatJID, text, replyToMessageID string) (string, error) {
	if !w.client.IsConnected() || !w.client.IsLoggedIn() {
		return "", errors.New("WhatsApp não está conectado")
	}
	jid, err := parseJID(chatJID)
	if err != nil {
		return "", err
	}
	var msg *waE2E.Message
	if replyToMessageID != "" {
		msg = &waE2E.Message{
			ExtendedTextMessage: &waE2E.ExtendedTextMessage{
				Text: proto.String(text),
				ContextInfo: &waE2E.ContextInfo{
					StanzaID: proto.String(replyToMessageID),
				},
			},
		}
	} else {
		msg = &waE2E.Message{Conversation: proto.String(text)}
	}
	resp, err := w.client.SendMessage(ctx, jid, msg)
	if err != nil {
		return "", err
	}
	return string(resp.ID), nil
}

func (w *WhatsMeowClient) handleEvent(rawEvt any) {
	switch evt := rawEvt.(type) {
	case *events.Connected:
		now := types.NowISO()
		w.mu.Lock()
		prev := w.state
		wasConnected := w.connectedOnc
		w.connectedOnc = true
		jid := prev.JID
		pushName := prev.PushName
		if w.device.ID != nil {
			jid = w.device.ID.String()
			pushName = w.device.PushName
		}
		pairedAt := prev.PairedAt
		if pairedAt == "" {
			pairedAt = now
		}
		st := types.PairingState{
			Status:            types.PairingStatusPaired,
			Method:            prev.Method,
			PhoneNumberMasked: prev.PhoneNumberMasked,
			JID:               jid,
			PushName:          pushName,
			PairedAt:          pairedAt,
			LastConnectedAt:   now,
		}
		w.state = st
		onPair := w.cb.OnPairingState
		onReconn := w.cb.OnReconnected
		w.mu.Unlock()

		if onPair != nil {
			onPair(st)
		}
		if wasConnected && onReconn != nil {
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()
				onReconn(ctx)
			}()
		}
		// Hydrate group subjects & contacts in background so chat names are human-readable right away.
		go w.refreshGroupsAndContacts()

	case *events.Disconnected:
		w.mu.RLock()
		prev := w.state
		w.mu.RUnlock()
		if prev.Status == types.PairingStatusPaired {
			prev.Status = types.PairingStatusReconnecting
			w.updateState(prev)
		}

	case *events.LoggedOut:
		w.updateState(types.PairingState{
			Status: types.PairingStatusLoggedOut,
			Error:  evt.Reason.String(),
		})

	case *events.ClientOutdated:
		w.mu.RLock()
		onOutdated := w.cb.OnClientOutdated
		w.mu.RUnlock()
		if onOutdated != nil {
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()
				onOutdated(ctx)
			}()
		}

	case *events.Message:
		msg := w.convertIncomingMessage(evt)
		w.mu.RLock()
		onMsg := w.cb.OnMessage
		w.mu.RUnlock()
		if onMsg != nil {
			onMsg(msg)
		}

	case *events.HistorySync:
		if evt.Data == nil {
			return
		}
		batch := w.convertHistorySync(evt.Data)
		w.mu.RLock()
		onHist := w.cb.OnHistorySync
		w.mu.RUnlock()
		if onHist != nil {
			onHist(batch)
		}

	case *events.PushName:
		name := strings.TrimSpace(evt.NewPushName)
		if name == "" {
			return
		}
		w.mu.RLock()
		onContact := w.cb.OnContact
		w.mu.RUnlock()
		if onContact != nil {
			onContact(types.WhatsAppContact{
				JID:       evt.JID.ToNonAD().String(),
				Name:      name,
				IsGroup:   evt.JID.Server == wmtypes.GroupServer,
				UpdatedAt: types.NowISO(),
			})
		}
	}
}

func (w *WhatsMeowClient) refreshGroupsAndContacts() {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	w.mu.RLock()
	onContact := w.cb.OnContact
	w.mu.RUnlock()
	if onContact == nil {
		return
	}

	if groups, err := w.client.GetJoinedGroups(ctx); err == nil {
		now := types.NowISO()
		for _, g := range groups {
			if g == nil || strings.TrimSpace(g.Name) == "" {
				continue
			}
			onContact(types.WhatsAppContact{
				JID:       g.JID.String(),
				Name:      strings.TrimSpace(g.Name),
				IsGroup:   true,
				UpdatedAt: now,
			})
		}
	}

	if w.device != nil && w.device.Contacts != nil {
		if contacts, err := w.device.Contacts.GetAllContacts(ctx); err == nil {
			now := types.NowISO()
			for jid, info := range contacts {
				name := strings.TrimSpace(info.FullName)
				if name == "" {
					name = strings.TrimSpace(info.PushName)
				}
				if name == "" {
					name = strings.TrimSpace(info.BusinessName)
				}
				if name == "" {
					continue
				}
				onContact(types.WhatsAppContact{
					JID:       jid.ToNonAD().String(),
					Name:      name,
					IsGroup:   jid.Server == wmtypes.GroupServer,
					UpdatedAt: now,
				})
			}
		}
	}
}

func (w *WhatsMeowClient) convertHistorySync(data *waHistorySync.HistorySync) types.HistorySyncBatch {
	now := types.NowISO()
	batch := types.HistorySyncBatch{
		Chats:    make([]types.WhatsAppChat, 0, len(data.GetConversations())),
		Messages: make([]types.WhatsAppMessage, 0, len(data.GetConversations())*8),
		Contacts: make([]types.WhatsAppContact, 0, len(data.GetPushnames())),
	}

	pushNames := make(map[string]string, len(data.GetPushnames()))
	for _, p := range data.GetPushnames() {
		id := strings.TrimSpace(p.GetID())
		name := strings.TrimSpace(p.GetPushname())
		if id == "" || name == "" {
			continue
		}
		pushNames[id] = name
		batch.Contacts = append(batch.Contacts, types.WhatsAppContact{
			JID:       id,
			Name:      name,
			IsGroup:   strings.HasSuffix(id, "@g.us"),
			UpdatedAt: now,
		})
	}

	for _, conv := range data.GetConversations() {
		if conv == nil {
			continue
		}
		chatJID := strings.TrimSpace(conv.GetID())
		if chatJID == "" || chatJID == "status@broadcast" {
			continue
		}
		isGroup := strings.HasSuffix(chatJID, "@g.us")
		chatName := strings.TrimSpace(conv.GetName())
		if chatName == "" {
			chatName = strings.TrimSpace(conv.GetDisplayName())
		}
		if chatName == "" {
			if pn, ok := pushNames[chatJID]; ok && pn != "" {
				chatName = pn
			}
		}
		if chatName == "" {
			if idx := strings.IndexByte(chatJID, '@'); idx > 0 {
				chatName = chatJID[:idx]
			} else {
				chatName = chatJID
			}
		}

		lastTS := conv.GetLastMsgTimestamp()
		if lastTS == 0 {
			lastTS = conv.GetConversationTimestamp()
		}
		lastAt := ""
		if lastTS > 0 {
			lastAt = types.FormatISO(time.Unix(int64(lastTS), 0))
		}

		chat := types.WhatsAppChat{
			ChatJID:       chatJID,
			ChatName:      chatName,
			IsGroup:       isGroup,
			Archived:      conv.GetArchived(),
			UnreadCount:   int(conv.GetUnreadCount()),
			LastMessageAt: lastAt,
			UpdatedAt:     now,
		}

		for _, hm := range conv.GetMessages() {
			if hm == nil || hm.GetMessage() == nil {
				continue
			}
			webMsg := hm.GetMessage()
			key := webMsg.GetKey()
			if key == nil || strings.TrimSpace(key.GetID()) == "" {
				continue
			}
			msgTS := webMsg.GetMessageTimestamp()
			ts := now
			if msgTS > 0 {
				ts = types.FormatISO(time.Unix(int64(msgTS), 0))
			}

			fromMe := key.GetFromMe()
			senderJID := chatJID
			if fromMe && w.device.ID != nil {
				senderJID = w.device.ID.ToNonAD().String()
			} else if p := strings.TrimSpace(webMsg.GetParticipant()); p != "" {
				senderJID = p
			} else if p := strings.TrimSpace(key.GetParticipant()); p != "" {
				senderJID = p
			}

			senderName := strings.TrimSpace(webMsg.GetPushName())
			if fromMe {
				senderName = "Você"
			} else if senderName == "" {
				if pn, ok := pushNames[senderJID]; ok && pn != "" {
					senderName = pn
				} else if !isGroup {
					senderName = chatName
				} else if idx := strings.IndexByte(senderJID, '@'); idx > 0 {
					senderName = senderJID[:idx]
				} else {
					senderName = senderJID
				}
			}

			kind, text, caption, mimeType := extractMessageContent(webMsg.GetMessage())
			if text == "" && caption == "" && kind == types.MediaKindText {
				// Skip protocol/system stub entries without user content.
				continue
			}

			m := types.WhatsAppMessage{
				MessageID:  key.GetID(),
				ChatJID:    chatJID,
				ChatName:   chatName,
				IsGroup:    isGroup,
				SenderJID:  senderJID,
				SenderName: senderName,
				FromMe:     fromMe,
				Kind:       kind,
				Text:       text,
				Caption:    caption,
				MimeType:   mimeType,
				Timestamp:  ts,
			}
			batch.Messages = append(batch.Messages, m)

			if ts >= chat.LastMessageAt {
				chat.LastMessageAt = ts
				chat.LastMessageID = m.MessageID
				if m.Text != "" {
					chat.LastMessageText = m.Text
				} else if m.Caption != "" {
					chat.LastMessageText = m.Caption
				} else {
					chat.LastMessageText = "[" + m.Kind + "]"
				}
			}
		}

		batch.Chats = append(batch.Chats, chat)
	}

	return batch
}

func (w *WhatsMeowClient) convertIncomingMessage(evt *events.Message) types.WhatsAppMessage {
	chatJID := evt.Info.Chat.ToNonAD().String()
	senderJID := evt.Info.Sender.ToNonAD().String()
	senderName := strings.TrimSpace(evt.Info.PushName)
	if evt.Info.IsFromMe {
		senderName = "Você"
	} else if senderName == "" {
		senderName = evt.Info.Sender.User
	}
	chatName := senderName
	if evt.Info.IsGroup {
		chatName = evt.Info.Chat.User
	} else if evt.Info.IsFromMe {
		chatName = evt.Info.Chat.User
	}
	if chatName == "" {
		chatName = chatJID
	}

	ts := evt.Info.Timestamp
	if ts.IsZero() {
		ts = time.Now()
	}

	kind, text, caption, mimeType := extractMessageContent(evt.Message)
	mediaPath := ""
	if evt.Message != nil && evt.Message.GetAudioMessage() != nil {
		mediaPath = w.downloadMediaBestEffort(evt.Message.GetAudioMessage(), string(evt.Info.ID), mimeType, ".ogg")
	}

	return types.WhatsAppMessage{
		MessageID:      string(evt.Info.ID),
		ChatJID:        chatJID,
		ChatName:       chatName,
		IsGroup:        evt.Info.IsGroup,
		SenderJID:      senderJID,
		SenderName:     senderName,
		FromMe:         evt.Info.IsFromMe,
		Kind:           kind,
		Text:           text,
		Caption:        caption,
		MediaLocalPath: mediaPath,
		MimeType:       mimeType,
		Timestamp:      types.FormatISO(ts),
	}
}

func extractMessageContent(m *waE2E.Message) (kind, text, caption, mimeType string) {
	kind = types.MediaKindText
	if m == nil {
		return
	}
	// Unwrap ephemeral / view-once wrappers when present.
	if ep := m.GetEphemeralMessage(); ep != nil && ep.GetMessage() != nil {
		m = ep.GetMessage()
	}
	if vo := m.GetViewOnceMessage(); vo != nil && vo.GetMessage() != nil {
		m = vo.GetMessage()
	}
	if vo2 := m.GetViewOnceMessageV2(); vo2 != nil && vo2.GetMessage() != nil {
		m = vo2.GetMessage()
	}

	switch {
	case m.GetConversation() != "":
		kind = types.MediaKindText
		text = m.GetConversation()
	case m.GetExtendedTextMessage() != nil:
		kind = types.MediaKindText
		text = m.GetExtendedTextMessage().GetText()
	case m.GetAudioMessage() != nil:
		am := m.GetAudioMessage()
		if am.GetPTT() {
			kind = types.MediaKindPTTVoiceNote
		} else {
			kind = types.MediaKindAudio
		}
		mimeType = am.GetMimetype()
	case m.GetImageMessage() != nil:
		im := m.GetImageMessage()
		kind = types.MediaKindImage
		caption = im.GetCaption()
		mimeType = im.GetMimetype()
	case m.GetVideoMessage() != nil:
		vm := m.GetVideoMessage()
		kind = types.MediaKindVideo
		caption = vm.GetCaption()
		mimeType = vm.GetMimetype()
	case m.GetDocumentMessage() != nil:
		dm := m.GetDocumentMessage()
		kind = types.MediaKindDocument
		caption = dm.GetCaption()
		if caption == "" {
			caption = dm.GetFileName()
		}
		mimeType = dm.GetMimetype()
	case m.GetStickerMessage() != nil:
		kind = types.MediaKindSticker
		mimeType = m.GetStickerMessage().GetMimetype()
	case m.GetLocationMessage() != nil:
		kind = types.MediaKindLocation
		text = m.GetLocationMessage().GetName()
	case m.GetContactMessage() != nil:
		kind = types.MediaKindContact
		text = m.GetContactMessage().GetDisplayName()
	}
	return
}

func (w *WhatsMeowClient) downloadMediaBestEffort(dl whatsmeow.DownloadableMessage, messageID, mimeType, fallbackExt string) string {
	if w.mediaDir == "" || !w.client.IsConnected() {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	data, err := w.client.Download(ctx, dl)
	if err != nil || len(data) == 0 {
		return ""
	}
	if err := os.MkdirAll(w.mediaDir, 0o700); err != nil {
		return ""
	}
	ext := fallbackExt
	if baseMime, _, err := mime.ParseMediaType(mimeType); err == nil {
		if exts, err := mime.ExtensionsByType(baseMime); err == nil && len(exts) > 0 {
			ext = exts[0]
		}
	}
	safeID := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			return r
		}
		return '_'
	}, messageID)
	dst := filepath.Join(w.mediaDir, safeID+ext)
	if err := os.WriteFile(dst, data, 0o600); err != nil {
		return ""
	}
	return dst
}

func (w *WhatsMeowClient) updateState(st types.PairingState) {
	w.mu.Lock()
	w.state = st
	cb := w.cb.OnPairingState
	w.mu.Unlock()
	if cb != nil {
		cb(st)
	}
}

func parseJID(raw string) (wmtypes.JID, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return wmtypes.EmptyJID, errors.New("chatJid é obrigatório")
	}
	if !strings.Contains(raw, "@") {
		digits := NormalizePhoneDigits(raw)
		if len(digits) < 8 {
			return wmtypes.EmptyJID, fmt.Errorf("número inválido: %q", raw)
		}
		raw = digits + "@s.whatsapp.net"
	}
	jid, err := wmtypes.ParseJID(raw)
	if err != nil {
		return wmtypes.EmptyJID, fmt.Errorf("chatJid inválido %q: %w", raw, err)
	}
	return jid, nil
}
