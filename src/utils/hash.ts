import { createHash } from 'node:crypto';

/** SHA-256 of `content` in hex. Callers cut it to the length they need. */
export const sha256 = (content: string) => createHash('sha256').update(content).digest('hex');
