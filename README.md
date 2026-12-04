# مشاريعي (Mashari3)

مشاريعي is a desktop project and notes manager built with Tauri 2, Rust, and a web frontend. It can also connect to the official Codex CLI app server through its local Python bridge.

## Requirements

- Node.js
- Rust and Cargo
- Tauri CLI 2 (`cargo install tauri-cli --version '^2'`)
- Python 3 (for the Codex bridge)
- Codex CLI (for Codex integration)

## Development

From this directory:

```sh
npm run dev
```

In another terminal, start the desktop app:

```sh
npm run tauri dev
```

The frontend development server runs at `http://localhost:4173`. To create the configured Windows installer, run:

```sh
npm run tauri build
```

Set `CODEX_CLI_PATH` if the Codex CLI executable is not available on `PATH`.
