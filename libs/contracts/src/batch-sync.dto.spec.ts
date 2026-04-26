import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { HcmBatchPayload } from './batch-sync.dto';

describe('HcmBatchPayload validation', () => {
  function validate(payload: unknown): string[] {
    const instance = plainToInstance(HcmBatchPayload, payload);
    const errors = validateSync(instance);
    return errors.flatMap((e) => collectMessages(e));
  }

  function collectMessages(err: { constraints?: Record<string, string>; children?: { constraints?: Record<string, string>; children?: unknown[] }[] }): string[] {
    const own = err.constraints ? Object.values(err.constraints) : [];
    const childMsgs = (err.children ?? []).flatMap((c) => collectMessages(c as never));
    return [...own, ...childMsgs];
  }

  it('accepts a valid payload with one balance entry', () => {
    const errors = validate({
      correlationId: 'batch_2026-04-25',
      generatedAt: '2026-04-25T00:00:00Z',
      balances: [{ employeeId: 'E001', locationId: 'US', accruedDays: 10 }],
    });
    expect(errors).toEqual([]);
  });

  it('accepts an empty balances array (HCM may push an empty corpus)', () => {
    const errors = validate({
      correlationId: 'batch_empty',
      generatedAt: '2026-04-25T00:00:00Z',
      balances: [],
    });
    expect(errors).toEqual([]);
  });

  it('rejects missing correlationId', () => {
    const errors = validate({
      generatedAt: '2026-04-25T00:00:00Z',
      balances: [],
    });
    expect(errors.some((m) => m.toLowerCase().includes('correlationid'))).toBe(true);
  });

  it('rejects non-ISO timestamp', () => {
    const errors = validate({
      correlationId: 'x',
      generatedAt: 'last tuesday',
      balances: [],
    });
    expect(errors.some((m) => m.toLowerCase().includes('iso'))).toBe(true);
  });

  it('rejects negative accruedDays in a balance entry', () => {
    const errors = validate({
      correlationId: 'x',
      generatedAt: '2026-04-25T00:00:00Z',
      balances: [{ employeeId: 'E001', locationId: 'US', accruedDays: -1 }],
    });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects non-integer accruedDays', () => {
    const errors = validate({
      correlationId: 'x',
      generatedAt: '2026-04-25T00:00:00Z',
      balances: [{ employeeId: 'E001', locationId: 'US', accruedDays: 1.5 }],
    });
    expect(errors.length).toBeGreaterThan(0);
  });
});
