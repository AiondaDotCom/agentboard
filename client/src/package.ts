import own from '../package.json' with { type: 'json' };

export const VERSION = own.version;

/**
 * How to start this client on another computer. With the exact version: `npx` would
 * otherwise run whatever was published last, and that program gets the keys.
 */
export const START = `npx -y ${own.name}@${VERSION}`;
