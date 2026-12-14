/** The shell's code for a command ended by Ctrl-C. */
export const STOPPED_EXIT_CODE = 130;

/**
 * Ctrl-C (or Ctrl-D) at a question. Never an answer: a default taken in its place would go ahead
 * for someone who is backing out.
 */
export class PromptStopped extends Error {
  constructor() {
    super('Stopped.');
    this.name = 'PromptStopped';
  }
}

/** What a command prints and returns when a question was stopped. */
export function reportStopped(): void {
  console.error('\nStopped. Nothing more was written; run the same command again to finish.');
  process.exitCode = STOPPED_EXIT_CODE;
}
