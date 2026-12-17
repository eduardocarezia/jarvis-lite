// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/types"
	"github.com/google/uuid"
)

type wsClient struct {
	id   string
	conn *websocket.Conn
	send chan []byte
}

type EventHub struct {
	mu      sync.RWMutex
	clients map[*wsClient]struct{}
	seq     atomic.Int64
	closed  bool
}

func NewEventHub() *EventHub {
	return &EventHub{
		clients: make(map[*wsClient]struct{}),
	}
}

func (h *EventHub) Emit(topic, event string, payload map[string]any) {
	if payload == nil {
		payload = map[string]any{}
	}
	env := types.WsEventEnvelope{
		Type:      "event",
		EventID:   uuid.NewString(),
		Seq:       h.seq.Add(1),
		Topic:     topic,
		Event:     event,
		Timestamp: types.NowISO(),
		Source:    types.ClientSource,
		Payload:   payload,
	}
	data, err := json.Marshal(env)
	if err != nil {
		return
	}

	h.mu.RLock()
	defer h.mu.RUnlock()
	if h.closed {
		return
	}
	for c := range h.clients {
		select {
		case c.send <- data:
		default:
			select {
			case <-c.send:
			default:
			}
			select {
			case c.send <- data:
			default:
			}
		}
	}
}

func (h *EventHub) Close() {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	h.closed = true
	clients := make([]*wsClient, 0, len(h.clients))
	for c := range h.clients {
		clients = append(clients, c)
	}
	h.clients = make(map[*wsClient]struct{})
	h.mu.Unlock()

	for _, c := range clients {
		close(c.send)
		_ = c.conn.Close(websocket.StatusGoingAway, "shutdown")
	}
}

func (h *EventHub) ServeWS(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	client := &wsClient{
		id:   uuid.NewString(),
		conn: conn,
		send: make(chan []byte, 128),
	}

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		_ = conn.Close(websocket.StatusGoingAway, "closed")
		return
	}
	h.clients[client] = struct{}{}
	h.mu.Unlock()

	remove := func() {
		h.mu.Lock()
		if _, ok := h.clients[client]; ok {
			delete(h.clients, client)
			close(client.send)
		}
		h.mu.Unlock()
	}

	defer func() {
		remove()
		_ = conn.Close(websocket.StatusNormalClosure, "")
	}()

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	done := make(chan struct{})
	go func() {
		defer close(done)
		for data := range client.send {
			wCtx, wCancel := context.WithTimeout(ctx, 5*time.Second)
			err := conn.Write(wCtx, websocket.MessageText, data)
			wCancel()
			if err != nil {
				cancel()
				return
			}
		}
	}()

	for {
		if _, _, err := conn.Read(ctx); err != nil {
			break
		}
	}
	remove()
	<-done
}
