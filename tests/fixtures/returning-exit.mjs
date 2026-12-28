// As in the desktop app's main process: process.exit returns instead of
// stopping the script. Each call is reported on standard error.
process.exit = code => { process.stderr.write(`EXIT ${code ?? 0}\n`); };
