import { randomBytes } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import { CryptoService } from './crypto.service.js';

describe('CryptoService', () => {
  const make = (key: string) =>
    new CryptoService({ getOrThrow: () => key } as unknown as ConfigService);
  const key = randomBytes(32).toString('base64');

  it('round-trips a secret', () => {
    const crypto = make(key);
    expect(crypto.decrypt(crypto.encrypt('s3cret pässword'))).toBe(
      's3cret pässword',
    );
  });

  it('uses a fresh IV for every encryption', () => {
    const crypto = make(key);
    expect(crypto.encrypt('same')).not.toBe(crypto.encrypt('same'));
  });

  it('rejects tampered ciphertext', () => {
    const crypto = make(key);
    const buf = Buffer.from(crypto.encrypt('secret'), 'base64');
    buf[buf.length - 1] ^= 1;
    expect(() => crypto.decrypt(buf.toString('base64'))).toThrow();
  });

  it('rejects a key of the wrong length', () => {
    expect(() => make(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
  });
});
