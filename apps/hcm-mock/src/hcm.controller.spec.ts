import 'reflect-metadata';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from './app.module';

describe('HcmController (mock service)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
  });

  beforeEach(async () => {
    await request(app.getHttpServer()).post('/_mock/reset').expect(200);
    await request(app.getHttpServer())
      .post('/_mock/balances/E1/US')
      .send({ accruedDays: 10 })
      .expect(200);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('GET /hcm/v1/balances/:emp/:loc', () => {
    it('returns 200 with the current balance', async () => {
      const res = await request(app.getHttpServer())
        .get('/hcm/v1/balances/E1/US')
        .expect(200);
      expect(res.body.accruedDays).toBe(10);
      expect(res.body.employeeId).toBe('E1');
    });

    it('returns 404 when the balance is unknown', async () => {
      await request(app.getHttpServer()).get('/hcm/v1/balances/E_NOPE/US').expect(404);
    });
  });

  describe('POST /hcm/v1/balances/:emp/:loc/deduct', () => {
    it('returns 400 when Idempotency-Key header is missing', async () => {
      await request(app.getHttpServer())
        .post('/hcm/v1/balances/E1/US/deduct')
        .send({ days: 1 })
        .expect(400);
    });

    it('happy path — applies the deduct and returns the new balance', async () => {
      const res = await request(app.getHttpServer())
        .post('/hcm/v1/balances/E1/US/deduct')
        .set('Idempotency-Key', 'key-1')
        .send({ days: 3 })
        .expect(200);
      expect(res.body.accruedDays).toBe(7);
      expect(res.body.appliedDays).toBe(3);
      expect(res.body.idempotencyKey).toBe('key-1');
    });

    it('returns 409 when HCM-side balance is insufficient', async () => {
      await request(app.getHttpServer())
        .post('/hcm/v1/balances/E1/US/deduct')
        .set('Idempotency-Key', 'key-too-many')
        .send({ days: 99 })
        .expect(409);
    });

    it('returns 404 when balance row does not exist', async () => {
      await request(app.getHttpServer())
        .post('/hcm/v1/balances/E_NOPE/US/deduct')
        .set('Idempotency-Key', 'key-x')
        .send({ days: 1 })
        .expect(404);
    });

    it('idempotency replay — same key returns same response without re-applying', async () => {
      const first = await request(app.getHttpServer())
        .post('/hcm/v1/balances/E1/US/deduct')
        .set('Idempotency-Key', 'replay-key')
        .send({ days: 4 })
        .expect(200);
      expect(first.body.accruedDays).toBe(6);

      const second = await request(app.getHttpServer())
        .post('/hcm/v1/balances/E1/US/deduct')
        .set('Idempotency-Key', 'replay-key')
        .send({ days: 4 })
        .expect(200);
      expect(second.body.accruedDays).toBe(6);

      const balance = await request(app.getHttpServer())
        .get('/hcm/v1/balances/E1/US')
        .expect(200);
      expect(balance.body.accruedDays).toBe(6);
    });

    it('idempotency replay also replays errors (4xx)', async () => {
      const first = await request(app.getHttpServer())
        .post('/hcm/v1/balances/E1/US/deduct')
        .set('Idempotency-Key', 'err-replay')
        .send({ days: 99 })
        .expect(409);
      const replayed = await request(app.getHttpServer())
        .post('/hcm/v1/balances/E1/US/deduct')
        .set('Idempotency-Key', 'err-replay')
        .send({ days: 99 })
        .expect(409);
      expect(replayed.body.message ?? replayed.body).toEqual(first.body.message ?? first.body);
    });
  });

  describe('Fault injection — silent success', () => {
    it('returns 200 with unchanged balance and DOES NOT mutate state', async () => {
      await request(app.getHttpServer())
        .post('/_mock/fault/silent-success')
        .send({ count: 1 })
        .expect(200);

      const res = await request(app.getHttpServer())
        .post('/hcm/v1/balances/E1/US/deduct')
        .set('Idempotency-Key', 'silent-1')
        .send({ days: 5 })
        .expect(200);
      expect(res.body.accruedDays).toBe(10); // <-- unchanged

      const after = await request(app.getHttpServer()).get('/hcm/v1/balances/E1/US').expect(200);
      expect(after.body.accruedDays).toBe(10); // proves no mutation

      // Next deduct (no fault) should apply normally.
      const realDeduct = await request(app.getHttpServer())
        .post('/hcm/v1/balances/E1/US/deduct')
        .set('Idempotency-Key', 'silent-2-no-fault')
        .send({ days: 2 })
        .expect(200);
      expect(realDeduct.body.accruedDays).toBe(8);
    });
  });

  describe('Fault injection — http error', () => {
    it('returns the configured status code without applying', async () => {
      await request(app.getHttpServer())
        .post('/_mock/fault/http-error')
        .send({ count: 1, status: 503 })
        .expect(200);

      await request(app.getHttpServer())
        .post('/hcm/v1/balances/E1/US/deduct')
        .set('Idempotency-Key', 'fault-503')
        .send({ days: 1 })
        .expect(503);

      const after = await request(app.getHttpServer()).get('/hcm/v1/balances/E1/US').expect(200);
      expect(after.body.accruedDays).toBe(10);
    });
  });

  describe('Anniversary bonus', () => {
    it('adds days to existing balance', async () => {
      await request(app.getHttpServer())
        .post('/_mock/anniversary/E1')
        .send({ bonusDays: 5, locationId: 'US' })
        .expect(200);
      const res = await request(app.getHttpServer()).get('/hcm/v1/balances/E1/US').expect(200);
      expect(res.body.accruedDays).toBe(15);
    });

    it('creates a new balance row when one does not exist', async () => {
      await request(app.getHttpServer())
        .post('/_mock/anniversary/E_NEW')
        .send({ bonusDays: 5, locationId: 'US' })
        .expect(200);
      const res = await request(app.getHttpServer()).get('/hcm/v1/balances/E_NEW/US').expect(200);
      expect(res.body.accruedDays).toBe(5);
    });
  });
});
