# Protocolo de Gravação Compactada — Jarvis (v1.0)

O Jarvis grava automaticamente o histórico visual e estruturado de tudo o que executa no PC, no Google Chrome e via Sidebar de Harnesses para auditoria e revisão rápida pelo usuário, ocupando o mínimo possível de espaço em disco.

## 1. Estrutura de Pasta por Sessão
Cada sessão fica salva localmente em:
- **macOS:** `~/Library/Application Support/Jarvis/recordings/<AAAA-MM-DD_HH-MM-SS>_<id>/`
- **Windows:** `%LOCALAPPDATA%\Jarvis\recordings\<AAAA-MM-DD_HH-MM-SS>_<id>\`

Arquivos gerados:
- `manifest.json`: metadados (`sessionId`, `startedAt`, `endedAt`, `durationMs`, `actionCount`, `frameCount`, `appsUsed`, `videoBytes`, `codec`, `ffmpegAvailable`).
- `timeline.jsonl`: 1 evento JSON por linha (`tMs`, `ts`, `source`, `appName`, `action`, `summary`, `status`, `xNorm`, `yNorm`, `cursorState`, `error?`).
- `session.mp4`: vídeo ultracompacto gerado pelo `ffmpeg` ao encerrar a sessão (após 25s de inatividade ou ao clicar em *"Finalizar sessão atual"*). Os quadros JPEG temporários são removidos imediatamente após a compactação.

## 2. Parâmetros Oficiais de Compactação FFmpeg
```bash
ffmpeg -y -framerate 2 -i frames/frame_%06d.jpg \
  -vf "scale='min(960,iw)':-2:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2" \
  -c:v libx264 -preset veryfast -crf 32 -pix_fmt yuv420p -movflags +faststart \
  session.mp4
```
- **0 frames gravados em ocioso:** só captura quando uma ação acontece (~0,5 a 1,5 MB por minuto ativo).
- **Fallback sem FFmpeg:** preserva keyframes JPEG compactos + `timeline.jsonl`, revisáveis diretamente pela aba **Revisão** do painel.

## 3. Privacidade e Retenção Automática
- Domínios na denylist (bancos brasileiros, cofres de senha) e apps bloqueados (Terminal/PowerShell/Keychain) nunca são gravados.
- Retenção FIFO automática: padrão **500 MB** totais máximos e **14 dias** de retenção.
- Suporte a `HTTP Range (206 Partial Content)` em `/api/recordings/:id/video` para pular instantaneamente para o segundo exato de qualquer passo clicado na timeline.
