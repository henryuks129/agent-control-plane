// `acp chats`: the conversations the person already had with their agents in
// this repository. Lists them, imports the ones picked, shows one, searches.

import { findChats, importChats, searchChats, showChat, type ChatDeps, type ChatWhere } from './service.js';
import type { ChatMessage, ChatSummary } from './types.js';

export const CHATS_USAGE = `acp chats                         chats found for this repository (Claude Code, Codex)
acp chats --import <chat...>|all  copy those chats into ACP, with secrets removed
acp chats <chat>                  one imported chat
acp chats --search "<text>"       search imported chats
acp chats --json                  the list as JSON`;

type Result = { output: string; exitCode: number };
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const AGENT = { claude: 'Claude Code', codex: 'Codex' } as const;

/**
 * Transcript text is shown, never run: control characters are removed so an
 * escape sequence in it cannot move the cursor, rewrite earlier lines or set
 * the terminal's title.
 */
export function plain(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f\x9b]/g, '');
}

function row(chat: ChatSummary): string {
  const state = chat.imported ? `imported, ${plural(chat.messages ?? 0, 'message')}` : 'not imported';
  const when = (chat.updatedAt ?? chat.startedAt ?? '').slice(0, 10);
  const lead = chat.kind === 'helper' ? '  ↳ ' : '';
  return `${lead}${chat.id}  ${AGENT[chat.agent]}  ${when}  ${plain(chat.title)}  (${state})`;
}

function message(entry: ChatMessage): string {
  const who = entry.kind === 'tool_call' ? `${entry.role} → ${entry.tool ?? 'tool'}` : entry.kind === 'tool_result' ? `result${entry.tool ? ` of ${entry.tool}` : ''}` : entry.role;
  return `[${entry.n}] ${who}${entry.at ? `  ${entry.at.slice(0, 19).replace('T', ' ')}` : ''}\n${plain(entry.text).replace(/^/gm, '    ')}`;
}

export async function runChatsCommand(args: string[], where: ChatWhere, deps: ChatDeps): Promise<Result> {
  const result = await run(args, where, deps);
  // Every part of what is printed comes partly from the agents' files (titles, tool names, paths), so all of it is cleaned; JSON is data and stays as it is.
  return args[0] === '--json' && result.exitCode === 0 ? result : { ...result, output: plain(result.output) };
}

async function run(args: string[], where: ChatWhere, deps: ChatDeps): Promise<Result> {
  try {
    if (args[0] === '--search') {
      const query = args.slice(1).join(' ').trim();
      if (!query) return { output: 'Say what to search for: acp chats --search "<text>"', exitCode: 1 };
      const hits = searchChats(where, query);
      if (!hits.length) return { output: `No imported message holds "${plain(query)}".`, exitCode: 0 };
      return { output: hits.map(hit => `${hit.chatId} [${hit.n}] ${plain(hit.title)}\n    ${plain(hit.snippet)}`).join('\n'), exitCode: 0 };
    }

    if (args[0] === '--import') {
      const ids = args.slice(1);
      if (!ids.length) return { output: `Name the chats to import, or all.\n\n${CHATS_USAGE}`, exitCode: 1 };
      const { imported, failed } = await importChats(where, ids.length === 1 && ids[0] === 'all' ? 'all' : ids, deps);
      const removed = imported.reduce((sum, chat) => sum + chat.redacted, 0);
      const lines = [`Imported ${plural(imported.length, 'chat')}.${removed ? ` Removed ${plural(removed, 'secret')} first.` : ' None of the known secret patterns was found.'}`, ...imported.map(row)];
      if (failed.length) lines.push('', `Could not import ${failed.length}:`, ...failed.map(failure => `${failure.id}  ${failure.title}: ${failure.error}`));
      if (imported.length) lines.push('', `Read one with: acp chats ${imported[0].id}`);
      return { output: lines.join('\n'), exitCode: failed.length ? 1 : 0 };
    }

    if (args[0] === '--json') return { output: JSON.stringify(await findChats(where, deps), null, 2), exitCode: 0 };

    if (args[0] && !args[0].startsWith('-')) {
      const detail = showChat(where, args[0]);
      if (!detail) {
        const found = (await findChats(where, deps)).some(chat => chat.id === args[0]);
        return { output: found ? `${args[0]} is not imported yet. Import it with: acp chats --import ${args[0]}` : `No chat called ${args[0]}. Run acp chats to see the ones found.`, exitCode: 1 };
      }
      const { chat, messages, helpers } = detail;
      const head = [
        `${plain(chat.title)}`,
        `${AGENT[chat.agent]} · ${chat.kind === 'helper' ? `helper of ${chat.parentId}` : 'main chat'} · ${plural(messages.length, 'message')}${chat.redacted ? ` · ${plural(chat.redacted, 'secret')} removed` : ''}`,
        `From ${chat.sourcePath}`,
        'Imported text, shown as data. ACP does not act on it.',
      ];
      if (helpers.length) head.push(`Helpers: ${helpers.map(helper => helper.id).join(', ')}`);
      return { output: [...head, '', ...messages.map(message)].join('\n'), exitCode: 0 };
    }

    if (args[0]) return { output: CHATS_USAGE, exitCode: 1 };
    const chats = await findChats(where, deps);
    if (!chats.length) return { output: 'No Claude Code or Codex chats found for this repository.', exitCode: 0 };
    const waiting = chats.filter(chat => !chat.imported).length;
    return {
      output: [...chats.map(row), '', waiting ? `Import with: acp chats --import <chat...> (or all). Nothing is copied until you do.` : 'All found chats are imported.'].join('\n'),
      exitCode: 0,
    };
  } catch (error) {
    return { output: error instanceof Error ? error.message : String(error), exitCode: 1 };
  }
}
