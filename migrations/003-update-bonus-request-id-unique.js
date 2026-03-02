'use strict';

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
          FROM pg_indexes
          WHERE schemaname = current_schema()
            AND indexname = 'bonus_transactions_request_id_uq'
        ) THEN
          DROP INDEX bonus_transactions_request_id_uq;
        END IF;
      END
      $$;
    `);

    await queryInterface.sequelize.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS bonus_transactions_user_request_id_uq
      ON bonus_transactions (user_id, request_id)
      WHERE request_id IS NOT NULL;
    `);
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1
          FROM pg_indexes
          WHERE schemaname = current_schema()
            AND indexname = 'bonus_transactions_user_request_id_uq'
        ) THEN
          DROP INDEX bonus_transactions_user_request_id_uq;
        END IF;
      END
      $$;
    `);

    await queryInterface.sequelize.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS bonus_transactions_request_id_uq
      ON bonus_transactions (request_id);
    `);
  },
};

