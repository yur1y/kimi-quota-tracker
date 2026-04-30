![Kimi Quota Tracker](./extension.png)

## Setup

Open the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) and run:
- **Kimi Quota: Set API Key** — securely store your Kimi API key
- **Kimi Quota: Clear API Key** — remove the stored key

> **Note:** This is an unofficial community extension. It is not affiliated with or endorsed by Moonshot AI / Kimi.

## How to install and run

```bash
# 1. Install deps
npm install

# 2. Compile TypeScript
npm run compile

# 3. Open in VS Code and press F5 to launch Extension Development Host
#    — or package it:
npm install -g @vscode/vsce
vsce package          # creates kimi-quota-tracker-0.2.1.vsix
code --install-extension kimi-quota-tracker-0.2.1.vsix
```

## What it shows

| Week              | Rate-window     |
| ----------------- | --------------- |
| 🟢 Kimi 37% \| 15% | under week plan |
| 🟡 Kimi 55% \| 30% | week plan       |
| 🔴 Kimi 80% \| 60% | over week plan  |
| ⚠️ Kimi: timeout   | API unreachable |
