# Contributing

Thanks for helping! Open an issue first for big changes.

- Brain (Bun + TypeScript): `cd brain && bun install && bun test && bunx tsc --noEmit -p .`
- macOS app (Swift): `cd app && swift build && swift test`
- Windows / Linux clients (Rust): `cd clients && cargo test`

Please add a test that fails without your fix, keep diffs small, and never commit API keys, screenshots of your own desktop, or logs.
