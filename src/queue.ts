import { Queue, Worker } from 'bullmq';
import { Op } from 'sequelize';

import { redis } from './redis';
import { sequelize } from './db';
import { BonusTransaction } from './models/BonusTransaction';

const queueConnection = redis.duplicate();

export const bonusQueue = new Queue('bonusQueue', {
  // Cast to any to avoid type incompatibility between bullmq's bundled ioredis types
  // and the top-level ioredis version used by the app.
  connection: queueConnection as any,
});

let expireAccrualsWorker: Worker | null = null;

export function startExpireAccrualsWorker(): Worker {
  if (expireAccrualsWorker) {
    return expireAccrualsWorker;
  }

  expireAccrualsWorker = new Worker(
    'bonusQueue',
    async (job) => {
      if (job.name !== 'expireAccruals') {
        return;
      }

      console.log(`[worker] expireAccruals started, jobId=${job.id}`);

      const now = new Date();

      await sequelize.transaction(async (transaction) => {
        const expiredAccruals = await BonusTransaction.findAll({
          where: {
            type: 'accrual',
            expires_at: {
              [Op.lt]: now,
            },
          },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });

        for (const accrual of expiredAccruals) {
          const requestId = `expire:${accrual.id}`;

          try {
            await BonusTransaction.create(
              {
                user_id: accrual.user_id,
                type: 'spend',
                amount: accrual.amount,
                expires_at: null,
                request_id: requestId,
              },
              { transaction },
            );
          } catch (error) {
            if ((error as any).name === 'SequelizeUniqueConstraintError') {
              continue;
            }

            throw error;
          }
        }
      });
    },
    {
      // Same cast reason as for bonusQueue above.
      connection: redis.duplicate() as any,
    },
  );

  expireAccrualsWorker.on('failed', (job, err) => {
    console.error(`[worker] failed, jobId=${job?.id}`, err);
  });

  return expireAccrualsWorker;
}
