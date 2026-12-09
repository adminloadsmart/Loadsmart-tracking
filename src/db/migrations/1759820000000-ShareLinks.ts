import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * tracking.share_links: public tracking links (ROADMAP Phase 10). A staff user creates one for a
 * trip (a load or a created trip; both share one uuid id-space, so no foreign key) and anyone with
 * the link sees a reduced view of the trip without logging in. The token is the only credential.
 * A link stops working when revoked, or 24 h after the trip's tracking ends (computed on read).
 */
export class ShareLinks1759820000000 implements MigrationInterface {
  name = 'ShareLinks1759820000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE tracking.share_links (
        id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        token       text        NOT NULL UNIQUE,
        tenant_id   uuid        NOT NULL,
        trip_id     uuid        NOT NULL,
        created_by  uuid        NOT NULL,
        created_at  timestamptz NOT NULL DEFAULT now(),
        revoked_at  timestamptz,
        revoked_by  uuid
      )`);
    await queryRunner.query(
      `CREATE INDEX share_links_trip_idx ON tracking.share_links (trip_id, created_at DESC)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE tracking.share_links`);
  }
}
