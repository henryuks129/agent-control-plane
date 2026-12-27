// What the message box says, and what closes its menus.

/**
 * The hint inside an empty message box in a thread. It must not name the
 * agent: password extensions read "Claude Code" as a field for a login code
 * and cover the box with a pop-up. The agent's name is on its button below.
 */
export const messagePlaceholder = (waits: boolean) => (waits ? 'Add to the queue…' : 'Ask for a follow-up…');

/** Only the open menu itself and the buttons that open menus keep it open. */
export const keepsMenuOpen = (target: Element | null) => Boolean(target?.closest('.popover, [data-menu-button]'));
