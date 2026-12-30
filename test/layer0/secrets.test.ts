import { describe, expect, it } from 'vitest';
import { detectSecrets } from '../../src/layer0/secrets.js';

describe('detectSecrets', () => {
  it.each([
    ['openai_key', 'sk-' + 'a1B2'.repeat(12)],
    ['openai_key', 'sk-proj-' + 'a1B2_-'.repeat(8)],
    ['openrouter_key', 'sk-or-v1-' + 'a1b2'.repeat(16)],
    ['anthropic_key', 'sk-ant-api03-' + 'a1B2'.repeat(12)],
    ['github_token', 'ghr_' + 'a1B2'.repeat(9)],
    ['slack_token', 'xoxb-1234567890-' + 'aB3d'.repeat(6)],
    ['bearer_token', 'Authorization: Bearer ' + 'a1B2'.repeat(8)],
    ['private_key', '-----BEGIN ENCRYPTED PRIVATE KEY-----'],
    ['private_key', '-----BEGIN PGP PRIVATE KEY BLOCK-----'],
  ])('finds %s', (type, value) => {
    expect(detectSecrets('Use ' + value)).toMatchObject({ detected: true, type });
    expect(detectSecrets({ note: value })).toMatchObject({ detected: true, type });
  });

  it('leaves writing about keys alone', () => {
    for (const text of ['Send Bearer tokens in the header.', 'The Bearer authentication-scheme is common.', 'Install sk-learn-contrib.']) {
      expect(detectSecrets(text)).toEqual({ detected: false });
    }
  });
});
