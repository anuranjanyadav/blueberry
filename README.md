<div align="center">
  <img src="resources/blueberry-icon.png" width="128" alt="Blueberry logo" />
  <h1>Blueberry</h1>
  <p><b>A small AI code editor that runs completely offline.</b><br/>
  Download it once. After that it never needs the internet.</p>
</div>

Blueberry is a desktop code editor with AI built in: chat about your code, edit a selection with a prompt, and get autocomplete as you type. The AI model ships inside the app and runs on your own Mac, so your code never leaves your computer.

It is a fork of [Void](https://github.com/voideditor/void), which is itself a fork of [VS Code](https://github.com/microsoft/vscode).

## What's different from Void

- **The AI is built in.** Blueberry bundles [Ollama](https://github.com/ollama/ollama) and the [Qwen2.5-Coder 1.5B](https://ollama.com/library/qwen2.5-coder) model (Apache 2.0). There's nothing to install or set up.
- **It runs its own private model server.** It starts when you open Blueberry and stops when you quit (Cmd+Q). It listens only on `127.0.0.1:11435`, so it doesn't clash with an Ollama you've already installed.
- **It can search your whole project.** Type `@codebase` in chat and Blueberry finds the related code by meaning as well as by keyword, using a second small bundled model ([nomic-embed-text v1.5](https://ollama.com/library/nomic-embed-text), Apache 2.0).
- **No network calls.** Usage analytics and update checks are removed, the extension marketplace is turned off, and Ollama's cloud features are disabled.
- **Ready on first launch.** There's no onboarding step: the bundled model is selected for chat, quick edit, and autocomplete.

## Install (macOS, Apple Silicon)

1. Download `Blueberry-<version>-arm64.dmg` from Releases and drag Blueberry into Applications.
2. The app isn't signed with an Apple Developer ID yet, so the first time you open it, **right-click Blueberry → Open → Open**. If macOS says the app is damaged, run:
   ```bash
   xattr -cr /Applications/Blueberry.app
   ```

Requirements: an Apple Silicon Mac (M1 or later), macOS 13 or later, 8 GB of memory, and about 1.8 GB of disk space.

## Using it

| Shortcut | What it does |
|---|---|
| **Cmd+L** | Open the chat. Selected code is added as context. |
| **Cmd+K** | Edit the selected code with a prompt. |
| **Tab** | Accept an autocomplete suggestion. |

### @codebase

Type `@` in the chat box, pick **codebase**, and ask your question. The pieces of code it found appear on your message; click one to open it.

- The first time you use it in a project, Blueberry indexes the code in the background (about 700 pieces, or 1 MB of code, per minute on an M2). You can ask questions right away; results get better as it finishes.
- The index is stored on your Mac. After that, only changed code is indexed again.
- It skips files in `.gitignore`, binaries, lock files, files over 256 KB, and files that usually hold secrets, such as `.env`. It indexes up to 5,000 files.
- Indexing always runs on your Mac. If you've switched chat to an online provider, the code it finds is sent there with your message.

Chat starts in **Normal** mode, which works best with a small local model. You can switch to **Agent** mode, where the AI reads and edits files on its own, from the chat box. It works better with a bigger model.

**Using a bigger model:** install [Ollama](https://ollama.com), pull a model (for example `ollama pull qwen2.5-coder:7b`), then go to Blueberry's Settings → Local and set the Ollama endpoint to `http://127.0.0.1:11434`.

## Build from source

```bash
nvm use                                    # Node 20.18.2
CXXFLAGS="-DFMT_CONSTEVAL=" npm install    # the flag is needed with Xcode 16+ / clang 21
./scripts/blueberry/fetch-ollama.sh        # stage the Ollama runtime + models into .build/ollama (needs Ollama.app installed)
./scripts/blueberry/package-mac.sh         # build Blueberry.app and ../dist/Blueberry-<version>-arm64.dmg
```

For development, run `npm run buildreact && npm run compile`, then `./scripts/code.sh`.

## Status

Blueberry is an experimental personal project. Void is no longer maintained upstream, so Blueberry's VS Code base (1.99) doesn't get upstream security updates. Treat it as a fun, private coding tool, not as hardened software.

## License and credits

- Blueberry and Void: [Apache 2.0](LICENSE.txt). The original Void README is kept in [VOID_README.md](VOID_README.md).
- VS Code: [MIT](LICENSE-VS-Code.txt). See [ThirdPartyNotices.txt](ThirdPartyNotices.txt).
- Ollama: MIT. llama.cpp and other runtime licenses are shipped in `Blueberry.app/Contents/Resources/ollama/licenses`.
- Qwen2.5-Coder 1.5B: Apache 2.0, © Alibaba Cloud.
- nomic-embed-text v1.5: Apache 2.0, © Nomic AI.

Blueberry is not affiliated with Void, Microsoft, Ollama, Alibaba, or Cursor.
