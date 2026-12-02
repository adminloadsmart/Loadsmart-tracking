import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The stops each load trip's road route was planned for (and the loading point its approach leg
 * runs to). The shipper can pick another loading point until the truck reaches it, and another
 * unloading point until the truck reaches that (main: Edit load, PATCH /loads/:id/loading-point);
 * RoutePlanner compares these with the load's current points and plans again when they differ.
 * Null on created trips and on rows from before this migration.
 */
export class RouteStopPoints1759820000000 implements MigrationInterface {
  name = 'RouteStopPoints1759820000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE tracking.trip_routes ADD COLUMN IF NOT EXISTS loading_point_id uuid`,
    );
    await queryRunner.query(
      `ALTER TABLE tracking.trip_routes ADD COLUMN IF NOT EXISTS delivery_point_id uuid`,
    );
    await queryRunner.query(
      `ALTER TABLE tracking.trip_approach_routes ADD COLUMN IF NOT EXISTS loading_point_id uuid`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE tracking.trip_approach_routes DROP COLUMN IF EXISTS loading_point_id`,
    );
    await queryRunner.query(
      `ALTER TABLE tracking.trip_routes DROP COLUMN IF EXISTS delivery_point_id`,
    );
    await queryRunner.query(
      `ALTER TABLE tracking.trip_routes DROP COLUMN IF EXISTS loading_point_id`,
    );
  }
}
