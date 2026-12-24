// Copyright (c) 2026 Eduardo Carezia / Automatiza AI
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SttSupervisorService, STT_MODEL_CATALOG, computeTextDelta } from "../src/services/stt-supervisor.service.js";

function makeTempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-stt-test-"));
}

test("SttSupervisorService initializes defaults, catalog and persists config", async () => {
  const home = makeTempHome();
  try {
    const svc = new SttSupervisorService({
      homeDir: home,
      modelsDir: path.join(home, "models"),
      configPath: path.join(home, "stt-config.json"),
      historyPath: path.join(home, "stt-history.json"),
      secretsPath: path.join(home, "secrets", "stt-cloud.json"),
      autoSpawn: false,
      allowExternalEnvKeys: false,
      binaryPath: path.join(home, "non-existent-bin"),
    });

    const snap = svc.getSnapshot();
    assert.equal(snap.config.enabled, true);
    assert.equal(snap.config.provider, "local");
    assert.equal(snap.config.cloudModel, "nova-3");
    assert.equal(snap.cloudKeyConfigured, false);
    assert.equal(snap.config.shortcut, "Alt+Space");
    assert.equal(snap.config.triggerMode, "smart");
    assert.equal(snap.config.pasteMode, "realtime");
    assert.equal(snap.config.preserveClipboard, true);
    assert.equal(snap.config.modelId, process.platform === "win32" ? "canary-1b-v2-int8" : "qwen3-asr-1.7b");
    assert.equal(snap.config.language, "pt");
    assert.equal(snap.models.length, STT_MODEL_CATALOG.length);
    assert.equal(snap.models[0]?.id, "qwen3-asr-1.7b");
    assert.equal(snap.models[0]?.downloaded, false);
    assert.equal(snap.models[0]?.license, "Apache-2.0");
    assert.equal(snap.models.some((m) => m.engine === "canary" && m.license === "CC-BY-4.0"), true);
    assert.equal(snap.models.some((m) => m.engine === "parakeet" && m.license === "CC-BY-4.0"), true);

    const updated = await svc.updateConfig({
      shortcut: "Super+Shift+Space",
      triggerMode: "hold",
      pasteMode: "on_stop",
      language: "en",
      customVocabulary: "Jarvis, Whisper, Parakeet",
    });
    assert.equal(updated.config.shortcut, "Super+Shift+Space");
    assert.equal(updated.config.triggerMode, "hold");
    assert.equal(updated.config.pasteMode, "on_stop");
    assert.equal(updated.config.language, "en");
    assert.equal(updated.config.customVocabulary, "Jarvis, Whisper, Parakeet");

    // Reload from disk to verify persistence
    const svc2 = new SttSupervisorService({
      homeDir: home,
      modelsDir: path.join(home, "models"),
      configPath: path.join(home, "stt-config.json"),
      historyPath: path.join(home, "stt-history.json"),
      autoSpawn: false,
    });
    const snap2 = svc2.getSnapshot();
    assert.equal(snap2.config.shortcut, "Super+Shift+Space");
    assert.equal(snap2.config.triggerMode, "hold");
    assert.equal(snap2.config.pasteMode, "on_stop");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("SttSupervisorService rejects dictation cleanly when model is not downloaded", async () => {
  const home = makeTempHome();
  try {
    const svc = new SttSupervisorService({
      homeDir: home,
      modelsDir: path.join(home, "models"),
      configPath: path.join(home, "stt-config.json"),
      historyPath: path.join(home, "stt-history.json"),
      secretsPath: path.join(home, "secrets", "stt-cloud.json"),
      autoSpawn: false,
      allowExternalEnvKeys: false,
    });

    await assert.rejects(() => svc.startDictation(), /Baixe um modelo de voz local/);
    const snap = svc.getSnapshot();
    assert.equal(snap.state, "error");
    assert.match(snap.error || "", /Baixe um modelo/);

    // Cloud mode requires Deepgram API key and persists key securely masked
    await svc.updateConfig({ provider: "cloud_deepgram" });
    await assert.rejects(() => svc.startDictation(), /Configure sua chave da Deepgram/);
    const withKey = svc.saveCloudKey("dg_test_secret_1234567890");
    assert.equal(withKey.cloudKeyConfigured, true);
    assert.equal(withKey.cloudKeySource, "saved");
    assert.equal(withKey.cloudKeyMasked, "dg_t…7890");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("SttSupervisorService supports modifier-only shortcuts and recovers cleanly after failed shortcut press", async () => {
  const home = makeTempHome();
  try {
    const svc = new SttSupervisorService({
      homeDir: home,
      modelsDir: path.join(home, "models"),
      configPath: path.join(home, "stt-config.json"),
      historyPath: path.join(home, "stt-history.json"),
      secretsPath: path.join(home, "secrets", "stt-cloud.json"),
      autoSpawn: false,
      allowExternalEnvKeys: false,
    });

    for (const shortcut of ["RightOption", "LeftControl", "Ctrl+Alt", "Fn"]) {
      const updated = await svc.updateConfig({ shortcut });
      assert.equal(updated.config.shortcut, shortcut);
    }

    // Pressing shortcut while no local model exists rejects AND resets shortcutActivePress
    // so a subsequent press still attempts dictation instead of being stuck.
    await assert.rejects(() => svc.handleShortcutEvent("pressed"), /Baixe um modelo de voz local/);
    await assert.rejects(() => svc.handleShortcutEvent("pressed"), /Baixe um modelo de voz local/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("computeTextDelta calculates minimal backspaces and insertions for live streaming input", () => {
  assert.deepEqual(computeTextDelta("", "Testando"), { backspaces: 0, insert: "Testando" });
  assert.deepEqual(computeTextDelta("Testando", "Testando o ditado"), { backspaces: 0, insert: " o ditado" });
  assert.deepEqual(computeTextDelta("Testando o ditado um", "Testando o ditado 1, 2"), {
    backspaces: 2,
    insert: "1, 2",
  });
  assert.deepEqual(computeTextDelta("Olá ação", "Olá ação!"), { backspaces: 0, insert: "!" });
  assert.deepEqual(computeTextDelta("Olá", "Olá"), { backspaces: 0, insert: "" });
});
