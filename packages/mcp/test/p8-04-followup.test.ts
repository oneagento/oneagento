import { describe, expect, it } from 'vitest';
import { waitText } from '../src/index.ts';

describe('MCP reply timeout wording (#91)', () => {
  it('says milliseconds under a second instead of "0s", and whole seconds above', () => {
    expect(waitText(300)).toBe('300 ms');
    expect(waitText(999)).toBe('999 ms');
    expect(waitText(1000)).toBe('1s');
    expect(waitText(120_000)).toBe('120s');
  });
});
