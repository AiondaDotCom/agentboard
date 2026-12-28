const PART = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * An address on the server. Ids, hashes and numbers can come from the server or from
 * an entry nobody has checked, and must not lead to another address: `../` or `?`.
 */
export function route(texts: TemplateStringsArray, ...values: readonly (string | number)[]): string {
  return texts.reduce((before, text, index) => {
    const value = values[index - 1];
    if (typeof value === 'string' ? !PART.test(value) : !Number.isSafeInteger(value)) throw new Error('This is not a valid id, so nothing was asked for');
    return `${before}${String(value)}${text}`;
  });
}
