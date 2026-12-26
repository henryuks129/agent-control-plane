# Use free models with ACP

ACP is free and open source. You can run it entirely on free models, or let
one paid agent (Claude Code or Codex) plan while free models do the work.

Free lineups change often. The model names below are examples from November
2026. Always check the live list (the step says where).

## Pick a path

| Path | Cost | Good for | Tools and sub-agents |
|---|---|---|---|
| **OpenCode Zen free models** | Free, rate-limited | Everyday coding tasks | Yes, from OpenCode |
| **NVIDIA (build.nvidia.com)** | Free trial credits, about 40 requests a minute | Reasoning and large models, such as Nemotron | Yes, when run through OpenCode |
| **Ollama (local)** | Free, runs on your Mac | Private work, tests, small edits | Yes, when run through OpenCode |

A model on its own only writes text. To edit files and run commands, it needs a
harness. OpenCode is that harness for free models, so we recommend running all
three paths through OpenCode.

## 1. Install OpenCode

```bash
npm install -g opencode-ai
```

Check it works:

```bash
opencode --version
```

## 2. OpenCode Zen free models

1. Run `opencode` in any project.
2. Type `/connect`, choose **OpenCode Zen**, and sign in at opencode.ai to get
   a key.
3. Type `/models`. Models marked **Free** cost nothing. Examples seen in late
   2026: Nemotron 3 Super Free, MiMo-V2.5 Free, Big Pickle.

Free models have per-IP limits. If one is rate-limited, pick another.

## 3. NVIDIA models

1. Sign in at [build.nvidia.com](https://build.nvidia.com), open a model (for
   example a Nemotron model) and choose **Get API Key**. Keys start with
   `nvapi-`.
2. Add NVIDIA to OpenCode with `/connect` and paste the key. ACP has no
   model client of its own: OpenCode makes the calls.

The free tier is a trial for development, not production use. Check your
credits and limits on build.nvidia.com.

## 4. Local models with Ollama

```bash
brew install ollama
```

```bash
ollama serve
```

```bash
ollama pull llama3.1
```

Choose a model that fits your computer's memory. Models whose names end in
`cloud` run on Ollama's servers, not on your computer, so ACP does not call
them local or free.

Then tell OpenCode about it. Open **Agents** in the ACP app: under **Local
models** it shows the settings for the models you have, ready to add to
`~/.config/opencode/opencode.json`. They look like this:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "ollama": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Ollama",
      "options": { "baseURL": "http://localhost:11434/v1" },
      "models": { "llama3.1:latest": {} }
    }
  }
}
```

ACP only asks Ollama which models it has. It does not start Ollama, download a
model or change your settings.

## 5. Use them in ACP

In the app, choose OpenCode in the message box, then open the model list beside
it. Models are grouped as **On this computer**, **Free** and **Other models**,
and you can search them. In the terminal:

```bash
acp agents
```

```bash
acp new opencode --model ollama/llama3.1:latest "Explain this project"
```

## Privacy

- OpenCode Zen and NVIDIA free tiers may log prompts. Read each provider's
  terms before sending private code.
- DeepSeek's API processes data in China.
- Ollama keeps everything local.
