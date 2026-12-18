// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/eduardocarezia/jarvis-lite/services/whatsapp-service/internal/types"
	_ "modernc.org/sqlite"
)

var ErrNotFound = errors.New("record not found")

type Store struct {
	db     *sql.DB
	dbPath string
	mu     sync.RWMutex
	closed bool
}

type ChatFilter struct {
	Query           string
	IncludeArchived bool
	GroupsOnly      bool
	DirectOnly      bool
	UnreadOnly      bool
	Limit           int
}

type MessageFilter struct {
	ChatJID string
	Query   string
	Kind    string
	FromMe  *bool
	Limit   int
	Offset  int
}

func Open(ctx context.Context, dbPath string) (*Store, error) {
	if strings.TrimSpace(dbPath) == "" {
		return nil, errors.New("dbPath must not be empty")
	}

	dsn, isFile, err := buildDSN(dbPath)
	if err != nil {
		return nil, err
	}

	if isFile {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o700); err != nil {
			return nil, fmt.Errorf("create sqlite parent dir: %w", err)
		}
	}

	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	db.SetMaxOpenConns(4)
	db.SetMaxIdleConns(2)

	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("ping sqlite: %w", err)
	}

	if _, err := db.ExecContext(ctx, `PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("sqlite pragmas: %w", err)
	}
	if isFile {
		if _, err := db.ExecContext(ctx, `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;`); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("enable WAL: %w", err)
		}
	}

	s := &Store{db: db, dbPath: dbPath}
	if err := s.migrate(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("migrate schema: %w", err)
	}
	return s, nil
}

func buildDSN(dbPath string) (string, bool, error) {
	if dbPath == ":memory:" {
		return "file::memory:?cache=shared&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)", false, nil
	}
	absPath, err := filepath.Abs(dbPath)
	if err != nil {
		return "", false, err
	}
	return formatSQLiteFileURI(absPath), true, nil
}

// formatSQLiteFileURI encodes Unix and Windows paths into RFC-8089 / SQLite URI form:
// Unix:    /Users/a/whatsapp.db  -> file:///Users/a/whatsapp.db?_pragma=...
// Windows: C:\Users\a\whatsapp.db -> file:///C:/Users/a/whatsapp.db?_pragma=...
func formatSQLiteFileURI(absPath string) string {
	slashed := strings.ReplaceAll(filepath.ToSlash(absPath), "\\", "/")
	if !strings.HasPrefix(slashed, "/") {
		slashed = "/" + slashed
	}
	u := &url.URL{Scheme: "file", Path: slashed}
	q := url.Values{}
	q.Add("_pragma", "foreign_keys(1)")
	q.Add("_pragma", "journal_mode(WAL)")
	q.Add("_pragma", "busy_timeout(5000)")
	q.Add("_pragma", "synchronous(NORMAL)")
	u.RawQuery = q.Encode()
	return u.String()
}

func (s *Store) DB() *sql.DB  { return s.db }
func (s *Store) Path() string { return s.dbPath }

func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	if s.dbPath != ":memory:" {
		_, _ = s.db.Exec(`PRAGMA wal_checkpoint(TRUNCATE);`)
	}
	return s.db.Close()
}

func (s *Store) migrate(ctx context.Context) error {
	const ddl = `
CREATE TABLE IF NOT EXISTS lite_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lite_chats (
	chat_jid TEXT PRIMARY KEY,
	chat_name TEXT NOT NULL,
	phone TEXT NOT NULL DEFAULT '',
	is_group INTEGER NOT NULL DEFAULT 0,
	archived INTEGER NOT NULL DEFAULT 0,
	unread_count INTEGER NOT NULL DEFAULT 0,
	last_message_id TEXT NOT NULL DEFAULT '',
	last_message_text TEXT NOT NULL DEFAULT '',
	last_message_at TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lite_messages (
	message_id TEXT PRIMARY KEY,
	chat_jid TEXT NOT NULL,
	chat_name TEXT NOT NULL,
	is_group INTEGER NOT NULL DEFAULT 0,
	sender_jid TEXT NOT NULL,
	sender_name TEXT NOT NULL,
	from_me INTEGER NOT NULL DEFAULT 0,
	kind TEXT NOT NULL,
	text TEXT NOT NULL DEFAULT '',
	caption TEXT NOT NULL DEFAULT '',
	media_local_path TEXT NOT NULL DEFAULT '',
	mime_type TEXT NOT NULL DEFAULT '',
	timestamp TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lite_contacts (
	jid TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	phone TEXT NOT NULL DEFAULT '',
	is_group INTEGER NOT NULL DEFAULT 0,
	updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_lite_messages_chat_ts ON lite_messages (chat_jid, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_lite_messages_ts ON lite_messages (timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_lite_chats_last ON lite_chats (last_message_at DESC);
`
	_, err := s.db.ExecContext(ctx, ddl)
	return err
}

func extractPhoneFromJID(jid string) string {
	jid = strings.TrimSpace(jid)
	if jid == "" || strings.HasSuffix(jid, "@g.us") || strings.HasSuffix(jid, "@broadcast") || strings.HasSuffix(jid, "@newsletter") {
		return ""
	}
	user := jid
	if idx := strings.IndexByte(jid, '@'); idx >= 0 {
		user = jid[:idx]
	}
	if idx := strings.IndexByte(user, ':'); idx >= 0 {
		user = user[:idx]
	}
	for _, r := range user {
		if r < '0' || r > '9' {
			return ""
		}
	}
	if len(user) >= 8 {
		return user
	}
	return ""
}

func isNumericOrJID(name, jid string) bool {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || trimmed == jid {
		return true
	}
	if strings.Contains(trimmed, "@") {
		return true
	}
	allDigits := true
	for _, r := range trimmed {
		if (r < '0' || r > '9') && r != '+' && r != '-' && r != ' ' {
			allDigits = false
			break
		}
	}
	return allDigits
}

func previewText(msg types.WhatsAppMessage) string {
	if t := strings.TrimSpace(msg.Text); t != "" {
		return t
	}
	if c := strings.TrimSpace(msg.Caption); c != "" {
		return c
	}
	if msg.Kind != "" && msg.Kind != types.MediaKindText {
		return "[" + msg.Kind + "]"
	}
	return ""
}

// UpsertMessage inserts/updates a live or sent message and updates its chat summary.
func (s *Store) UpsertMessage(ctx context.Context, msg types.WhatsAppMessage) error {
	now := types.NowISO()
	if msg.Timestamp == "" {
		msg.Timestamp = now
	}
	if msg.Kind == "" {
		msg.Kind = types.MediaKindText
	}
	if msg.ChatName == "" {
		msg.ChatName = msg.ChatJID
	}
	if msg.SenderName == "" {
		msg.SenderName = msg.SenderJID
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if err := upsertMessageTx(ctx, tx, msg, true, now); err != nil {
		return err
	}
	return tx.Commit()
}

// UpsertHistoryBatch ingests a HistorySync payload in one atomic SQLite transaction.
func (s *Store) UpsertHistoryBatch(ctx context.Context, batch types.HistorySyncBatch) (int, int, error) {
	now := types.NowISO()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = tx.Rollback() }()

	for _, c := range batch.Contacts {
		if err := upsertContactTx(ctx, tx, c, now); err != nil {
			return 0, 0, err
		}
	}

	chatsCount := 0
	for _, ch := range batch.Chats {
		if strings.TrimSpace(ch.ChatJID) == "" {
			continue
		}
		if err := upsertChatTx(ctx, tx, ch, now); err != nil {
			return 0, 0, err
		}
		chatsCount++
	}

	msgsCount := 0
	for _, m := range batch.Messages {
		if strings.TrimSpace(m.MessageID) == "" || strings.TrimSpace(m.ChatJID) == "" {
			continue
		}
		if err := upsertMessageTx(ctx, tx, m, false, now); err != nil {
			return 0, 0, err
		}
		msgsCount++
	}

	if err := setMetaTx(ctx, tx, "history_synced", "true", now); err != nil {
		return 0, 0, err
	}

	if err := tx.Commit(); err != nil {
		return 0, 0, err
	}
	return chatsCount, msgsCount, nil
}

func upsertContactTx(ctx context.Context, tx *sql.Tx, c types.WhatsAppContact, now string) error {
	jid := strings.TrimSpace(c.JID)
	name := strings.TrimSpace(c.Name)
	if jid == "" || name == "" {
		return nil
	}
	phone := c.Phone
	if phone == "" {
		phone = extractPhoneFromJID(jid)
	}
	_, err := tx.ExecContext(ctx, `
INSERT INTO lite_contacts (jid, name, phone, is_group, updated_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT(jid) DO UPDATE SET
	name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE lite_contacts.name END,
	phone = CASE WHEN excluded.phone <> '' THEN excluded.phone ELSE lite_contacts.phone END,
	is_group = excluded.is_group,
	updated_at = excluded.updated_at
`, jid, name, phone, boolToInt(c.IsGroup), now)
	if err != nil {
		return err
	}

	// Improve chat_name if existing chat only had a numeric JID/phone.
	if !isNumericOrJID(name, jid) {
		var existingName string
		err := tx.QueryRowContext(ctx, `SELECT chat_name FROM lite_chats WHERE chat_jid = ?`, jid).Scan(&existingName)
		if err == nil && isNumericOrJID(existingName, jid) {
			_, _ = tx.ExecContext(ctx, `UPDATE lite_chats SET chat_name = ?, updated_at = ? WHERE chat_jid = ?`, name, now, jid)
		}
	}
	return nil
}

func (s *Store) UpsertContact(ctx context.Context, c types.WhatsAppContact) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if err := upsertContactTx(ctx, tx, c, types.NowISO()); err != nil {
		return err
	}
	return tx.Commit()
}

func upsertChatTx(ctx context.Context, tx *sql.Tx, ch types.WhatsAppChat, now string) error {
	phone := ch.Phone
	if phone == "" {
		phone = extractPhoneFromJID(ch.ChatJID)
	}
	name := strings.TrimSpace(ch.ChatName)
	if name == "" {
		name = ch.ChatJID
	}
	updatedAt := ch.UpdatedAt
	if updatedAt == "" {
		updatedAt = now
	}
	_, err := tx.ExecContext(ctx, `
INSERT INTO lite_chats (
	chat_jid, chat_name, phone, is_group, archived, unread_count,
	last_message_id, last_message_text, last_message_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(chat_jid) DO UPDATE SET
	chat_name = CASE
		WHEN excluded.chat_name <> '' AND excluded.chat_name <> excluded.chat_jid THEN excluded.chat_name
		ELSE lite_chats.chat_name
	END,
	phone = CASE WHEN excluded.phone <> '' THEN excluded.phone ELSE lite_chats.phone END,
	is_group = excluded.is_group,
	archived = excluded.archived,
	unread_count = CASE WHEN excluded.unread_count > lite_chats.unread_count THEN excluded.unread_count ELSE lite_chats.unread_count END,
	last_message_id = CASE WHEN excluded.last_message_at >= lite_chats.last_message_at AND excluded.last_message_id <> '' THEN excluded.last_message_id ELSE lite_chats.last_message_id END,
	last_message_text = CASE WHEN excluded.last_message_at >= lite_chats.last_message_at AND excluded.last_message_text <> '' THEN excluded.last_message_text ELSE lite_chats.last_message_text END,
	last_message_at = CASE WHEN excluded.last_message_at > lite_chats.last_message_at THEN excluded.last_message_at ELSE lite_chats.last_message_at END,
	updated_at = excluded.updated_at
`, ch.ChatJID, name, phone, boolToInt(ch.IsGroup), boolToInt(ch.Archived), ch.UnreadCount,
		ch.LastMessageID, ch.LastMessageText, ch.LastMessageAt, updatedAt)
	return err
}

func upsertMessageTx(ctx context.Context, tx *sql.Tx, msg types.WhatsAppMessage, isLive bool, now string) error {
	// Resolve known contact name if chatName looks numeric.
	chatName := msg.ChatName
	if isNumericOrJID(chatName, msg.ChatJID) {
		var known string
		if err := tx.QueryRowContext(ctx, `SELECT name FROM lite_contacts WHERE jid = ?`, msg.ChatJID).Scan(&known); err == nil && strings.TrimSpace(known) != "" {
			chatName = known
		}
	}
	if chatName == "" {
		chatName = msg.ChatJID
	}

	_, err := tx.ExecContext(ctx, `
INSERT INTO lite_messages (
	message_id, chat_jid, chat_name, is_group, sender_jid, sender_name,
	from_me, kind, text, caption, media_local_path, mime_type, timestamp
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(message_id) DO UPDATE SET
	chat_name = CASE WHEN excluded.chat_name <> '' THEN excluded.chat_name ELSE lite_messages.chat_name END,
	sender_name = CASE WHEN excluded.sender_name <> '' THEN excluded.sender_name ELSE lite_messages.sender_name END,
	text = CASE WHEN excluded.text <> '' THEN excluded.text ELSE lite_messages.text END,
	caption = CASE WHEN excluded.caption <> '' THEN excluded.caption ELSE lite_messages.caption END,
	media_local_path = CASE WHEN excluded.media_local_path <> '' THEN excluded.media_local_path ELSE lite_messages.media_local_path END
`, msg.MessageID, msg.ChatJID, chatName, boolToInt(msg.IsGroup), msg.SenderJID, msg.SenderName,
		boolToInt(msg.FromMe), msg.Kind, msg.Text, msg.Caption, msg.MediaLocalPath, msg.MimeType, msg.Timestamp)
	if err != nil {
		return err
	}

	unreadInc := 0
	if isLive && !msg.FromMe {
		unreadInc = 1
	}
	preview := previewText(msg)
	phone := extractPhoneFromJID(msg.ChatJID)

	_, err = tx.ExecContext(ctx, `
INSERT INTO lite_chats (
	chat_jid, chat_name, phone, is_group, archived, unread_count,
	last_message_id, last_message_text, last_message_at, updated_at
) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
ON CONFLICT(chat_jid) DO UPDATE SET
	chat_name = CASE
		WHEN excluded.chat_name <> '' AND excluded.chat_name <> excluded.chat_jid AND (lite_chats.chat_name = lite_chats.chat_jid OR lite_chats.chat_name = lite_chats.phone OR lite_chats.chat_name = '')
			THEN excluded.chat_name
		ELSE lite_chats.chat_name
	END,
	phone = CASE WHEN excluded.phone <> '' THEN excluded.phone ELSE lite_chats.phone END,
	unread_count = CASE WHEN ? = 1 THEN 0 ELSE lite_chats.unread_count + ? END,
	last_message_id = CASE WHEN excluded.last_message_at >= lite_chats.last_message_at THEN excluded.last_message_id ELSE lite_chats.last_message_id END,
	last_message_text = CASE WHEN excluded.last_message_at >= lite_chats.last_message_at THEN excluded.last_message_text ELSE lite_chats.last_message_text END,
	last_message_at = CASE WHEN excluded.last_message_at >= lite_chats.last_message_at THEN excluded.last_message_at ELSE lite_chats.last_message_at END,
	updated_at = excluded.updated_at
`, msg.ChatJID, chatName, phone, boolToInt(msg.IsGroup), unreadInc,
		msg.MessageID, preview, msg.Timestamp, now,
		boolToInt(isLive && msg.FromMe), unreadInc)
	return err
}

func (s *Store) ListChats(ctx context.Context, filter ChatFilter) ([]types.WhatsAppChat, error) {
	limit := filter.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 300 {
		limit = 300
	}

	var where []string
	var args []any

	if !filter.IncludeArchived {
		where = append(where, "archived = 0")
	}
	if filter.GroupsOnly {
		where = append(where, "is_group = 1")
	}
	if filter.DirectOnly {
		where = append(where, "is_group = 0")
	}
	if filter.UnreadOnly {
		where = append(where, "unread_count > 0")
	}
	if q := strings.TrimSpace(filter.Query); q != "" {
		like := "%" + strings.ToLower(q) + "%"
		where = append(where, "(LOWER(chat_name) LIKE ? OR LOWER(chat_jid) LIKE ? OR phone LIKE ? OR LOWER(last_message_text) LIKE ?)")
		args = append(args, like, like, like, like)
	}

	query := `
SELECT chat_jid, chat_name, phone, is_group, archived, unread_count,
       last_message_id, last_message_text, last_message_at, updated_at
FROM lite_chats`
	if len(where) > 0 {
		query += " WHERE " + strings.Join(where, " AND ")
	}
	query += " ORDER BY last_message_at DESC, updated_at DESC LIMIT ?"
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]types.WhatsAppChat, 0)
	for rows.Next() {
		var c types.WhatsAppChat
		var isGroup, archived int
		if err := rows.Scan(
			&c.ChatJID, &c.ChatName, &c.Phone, &isGroup, &archived,
			&c.UnreadCount, &c.LastMessageID, &c.LastMessageText, &c.LastMessageAt, &c.UpdatedAt,
		); err != nil {
			return nil, err
		}
		c.IsGroup = isGroup == 1
		c.Archived = archived == 1
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) ListMessages(ctx context.Context, filter MessageFilter) ([]types.WhatsAppMessage, error) {
	limit := filter.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 300 {
		limit = 300
	}
	offset := filter.Offset
	if offset < 0 {
		offset = 0
	}

	var where []string
	var args []any

	if jid := strings.TrimSpace(filter.ChatJID); jid != "" {
		where = append(where, "chat_jid = ?")
		args = append(args, jid)
	}
	if kind := strings.TrimSpace(filter.Kind); kind != "" {
		where = append(where, "kind = ?")
		args = append(args, kind)
	}
	if filter.FromMe != nil {
		where = append(where, "from_me = ?")
		args = append(args, boolToInt(*filter.FromMe))
	}
	if q := strings.TrimSpace(filter.Query); q != "" {
		like := "%" + strings.ToLower(q) + "%"
		where = append(where, "(LOWER(text) LIKE ? OR LOWER(caption) LIKE ? OR LOWER(sender_name) LIKE ? OR LOWER(chat_name) LIKE ?)")
		args = append(args, like, like, like, like)
	}

	query := `
SELECT message_id, chat_jid, chat_name, is_group, sender_jid, sender_name,
       from_me, kind, text, caption, media_local_path, mime_type, timestamp
FROM lite_messages`
	if len(where) > 0 {
		query += " WHERE " + strings.Join(where, " AND ")
	}
	query += " ORDER BY timestamp DESC LIMIT ? OFFSET ?"
	args = append(args, limit, offset)

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]types.WhatsAppMessage, 0)
	for rows.Next() {
		var m types.WhatsAppMessage
		var isGroup, fromMe int
		if err := rows.Scan(
			&m.MessageID, &m.ChatJID, &m.ChatName, &isGroup, &m.SenderJID, &m.SenderName,
			&fromMe, &m.Kind, &m.Text, &m.Caption, &m.MediaLocalPath, &m.MimeType, &m.Timestamp,
		); err != nil {
			return nil, err
		}
		m.IsGroup = isGroup == 1
		m.FromMe = fromMe == 1
		out = append(out, m)
	}
	return out, rows.Err()
}

func (s *Store) ListContacts(ctx context.Context, queryText string, limit int) ([]types.WhatsAppContact, error) {
	if limit <= 0 {
		limit = 100
	}
	if limit > 500 {
		limit = 500
	}

	var args []any
	query := `
SELECT jid, name, phone, is_group, updated_at
FROM (
	SELECT jid, name, phone, is_group, updated_at FROM lite_contacts
	UNION
	SELECT chat_jid AS jid, chat_name AS name, phone, is_group, updated_at
	FROM lite_chats
	WHERE chat_jid NOT IN (SELECT jid FROM lite_contacts)
)`
	if q := strings.TrimSpace(queryText); q != "" {
		like := "%" + strings.ToLower(q) + "%"
		query += " WHERE LOWER(name) LIKE ? OR LOWER(jid) LIKE ? OR phone LIKE ?"
		args = append(args, like, like, like)
	}
	query += " ORDER BY name COLLATE NOCASE ASC LIMIT ?"
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]types.WhatsAppContact, 0)
	for rows.Next() {
		var c types.WhatsAppContact
		var isGroup int
		if err := rows.Scan(&c.JID, &c.Name, &c.Phone, &isGroup, &c.UpdatedAt); err != nil {
			return nil, err
		}
		c.IsGroup = isGroup == 1
		out = append(out, c)
	}
	return out, rows.Err()
}

// ResolveChat finds the best matching chat by exact JID, normalized phone digits, or fuzzy name.
func (s *Store) ResolveChat(ctx context.Context, query string) (types.WhatsAppChat, error) {
	q := strings.TrimSpace(query)
	if q == "" {
		return types.WhatsAppChat{}, ErrNotFound
	}

	// 1. Exact JID match
	var c types.WhatsAppChat
	var isGroup, archived int
	err := s.db.QueryRowContext(ctx, `
SELECT chat_jid, chat_name, phone, is_group, archived, unread_count,
       last_message_id, last_message_text, last_message_at, updated_at
FROM lite_chats WHERE chat_jid = ? LIMIT 1`, q).Scan(
		&c.ChatJID, &c.ChatName, &c.Phone, &isGroup, &archived,
		&c.UnreadCount, &c.LastMessageID, &c.LastMessageText, &c.LastMessageAt, &c.UpdatedAt,
	)
	if err == nil {
		c.IsGroup = isGroup == 1
		c.Archived = archived == 1
		return c, nil
	}

	// 2. Phone suffix match (handles BR 8 vs 9 digits or with/without country code)
	digits := onlyDigits(q)
	if len(digits) >= 8 {
		suffix := digits
		if len(suffix) > 8 {
			suffix = suffix[len(suffix)-8:]
		}
		err = s.db.QueryRowContext(ctx, `
SELECT chat_jid, chat_name, phone, is_group, archived, unread_count,
       last_message_id, last_message_text, last_message_at, updated_at
FROM lite_chats WHERE is_group = 0 AND (phone = ? OR phone LIKE ?)
ORDER BY last_message_at DESC LIMIT 1`, digits, "%"+suffix).Scan(
			&c.ChatJID, &c.ChatName, &c.Phone, &isGroup, &archived,
			&c.UnreadCount, &c.LastMessageID, &c.LastMessageText, &c.LastMessageAt, &c.UpdatedAt,
		)
		if err == nil {
			c.IsGroup = isGroup == 1
			c.Archived = archived == 1
			return c, nil
		}
	}

	// 3. Fuzzy name match in chats
	like := "%" + strings.ToLower(q) + "%"
	err = s.db.QueryRowContext(ctx, `
SELECT chat_jid, chat_name, phone, is_group, archived, unread_count,
       last_message_id, last_message_text, last_message_at, updated_at
FROM lite_chats WHERE LOWER(chat_name) LIKE ?
ORDER BY CASE WHEN LOWER(chat_name) = ? THEN 0 ELSE 1 END, last_message_at DESC LIMIT 1`,
		like, strings.ToLower(q)).Scan(
		&c.ChatJID, &c.ChatName, &c.Phone, &isGroup, &archived,
		&c.UnreadCount, &c.LastMessageID, &c.LastMessageText, &c.LastMessageAt, &c.UpdatedAt,
	)
	if err == nil {
		c.IsGroup = isGroup == 1
		c.Archived = archived == 1
		return c, nil
	}

	// 4. Fallback to contacts table
	var contactJID, contactName, contactPhone string
	var contactGroup int
	err = s.db.QueryRowContext(ctx, `
SELECT jid, name, phone, is_group FROM lite_contacts
WHERE LOWER(name) LIKE ? OR jid = ? LIMIT 1`, like, q).Scan(&contactJID, &contactName, &contactPhone, &contactGroup)
	if err == nil {
		return types.WhatsAppChat{
			ChatJID:  contactJID,
			ChatName: contactName,
			Phone:    contactPhone,
			IsGroup:  contactGroup == 1,
		}, nil
	}

	return types.WhatsAppChat{}, ErrNotFound
}

func (s *Store) Stats(ctx context.Context) (types.WhatsAppStats, error) {
	var st types.WhatsAppStats
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM lite_chats`).Scan(&st.TotalChats)
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM lite_messages`).Scan(&st.TotalMessages)
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM lite_chats WHERE unread_count > 0`).Scan(&st.UnreadChats)
	if v, err := s.getMeta(ctx, "history_synced"); err == nil && v == "true" {
		st.HistorySynced = true
	}
	return st, nil
}

func (s *Store) GetAllowSend(ctx context.Context) bool {
	v, err := s.getMeta(ctx, "allow_send")
	if err != nil {
		return false
	}
	return v == "true"
}

func (s *Store) SetAllowSend(ctx context.Context, allow bool) error {
	val := "false"
	if allow {
		val = "true"
	}
	return s.setMeta(ctx, "allow_send", val)
}

func (s *Store) SavePairingMeta(ctx context.Context, st types.PairingState) error {
	clean := st
	clean.QRCodeData = ""
	b, err := json.Marshal(clean)
	if err != nil {
		return err
	}
	return s.setMeta(ctx, "pairing_state", string(b))
}

func (s *Store) LoadPairingMeta(ctx context.Context) (types.PairingState, error) {
	raw, err := s.getMeta(ctx, "pairing_state")
	if err != nil {
		return types.PairingState{}, err
	}
	var st types.PairingState
	if err := json.Unmarshal([]byte(raw), &st); err != nil {
		return types.PairingState{}, err
	}
	return st, nil
}

func (s *Store) SaveWAVersionStatus(ctx context.Context, st types.WAVersionStatus) error {
	b, err := json.Marshal(st)
	if err != nil {
		return err
	}
	return s.setMeta(ctx, "wa_version_status", string(b))
}

func (s *Store) LoadWAVersionStatus(ctx context.Context) (types.WAVersionStatus, error) {
	raw, err := s.getMeta(ctx, "wa_version_status")
	if err != nil {
		return types.WAVersionStatus{}, err
	}
	var st types.WAVersionStatus
	if err := json.Unmarshal([]byte(raw), &st); err != nil {
		return types.WAVersionStatus{}, err
	}
	return st, nil
}

func (s *Store) getMeta(ctx context.Context, key string) (string, error) {
	var val string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM lite_meta WHERE key = ?`, key).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return val, err
}

func (s *Store) setMeta(ctx context.Context, key, val string) error {
	_, err := s.db.ExecContext(ctx, `
INSERT INTO lite_meta (key, value, updated_at) VALUES (?, ?, ?)
ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`, key, val, types.NowISO())
	return err
}

func setMetaTx(ctx context.Context, tx *sql.Tx, key, val, now string) error {
	_, err := tx.ExecContext(ctx, `
INSERT INTO lite_meta (key, value, updated_at) VALUES (?, ?, ?)
ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`, key, val, now)
	return err
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func onlyDigits(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= '0' && r <= '9' {
			b.WriteRune(r)
		}
	}
	return b.String()
}
