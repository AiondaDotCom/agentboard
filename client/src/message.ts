/**
 * Text for the owner. `text` is English and at the same time the key of its
 * translation in public/i18n.js, so the command line and the board can share it.
 */
export interface Message {
  readonly text: string;
  /** Lists hold words that are translated as well. Names and titles are plain values. */
  readonly values?: Readonly<Record<string, string | number | readonly string[]>>;
}

export const message = (text: string, values?: Message['values']): Message => (values === undefined ? { text } : { text, values });

/** Titles and names come from others. On one line they cannot look like a message of this program. */
export const oneLine = (text: string): string => text.replace(/[\n\v\f\r\u0085\u2028\u2029]+/g, ' ');

export function format({ text, values = {} }: Message): string {
  return text.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = values[name];
    if (value === undefined) return match;
    return oneLine(typeof value === 'string' || typeof value === 'number' ? String(value) : value.join(', '));
  });
}

/** An error the board can translate. */
export class MessageError extends Error {
  readonly messages: readonly Message[];

  constructor(...messages: readonly Message[]) {
    super(messages.map(format).join('\n'));
    this.name = 'MessageError';
    this.messages = messages;
  }
}
