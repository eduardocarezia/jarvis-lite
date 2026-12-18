// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

package store

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

func TestFormatSQLiteFileURIWindowsAndUnix(t *testing.T) {
	winURI := formatSQLiteFileURI(`C:\Users\Edu\AppData\Local\Temp\jarvis-lite\whatsapp.db`)
	if !strings.HasPrefix(winURI, "file:///C:/Users/Edu/AppData/Local/Temp/jarvis-lite/whatsapp.db?") {
		t.Fatalf("unexpected Windows SQLite URI: %s", winURI)
	}
	if strings.Contains(winURI, "%5C") {
		t.Fatalf("Windows URI must not contain encoded backslashes: %s", winURI)
	}

	unixURI := formatSQLiteFileURI("/Users/edu/jarvis lite/whatsapp.db")
	if !strings.HasPrefix(unixURI, "file:///Users/edu/jarvis%20lite/whatsapp.db?") {
		t.Fatalf("unexpected Unix SQLite URI: %s", unixURI)
	}
}

func TestOpenRealFileStore(t *testing.T) {
	ctx := context.Background()
	dbFile := filepath.Join(t.TempDir(), "data", "whatsapp.db")
	st, err := Open(ctx, dbFile)
	if err != nil {
		t.Fatalf("open file store %s: %v", dbFile, err)
	}
	defer func() { _ = st.Close() }()

	if st.GetAllowSend(ctx) {
		t.Fatal("expected allow_send default false")
	}
	if err := st.SetAllowSend(ctx, true); err != nil {
		t.Fatalf("set allow_send: %v", err)
	}
	if !st.GetAllowSend(ctx) {
		t.Fatal("expected allow_send true after update")
	}
}
