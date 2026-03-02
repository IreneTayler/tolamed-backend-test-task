const request = require('supertest');

const app = require('../src/app').default;
const { sequelize } = require('../src/db');
const { User } = require('../src/models/User');
const { BonusTransaction } = require('../src/models/BonusTransaction');
const { bonusQueue, startExpireAccrualsWorker } = require('../src/queue');
const { redis } = require('../src/redis');

jest.setTimeout(20000);

async function resetDatabase() {
  await sequelize.query('TRUNCATE TABLE bonus_transactions RESTART IDENTITY CASCADE;');
  await sequelize.query('TRUNCATE TABLE users RESTART IDENTITY CASCADE;');
}

describe('Bonus logic integration', () => {
  beforeAll(async () => {
    await sequelize.authenticate();
  });

  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    try {
      const worker = startExpireAccrualsWorker();
      await worker.close();
    } catch (e) {
      // ignore
    }

    await bonusQueue.close();
    await redis.quit();
    await sequelize.close();
  });

  test('duplicate spend request with same requestId does not create second spend', async () => {
    const user = await User.create({ name: 'Idempotent User' });

    await BonusTransaction.create({
      user_id: user.id,
      type: 'accrual',
      amount: 100,
      expires_at: new Date(Date.now() + 60 * 60 * 1000),
    });

    const requestId = 'req-1';

    const first = await request(app)
      .post(`/users/${user.id}/spend`)
      .send({ amount: 50, requestId })
      .expect(200);

    expect(first.body).toEqual({ success: true, duplicated: false });

    const second = await request(app)
      .post(`/users/${user.id}/spend`)
      .send({ amount: 50, requestId })
      .expect(200);

    expect(second.body).toEqual({ success: true, duplicated: true });

    const spends = await BonusTransaction.findAll({
      where: { user_id: user.id, type: 'spend' },
    });

    expect(spends).toHaveLength(1);
    expect(spends[0].amount).toBe(50);
  });

  test('same requestId with different payload returns 409 and does not create extra spend', async () => {
    const user = await User.create({ name: 'Conflict User' });

    await BonusTransaction.create({
      user_id: user.id,
      type: 'accrual',
      amount: 200,
      expires_at: new Date(Date.now() + 60 * 60 * 1000),
    });

    const requestId = 'conflict-req';

    await request(app)
      .post(`/users/${user.id}/spend`)
      .send({ amount: 50, requestId })
      .expect(200);

    const conflict = await request(app)
      .post(`/users/${user.id}/spend`)
      .send({ amount: 60, requestId })
      .expect(409);

    expect(conflict.body.message).toBe('Conflicting idempotent request');

    const spends = await BonusTransaction.findAll({
      where: { user_id: user.id, type: 'spend' },
    });

    expect(spends).toHaveLength(1);
    expect(spends[0].amount).toBe(50);
  });

  test('expired accrual does not participate in balance', async () => {
    const user = await User.create({ name: 'Expiry User' });

    await BonusTransaction.bulkCreate([
      {
        user_id: user.id,
        type: 'accrual',
        amount: 100,
        expires_at: new Date(Date.now() - 60 * 60 * 1000),
      },
      {
        user_id: user.id,
        type: 'accrual',
        amount: 50,
        expires_at: new Date(Date.now() + 60 * 60 * 1000),
      },
    ]);

    const res = await request(app)
      .post(`/users/${user.id}/spend`)
      .send({ amount: 100, requestId: 'expiry-test' })
      .expect(400);

    expect(res.body.message).toBe('Not enough bonus');
  });

  test('concurrent spends do not lead to negative balance or overspend', async () => {
    const user = await User.create({ name: 'Concurrent User' });

    await BonusTransaction.create({
      user_id: user.id,
      type: 'accrual',
      amount: 100,
      expires_at: new Date(Date.now() + 60 * 60 * 1000),
    });

    const spendRequest = () =>
      request(app)
        .post(`/users/${user.id}/spend`)
        .send({ amount: 100, requestId: `concurrent-${Math.random()}` });

    const [r1, r2] = await Promise.allSettled([spendRequest(), spendRequest()]);

    const responses = [r1, r2].filter((r) => r.status === 'fulfilled').map((r) => r.value);

    expect(responses).toHaveLength(2);

    const successCount = responses.filter((res) => res.status === 200).length;
    const failCount = responses.filter((res) => res.status === 400).length;

    expect(successCount).toBe(1);
    expect(failCount).toBe(1);

    const spends = await BonusTransaction.findAll({
      where: { user_id: user.id, type: 'spend' },
    });

    expect(spends).toHaveLength(1);
    expect(spends[0].amount).toBe(100);
  });

  test('queue: repeated processing does not create duplicate spend for expired accruals', async () => {
    const user = await User.create({ name: 'Queue User' });

    const expiredAccrual = await BonusTransaction.create({
      user_id: user.id,
      type: 'accrual',
      amount: 80,
      expires_at: new Date(Date.now() - 60 * 60 * 1000),
    });

    startExpireAccrualsWorker();

    await bonusQueue.add(
      'expireAccruals',
      { createdAt: new Date().toISOString() },
      { jobId: 'expire-accruals' },
    );

    await bonusQueue.add(
      'expireAccruals',
      { createdAt: new Date().toISOString() },
      { jobId: 'expire-accruals' },
    );

    const requestId = `expire:${expiredAccrual.id}`;

    const deadline = Date.now() + 5000;
    let spendCount = 0;

    while (Date.now() < deadline) {
      const spends = await BonusTransaction.findAll({
        where: { user_id: user.id, type: 'spend', request_id: requestId },
      });

      spendCount = spends.length;

      if (spendCount === 1) {
        expect(spends[0].amount).toBe(80);
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    expect(spendCount).toBe(1);
  });
});

