# OpenSkyfall

![OpenSkyfall on macOS and Windows, showing sample tasks](docs/screens/openskyfall.png)

**Tell your computer what to do and watch it do it.** Type it on macOS or Windows, or say it on macOS.

OpenSkyfall is a free, open-source desktop agent for **macOS** and **Windows**. It reads the apps on your screen, then clicks, types and scrolls for you: search the web, open the second result, fill a form, type into the right window. English and Bangla.

- **Free by default** — works with free, keyless AI models; bring your own key (OpenAI, Anthropic, Gemini, OpenRouter) if you want.
- **Fast** — common commands (“scroll down”, “next tab”, “search for …”, “open the second result”, “type "hello" in Search”) run instantly, without an AI call.
- **Private mode** — share only one app window instead of the whole screen.
- **You stay in control** — risky actions (send, pay, delete, passwords) ask first, and it refuses to open System Settings and security windows; press **Esc twice** to stop at any time.
- **Light** — a native Swift app on macOS, a small Rust tray app on Windows, and a one-file Bun brain.

## Install

Download the latest release from the **Releases** page.

- **macOS 14+ (Apple Silicon):** unzip `OpenSkyfall-macOS.zip` and move `OpenSkyfall.app` to Applications. The app is not signed by Apple yet, so the first time macOS will block it: open **System Settings → Privacy & Security**, scroll down and click **Open Anyway** next to OpenSkyfall. Then allow **Screen Recording** and **Accessibility** when asked.
- **Windows 10/11 (x64):** unzip `OpenSkyfall-windows-x64.zip` and run `OpenSkyfall.exe`. It lives in the tray; press **Ctrl+Alt+Space** to ask.

## Use

Open the command box (macOS **Cmd+Shift+Space** or click the menu-bar icon; Windows **Ctrl+Alt+Space**) and type what you want. To talk, hold **Ctrl+Space** on macOS (**Ctrl+Shift+Space** if your Mac uses Ctrl+Space to switch keyboard languages). Voice is not in the Windows version yet. Try:

```
search for weather in Dhaka
open the second result
fill name Sam and email sam@example.com
scroll down
নতুন ট্যাব
```

Modes: **Dry-run** (shows the plan, does nothing), **Background** (acts while you keep working), **Drive** (uses the real pointer), **Guide** (points, you click).

## Privacy and safety — please read

- **What leaves your computer:** to decide each step, OpenSkyfall sends a screenshot of the shared window (or screen) and the names of the buttons and fields on it to the AI model you chose. With the default free models these go to third-party free hosts (Kilo, LLM7, Pollinations) whose data retention we don't control. Use **Private mode**, your own key, or a local model for anything sensitive.
- **Keys** are stored in the macOS Keychain / Windows Credential Manager, never in files.
- **Prompt injection is a known limitation of all computer-use agents:** text on a web page can try to trick the AI. OpenSkyfall's safety rules catch common risky actions, but they are keyword-based. Prefer **Dry-run** or **Background** mode on pages you don't trust, and keep confirmations on.
- The brain runs only on your computer (localhost) and only accepts the app that launched it.

Found a security problem? See [SECURITY.md](SECURITY.md).

## Build from source

- Brain: `cd brain && bun install && bun test`
- macOS app: `cd app && swift build`
- Windows / Linux clients: `cd clients && cargo build --release`

## Credits

OpenSkyfall's app, clients and protocol started from [Freefall](https://github.com/walidboulanouar/freefall) (MIT, © Freefall contributors) — thank you. The macOS app in `app/`, the clients in `clients/` and the protocol in `protocol/` start from it. See `LICENSE` and `docs/FREEFALL-LICENSE.txt`.

## License

MIT — Copyright (c) 2026 Adioris Ltd and Freefall contributors. See [LICENSE](LICENSE).
