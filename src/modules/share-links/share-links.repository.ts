import { DataSource } from 'typeorm';
import { returningRows } from '../../db/returning';
import type { TenantScope } from '../../shared/auth/staff-token';

export interface ShareLinkRow {
  id: string;
  token: string;
  tenant_id: string;
  trip_id: string;
  created_by: string;
  created_at: Date;
  revoked_at: Date | null;
  revoked_by: string | null;
}

const COLUMNS = 'id, token, tenant_id, trip_id, created_by, created_at, revoked_at, revoked_by';

/** $n placeholder + param for a tenant filter; all-tenant scopes add no filter. */
function scopeFilter(scope: TenantScope, params: unknown[]): string {
  if ('allTenants' in scope) return '';
  params.push(scope.tenantId);
  return ` AND tenant_id = $${params.length}`;
}

/** tracking.share_links — public tracking link tokens (raw SQL, like the other tracking tables). */
export class ShareLinksRepository {
  constructor(private readonly dataSource: DataSource) {}

  async create(input: {
    token: string;
    tenantId: string;
    tripId: string;
    createdBy: string;
  }): Promise<ShareLinkRow> {
    const [row] = await this.dataSource.query(
      `INSERT INTO tracking.share_links (token, tenant_id, trip_id, created_by)
       VALUES ($1, $2, $3, $4)
       RETURNING ${COLUMNS}`,
      [input.token, input.tenantId, input.tripId, input.createdBy],
    );
    return row as ShareLinkRow;
  }

  /** The link behind a token, unless it was revoked. */
  async findActiveByToken(token: string): Promise<ShareLinkRow | null> {
    const rows: ShareLinkRow[] = await this.dataSource.query(
      `SELECT ${COLUMNS} FROM tracking.share_links WHERE token = $1 AND revoked_at IS NULL`,
      [token],
    );
    return rows[0] ?? null;
  }

  /** A trip's links in scope, newest first (revoked ones included, for the share popover). */
  async listForTrip(scope: TenantScope, tripId: string): Promise<ShareLinkRow[]> {
    const params: unknown[] = [tripId];
    const filter = scopeFilter(scope, params);
    return this.dataSource.query(
      `SELECT ${COLUMNS} FROM tracking.share_links
        WHERE trip_id = $1${filter}
        ORDER BY created_at DESC`,
      params,
    );
  }

  /** Revokes a link in scope; null when there is no such link (or it is out of scope). */
  async revoke(scope: TenantScope, id: string, userId: string): Promise<ShareLinkRow | null> {
    const params: unknown[] = [id, userId];
    const filter = scopeFilter(scope, params);
    const rows = returningRows<ShareLinkRow>(
      await this.dataSource.query(
        `UPDATE tracking.share_links
          SET revoked_at = COALESCE(revoked_at, now()),
              revoked_by = COALESCE(revoked_by, $2)
        WHERE id = $1${filter}
        RETURNING ${COLUMNS}`,
        params,
      ),
    );
    return rows[0] ?? null;
  }
}
