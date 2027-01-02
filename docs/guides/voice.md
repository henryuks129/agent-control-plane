# Talk to acp

Click the microphone in the message box, talk, and click it again. acp turns
what you said into text at the cursor. Read it, change it if you like, then
send it yourself. acp never sends it for you.

| To | Do |
|---|---|
| Start or stop | Click the microphone |
| Throw the recording away | Press Escape, or Cancel |
| Change how long a silence ends listening | Settings → Voice (70 seconds unless you change it) |

After a long silence acp turns the microphone off and asks "Were you still
talking? Continue?". What you said so far is kept until you answer. One
recording can be up to 5 minutes.

## Set it up

Voice needs two things on the computer that runs acp. acp does not install or
download either one for you.

### 1. The speech program

acp uses [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (MIT licence),
version 1.6 or newer.

- Mac with Apple silicon: `brew install whisper.cpp`
- Mac with an Intel processor: build it as shown below. Homebrew has no
  ready-made package for these Macs and would compile many large tools first.
- Linux and Windows: build it or take a release from its page, and put
  `whisper-cli` on your `PATH`. Restart acp afterwards.

To build it on a Mac you need Apple's command line tools
(`xcode-select --install`) and [CMake](https://cmake.org/download/). It takes a
few minutes, and the result is one file of about 3 MB:

```bash
git clone --depth 1 --branch v1.9.6 https://github.com/ggml-org/whisper.cpp
cd whisper.cpp
cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_METAL=OFF
cmake --build build --target whisper-cli -j 3
mkdir -p ~/.local/bin && cp build/bin/whisper-cli ~/.local/bin/
```

If `~/.local/bin` is not on your `PATH`, set `ACP_WHISPER_BIN` to the full path
of the file.

### 2. A speech model

Pick one. Larger models make fewer mistakes, and need more memory and time.

| Model | Download | Memory | Good for |
|---|---|---|---|
| `base.en` | 142 MiB | about 390 MB | English on an old or small computer |
| `small.en` | 466 MiB | about 850 MB | English on most computers. **Start here** |
| `small` | 466 MiB | about 850 MB | Other languages, or a mix |
| `large-v3-turbo-q5_0` | 547 MiB | not published | Every language, on a Mac with Apple silicon or a computer with a strong graphics card. Slow without one |

They come from <https://huggingface.co/ggerganov/whisper.cpp>. Put the file in
`~/.acp/models/` and keep its name:

```bash
mkdir -p ~/.acp/models
curl -fL -o ~/.acp/models/ggml-small.en.bin.part https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en.bin \
  && mv ~/.acp/models/ggml-small.en.bin.part ~/.acp/models/ggml-small.en.bin
```

The `.part` name keeps acp from using the file before it is complete. If you
download it another way, move it into the folder when it is done.

There is no need to restart acp. With several models in the folder, acp uses
the most recently modified one. A moved file keeps its old date; run `touch`
on it to choose it.

### Settings for unusual setups

Set these in the environment or in `.env`, then restart acp.

| Setting | What it does |
|---|---|
| `ACP_WHISPER_BIN` | Full path of the speech program, when it is not on `PATH` |
| `ACP_WHISPER_MODEL` | Full path of the model to use, instead of choosing from the folder |

## What happens to your voice

- The recording goes from your browser to acp, and from acp to the speech
  program on the same computer. Nothing is sent anywhere else.
- If you open acp on another computer, such as your own server, the recording
  goes to that computer, because that is where acp runs.
- The recording is held in memory only. It is never written to a file or a
  log, so nothing is left behind, even after a crash. If turning it into text
  fails, the page keeps it so you can try again, until you close the message,
  record again, choose another project or leave the page.
- To spell names right, acp gives the speech program a short list of unusual
  words from the project's memory (`.acp/knowledge.md` and `.acp/rules/`).
  Words come only from plain sentences. Code, tables, settings such as
  `name=value`, addresses and paths are left out, and so is every section that
  mentions passwords, keys, tokens or sign-in, with the sections below it. No
  filter knows every secret, so keep them out of project memory. The list is
  passed in a temporary file only your account can read, deleted when the
  speech program ends.

## When it does not work

| acp says | Do this |
|---|---|
| Voice needs a secure page | Browsers allow the microphone only on `https` and on `localhost`. Open acp at `http://localhost:4317` on the computer it runs on, or put it behind `https` |
| The microphone is blocked | Allow it for the page in the browser. On a Mac, also allow the browser, or acp's desktop app, under System Settings → Privacy & Security → Microphone |
| No microphone was found | Connect one, then try again |
| acp did not hear anything | Check that the right microphone is chosen and not muted |
| acp heard you, but got no words back | Click Try again; acp still has the recording. If it keeps happening, talk closer to the microphone, or use a larger model |
| The speech program could not open the model | The download is incomplete or damaged. Download it again |
| It took too long | Record a shorter part, or use a smaller model |

The Docker image does not include the speech program, so voice is off there.
