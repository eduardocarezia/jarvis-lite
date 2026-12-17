# Third-Party Notices

**Jarvis Lite** is open-source software authored by Eduardo Carezia / Automatiza AI and licensed under the [MIT License](./LICENSE).

It bundles or depends on the third-party open-source components below, each under its own permissive or file-level copyleft license:

| Component | How it is used | License |
| --- | --- | --- |
| [whatsmeow](https://github.com/tulir/whatsmeow) | Embedded WhatsApp multi-device protocol client in `services/whatsapp-service` | MPL-2.0 |
| [modernc.org/sqlite](https://gitlab.com/cznic/sqlite) | Pure-Go embedded SQLite driver in `services/whatsapp-service` | BSD-3-Clause |
| [Model Context Protocol TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) | Streamable HTTP & stdio MCP server in `packages/server` | MIT |
| [Tauri](https://tauri.app) v2 | Lightweight native desktop wrapper in `apps/desktop` | MIT OR Apache-2.0 |
| [Node.js](https://nodejs.org) | Bundled runtime inside self-contained desktop release builds | MIT |
| [ws](https://github.com/websockets/ws), [zod](https://zod.dev), [qrcode](https://github.com/soldair/node-qrcode), [esbuild](https://esbuild.github.io) | Local WebSocket bridge, schema validation, offline QR SVG, and bundling | MIT |

## Zero AGPL / Zero Proprietary Upstream Code

Jarvis Lite contains **zero** code derived from `EricTechPro/jarvis` or any AGPL-licensed repository. All source files in `packages/*`, `apps/*`, `services/whatsapp-service/*`, and `scripts/*` are clean-room works by Eduardo Carezia / Automatiza AI.
