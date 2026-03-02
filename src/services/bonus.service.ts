import { Op } from 'sequelize';

import { BonusTransaction } from '../models/BonusTransaction';
import { sequelize } from '../db';

type AppError = Error & { status?: number };

function createAppError(message: string, status: number): AppError {
  const error = new Error(message) as AppError;
  error.status = status;
  return error;
}

export async function getUserBalance(userId: string): Promise<number> {
  const now = new Date();

  const transactions = await BonusTransaction.findAll({
    where: {
      user_id: userId,
    },
  });

  const accrualBalance = transactions
    .filter(
      (tx) =>
        tx.type === 'accrual' &&
        (tx.expires_at === null || tx.expires_at > now),
    )
    .reduce((sum, tx) => sum + tx.amount, 0);

  const spentTotal = transactions
    .filter((tx) => tx.type === 'spend')
    .reduce((sum, tx) => sum + tx.amount, 0);

  return accrualBalance - spentTotal;
}

export async function spendBonus(
  userId: string,
  amount: number,
  requestId: string,
): Promise<{ duplicated: boolean }> {
  const now = new Date();

  try {
    return await sequelize.transaction(async (transaction) => {
      const existing = await BonusTransaction.findOne({
        where: {
          user_id: userId,
          request_id: requestId,
          type: 'spend',
        },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });

      if (existing) {
        if (existing.amount === amount) {
          return { duplicated: true };
        }

        throw createAppError('Conflicting idempotent request', 409);
      }

      const transactions = await BonusTransaction.findAll({
        where: {
          user_id: userId,
        },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });

      const accrualBalance = transactions
        .filter(
          (tx) =>
            tx.type === 'accrual' &&
            (tx.expires_at === null || tx.expires_at > now),
        )
        .reduce((sum, tx) => sum + tx.amount, 0);

      const spentTotal = transactions
        .filter((tx) => tx.type === 'spend')
        .reduce((sum, tx) => sum + tx.amount, 0);

      const available = accrualBalance - spentTotal;

      if (available < amount) {
        throw createAppError('Not enough bonus', 400);
      }

      await BonusTransaction.create(
        {
          user_id: userId,
          type: 'spend',
          amount,
          expires_at: null,
          request_id: requestId,
        },
        { transaction },
      );

      return { duplicated: false };
    });
  } catch (error) {
    if ((error as any).name === 'SequelizeUniqueConstraintError') {
      const existing = await BonusTransaction.findOne({
        where: {
          user_id: userId,
          request_id: requestId,
          type: 'spend',
        },
      });

      if (existing) {
        if (existing.amount === amount) {
          return { duplicated: true };
        }

        throw createAppError('Conflicting idempotent request', 409);
      }
    }

    throw error;
  }
}
