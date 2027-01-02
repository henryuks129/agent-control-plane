/** One rule for the Send button and the Enter key, kept apart so it can be tested without a page. */
export function canSend({ text, sending, uploading, blocked, recording }: { text: string; sending: boolean; uploading: number; blocked: string | null | undefined; recording: boolean }): boolean {
  return Boolean(text.trim()) && !sending && uploading === 0 && !blocked && !recording;
}
