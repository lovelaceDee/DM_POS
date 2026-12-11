import { describe, it, expect } from 'vitest';
import { hashPin, verifyPin, signToken, verifyToken, throttle } from './auth';

const who = { userId: 'u', tenantId: 't', role: 'cashier' as const, name: 'N' };

describe('PIN hashing', () => {
  it('verifies the right PIN and rejects wrong ones', () => {
    const h = hashPin('1234');
    expect(verifyPin('1234', h)).toBe(true);
    expect(verifyPin('1235', h)).toBe(false);
  });
  it('uses a fresh salt each time', () => { expect(hashPin('1234')).not.toBe(hashPin('1234')); });
  it('never accepts placeholder or malformed hashes', () => {
    expect(verifyPin('1234', 'x')).toBe(false);
    expect(verifyPin('1234', '')).toBe(false);
  });
});

describe('session tokens', () => {
  const now = 1_800_000_000_000;
  it('round-trips', () => { expect(verifyToken(signToken(who, now), now)?.userId).toBe('u'); });
  it('expires after 12 hours', () => {
    const t = signToken(who, now);
    expect(verifyToken(t, now + 11 * 3600_000)).not.toBeNull();
    expect(verifyToken(t, now + 13 * 3600_000)).toBeNull();
  });
  it('rejects tampering with the payload or the signature', () => {
    const [body, sig] = signToken(who, now).split('.');
    const forged = Buffer.from(JSON.stringify({ ...who, role: 'owner', exp: 9e9 })).toString('base64url');
    expect(verifyToken(`${forged}.${sig}`, now)).toBeNull();
    expect(verifyToken(`${body}.AAAA`, now)).toBeNull();
    expect(verifyToken('garbage', now)).toBeNull();
    expect(verifyToken(undefined, now)).toBeNull();
  });
  it('rejects tokens signed with a different secret', () => {
    expect(verifyToken(signToken(who, now, 'other-secret'), now)).toBeNull();
  });
});

describe('lockout', () => {
  it('locks after 5 failures and unlocks after 5 minutes', () => {
    const k = 'lock-test', now = 1_000_000;
    for (let i = 0; i < 4; i++) throttle.fail(k, now);
    expect(throttle.lockedMs(k, now)).toBe(0);
    throttle.fail(k, now);
    expect(throttle.lockedMs(k, now)).toBeGreaterThan(0);
    expect(throttle.lockedMs(k, now + 5 * 60_000 + 1)).toBe(0);
  });
});
