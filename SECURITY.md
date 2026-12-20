# Security

Please report security problems privately, not in public issues: use GitHub's **"Report a vulnerability"** button on this repository (Security tab → Advisories). We aim to reply within 7 days.

## How OpenSkyfall protects you

- The brain listens only on your computer (localhost), on a fresh port each launch, and only accepts the app that started it (a random per-launch token). Web pages cannot connect to it.
- Risky actions (send, pay, delete, passwords, system settings, card numbers) ask for your confirmation; System Settings and security windows are refused. Only the app's own Settings can turn confirmations off.
- Keys are kept in the macOS Keychain / Windows Credential Manager.
- Press **Esc twice** to stop any task.

## Known limitations

- **Prompt injection:** text on a page can try to steer the AI. The safety rules are keyword-based and can miss things. Use Dry-run or Background mode and keep confirmations on for pages you don't trust.
- **Screen data leaves your computer** to the AI model you choose. The default free models are third-party hosts; use Private mode, your own key or a local model for sensitive work.
- `OPENSKY_DUMP_ELEMENTS` (debugging) writes on-screen text to files; don't enable it for everyday use.
