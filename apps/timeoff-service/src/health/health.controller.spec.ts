import { HealthController } from './health.controller';

describe('HealthController', () => {
  it('returns ok with service identity and uptime', () => {
    const ctl = new HealthController();
    const res = ctl.check();
    expect(res.status).toBe('ok');
    expect(res.service).toBe('timeoff-service');
    expect(typeof res.uptime).toBe('number');
    expect(res.uptime).toBeGreaterThanOrEqual(0);
  });
});
