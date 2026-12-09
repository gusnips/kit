import type { Client } from "pg";
import { LOG_PREFIX } from "./lines.ts";
import type { Log } from "./runner.ts";

/** The roles Supabase's API connects as. */
const API_ROLES = ["anon", "authenticated", "service_role"];

interface UnreadableTable {
  name: string;
  /** Schema-qualified and quoted, ready to paste into a GRANT. */
  qualified: string;
  /** Quoted, ready to paste into ALTER DEFAULT PRIVILEGES. */
  owner: string;
  schema_ident: string;
  /** The table's grants, or a live column's, name at least one API role. */
  grants_api: boolean;
  /** The owner's default privileges for new tables in this schema name at least one API role. */
  defaults_grant_api: boolean;
}

/**
 * An `inspect` hook for Supabase: warn about tables in `schema` that `service_role` cannot read.
 *
 * ```ts
 * migrateCli({ dir, inspect: unreadableTablesCheck("public") });
 * ```
 *
 * A policy filters rows; a GRANT is what gives access at all. A migration that creates a table and
 * its policies but no grant works wherever the creating role's default privileges cover the API
 * roles, and fails everywhere else with `permission denied for table <x>`, often months later.
 * One staging database carried 25 such tables because its `pg_default_acl` was empty while every
 * table belonged to `supabase_admin`. It warns and never fails the run: it reports the state of
 * the database, not a fault in the migration.
 *
 * Uses `has_any_column_privilege`, so tables that revoke table-level access on purpose and grant
 * column-level `SELECT` (for example, to keep sensitive columns behind an RPC) pass too.
 *
 * A table closed on purpose is skipped where the catalog can show it. Postgres leaves `relacl`
 * NULL until a default privilege, a GRANT or a REVOKE writes it. When the owner's default
 * privileges grant an API role, every table it creates starts with that role in its ACL, so a
 * written ACL that names none of them, on the table or a live column, means somebody took them
 * away. Without such defaults the same ACL proves nothing: a REVOKE from anon and authenticated
 * alone, or a GRANT to some other role, writes it too and leaves service_role locked out, which is
 * the failure this check is for. So on that database every such table stays flagged, closed or
 * not.
 *
 * Two cases the catalog cannot tell apart. A table created before the owner's defaults named the
 * API roles, then given a GRANT or REVOKE that names none of them, is skipped as if closed. And
 * pg_dump writes no privileges for a table only its owner can use, so a closed table restored from
 * a dump comes back looking untouched and is flagged again until a later migration repeats its
 * REVOKE.
 */
export function unreadableTablesCheck(
  schema = "public",
): (client: Client, log: Log) => Promise<void> {
  return async (client, log) => {
    // Query pg_catalog directly instead of information_schema.role_table_grants: the view misses
    // column-level SELECT grants and hides grants when the session role is neither grantor nor
    // grantee. has_any_column_privilege succeeds on either a table-level SELECT grant or a
    // column-level SELECT grant on at least one non-dropped column. to_regrole returns NULL when
    // service_role does not exist, so a plain database warns rather than throwing.
    const { rows } = await client.query<UnreadableTable>(
      `WITH api AS (
         SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = ANY ($2::text[])
       )
       SELECT c.relname AS name,
              pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(c.relname) AS qualified,
              pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(c.relowner)) AS owner,
              pg_catalog.quote_ident(n.nspname) AS schema_ident,
              acl.grants_api,
              defaults.grant_api AS defaults_grant_api
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL (
          SELECT EXISTS (
                   SELECT 1 FROM pg_catalog.aclexplode(c.relacl) g
                    WHERE g.grantee IN (SELECT oid FROM api)
                 )
                 OR EXISTS (
                   SELECT 1
                     FROM pg_catalog.pg_attribute a
                    CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) g
                    WHERE a.attrelid = c.oid
                      AND NOT a.attisdropped
                      AND g.grantee IN (SELECT oid FROM api)
                 ) AS grants_api
        ) acl
        CROSS JOIN LATERAL (
          SELECT COALESCE(
                   pg_catalog.bool_or(EXISTS (
                     SELECT 1 FROM pg_catalog.aclexplode(d.defaclacl) g
                      WHERE g.grantee IN (SELECT oid FROM api)
                   )),
                   false
                 ) AS grant_api
            FROM pg_catalog.pg_default_acl d
           WHERE d.defaclrole = c.relowner
             AND d.defaclobjtype = 'r'
             AND d.defaclnamespace IN (0, n.oid)
        ) defaults
        WHERE n.nspname = $1
          AND c.relkind IN ('r', 'p')
          AND NOT COALESCE(
            pg_catalog.has_any_column_privilege(
              pg_catalog.to_regrole('service_role'),
              c.oid,
              'SELECT'
            ),
            false
          )
          AND NOT (c.relacl IS NOT NULL AND NOT acl.grants_api AND defaults.grant_api)
        ORDER BY c.relname`,
      [schema, API_ROLES],
    );
    if (rows.length === 0) return;

    const roles = API_ROLES.join(", ");
    const shown = rows.slice(0, 10).map((row) => row.name);
    const rest = rows.length - shown.length;
    log.error(
      `${LOG_PREFIX} ⚠ ${String(rows.length)} table(s) in "${schema}" that service_role cannot read: ` +
        `${shown.join(", ")}${rest > 0 ? `, and ${String(rest)} more` : ""}.`,
    );
    log.error(
      `${LOG_PREFIX}   Every read of them fails with "permission denied for table", whatever their ` +
        `policies say.`,
    );

    const ungranted = rows.filter((row) => !row.grants_api);
    if (ungranted.length > 0) {
      log.error(
        `${LOG_PREFIX}   No API role has a grant on these. To give them what Supabase gives a new table:`,
      );
      log.error(
        `${LOG_PREFIX}     GRANT ALL ON TABLE ${ungranted.map((row) => row.qualified).join(", ")} TO ${roles};`,
      );
      const owners = new Set(
        ungranted.filter((row) => !row.defaults_grant_api).map((row) => row.owner),
      );
      const schemaIdent = rows[0]?.schema_ident ?? schema;
      for (const owner of owners) {
        log.error(
          `${LOG_PREFIX}   So that tables the role ${owner} creates from now on get them too:`,
        );
        log.error(
          `${LOG_PREFIX}     ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA ${schemaIdent} GRANT ALL ON TABLES TO ${roles};`,
        );
      }
    }

    const partlyGranted = rows.filter((row) => row.grants_api);
    if (partlyGranted.length > 0) {
      log.error(
        `${LOG_PREFIX}   These grant some access to an API role, but service_role still cannot read them. To let it:`,
      );
      log.error(
        `${LOG_PREFIX}     GRANT SELECT ON TABLE ${partlyGranted.map((row) => row.qualified).join(", ")} TO service_role;`,
      );
    }

    log.error(
      `${LOG_PREFIX}   To keep a table closed on purpose, revoke it from all three roles. This check ` +
        `skips it only if the owner's default privileges grant those roles; without them it cannot ` +
        `tell a closed table from a forgotten one:`,
    );
    log.error(`${LOG_PREFIX}     REVOKE ALL ON TABLE <table> FROM ${roles};`);
  };
}
