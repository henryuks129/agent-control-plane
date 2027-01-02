# Use models from your own API keys

acp can use models from any service you have an API key for, as well as the
agents on your computer. Add a key once, and the service's models are ready
for questions, edits, sessions and routing.

| Service | `acp keys add` name | Key variable | Notes |
|---|---|---|---|
| NVIDIA NIM | `nvidia` | `NVIDIA_API_KEY` | |
| Cloudflare Workers AI | `cloudflare` | `CLOUDFLARE_API_TOKEN` | also asks for your account ID |
| xAI Grok | `xai` | `XAI_API_KEY` | |
| Moonshot Kimi | `moonshot` | `MOONSHOT_API_KEY` | |
| Z.ai GLM | `zai` | `ZAI_API_KEY` | no model-list route: acp uses the names in Z.ai's chat reference, and cannot check a key without a paid request |
| Google Gemini API | `gemini` | `GEMINI_API_KEY` | |
| OpenRouter | `openrouter` | `OPENROUTER_API_KEY` | |
| Kilo Gateway | `kilo` | `KILO_API_KEY` | |
| Ollama (local) | `ollama` | none | `ACP_OLLAMA_URL` if it is not at `http://127.0.0.1:11434/v1` |
| LM Studio (local) | `lmstudio` | none (`LM_API_TOKEN` if you turned on its key) | `ACP_LMSTUDIO_URL` if it is not at `http://127.0.0.1:1234/v1` |

Each address and route was read in the service's own documentation; the
links are in `src/keys/providers.ts`. Where a route acp uses is not shown
there (NVIDIA's and xAI's model lists, for example), that entry says so, and
the Settings page shows it.

## Add a key

```bash
acp keys add nvidia
```

acp asks for the key at a hidden prompt, saves it, and tests it straight
away. To pipe it in instead (from a password manager, say):

```bash
printf '%s\n' "$NVIDIA_API_KEY" | acp keys add nvidia
```

The key is never an argument, so it stays out of your shell history and the
process list. In the app, the same is under **Settings → Model API keys**.

Where the key goes:

- **macOS and Linux:** the system keychain (on Linux, through `secret-tool`).
- **Elsewhere, or with no keychain:** the `.env` file in the folder you ran
  acp from, but only if Git ignores it. The file is readable only by you.
- A key already set in your shell's environment is used as well. A saved key
  wins over it.

A key is never written to acp's database, logs, prompts, checkpoints or Git,
and the app never sends it back to the browser: it shows only where the key
is kept and, for a long key, its last four characters.

## See what you have

```bash
acp keys            # each service: key saved or not, and where
acp keys test       # check each saved key with its service
acp models          # every model, as service/model
acp models nvidia --refresh
```

Model lists are kept for a day. `--refresh` asks the services now.

## Use the models

Ask a question. acp sends it to the model itself, with acp's memory for the
files you name and the files themselves. Nothing is changed:

```bash
acp run api --model nvidia/meta/llama-4-maverick-17b-128e-instruct --files src/app.ts "What does this file do?"
```

Let a model change files. A model on its own only writes text; editing needs
tools, so acp runs it through OpenCode, in its own worktree, with nothing
merged until you approve:

```bash
acp run api --edit --model moonshot/kimi-k3 "Add tests for the login form"
```

Sessions and app threads use OpenCode with the model named
`acp-<service>/<model>`:

```bash
acp new opencode --model acp-moonshot/kimi-k3 "Fix the flaky test"
```

OpenCode gets the service's address in its settings and the key only in its
own environment, for that run.

### Routing

Add API-key models to `.acp/routing.json` with the agent `api`. The
`models` list there replaces the built-in one, so list a model for every
tier your tasks use, not only the new one. Medium tasks use the `standard`
tier (then `strong`); large ones use `strong` (then `standard`):

```json
{
  "models": [
    { "agent": "api", "model": "nvidia/meta/llama-4-maverick-17b-128e-instruct", "tier": "small" },
    { "agent": "claude", "model": "sonnet", "tier": "standard" },
    { "agent": "codex", "model": "gpt-6.1-sol", "tier": "standard" },
    { "agent": "claude", "model": "opus", "tier": "strong" },
    { "agent": "codex", "model": "gpt-6-astra", "tier": "strong" }
  ]
}
```

The built-in list is in `src/routing/tiers.ts`, if you want to copy it
and add to it.

A routing file comes with the project, so it may be someone else's. Until
you allow the project, routing skips every API-key model it lists, and
`acp run --why` says so. Allow it from the project's folder:

```bash
acp keys allow
```

The permission is kept in `~/.acp`, not in the project, and names the
folder by its real path: a copy of the folder is not allowed, and a link
counts as the folder it leads to. `acp keys deny` takes it back. A model you
name yourself with `--model` needs no permission.

Routing also skips a model whose key is not saved, and an edit when OpenCode is
not ready. `acp run --why "<request>"` shows the choice and what was passed
over.

## Remove a key

```bash
acp keys remove nvidia
```

This removes it from the keychain and `.env`. A key set in your shell stays
until you unset it; acp says so.
