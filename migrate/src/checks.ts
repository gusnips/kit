import type { Client } from "pg";
import { LOG_PREFIX } from "./lines.ts";
import type { Log } from "./runner.ts";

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
 * A table that keeps `service_role` out entirely, on purpose, goes in `except`, and the check says
 * nothing about it. Give its bare name as Postgres stores it, with no schema and no quotes
 * (`Audit Log`, not `public."Audit Log"`). Every other unreadable table in the schema is still
 * reported:
 *
 * ```ts
 * // Only SECURITY DEFINER functions read audit_log, so it grants nothing to service_role.
 * migrateCli({ dir, inspect: unreadableTablesCheck("public", { except: ["audit_log"] }) });
 * ```
 */
export function unreadableTablesCheck(
  schema = "public",
  options: { except?: readonly string[] } = {},
): (client: Client, log: Log) => Promise<void> {
  const except = options.except ?? [];
  return async (client, log) => {
    // Query pg_catalog directly instead of information_schema.role_table_grants: the view misses
    // column-level SELECT grants and hides grants when the session role is neither grantor nor
    // grantee. has_any_column_privilege succeeds on either a table-level SELECT grant or a
    // column-level SELECT grant on at least one non-dropped column. to_regrole returns NULL when
    // service_role does not exist, so a plain database warns rather than throwing. `except` is
    // filtered here rather than after the query, so the count, the first ten names and the owner
    // all describe the tables that are left.
    const { rows } = await client.query<{ tablename: string; quoted: string; tableowner: string }>(
      `SELECT c.relname AS tablename,
              pg_catalog.quote_ident(c.relname) AS quoted,
              pg_catalog.pg_get_userbyid(c.relowner) AS tableowner
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1
          AND c.relkind IN ('r', 'p')
          AND NOT (c.relname = ANY($2::text[]))
          AND NOT COALESCE(
            pg_catalog.has_any_column_privilege(
              pg_catalog.to_regrole('service_role'),
              c.oid,
              'SELECT'
            ),
            false
          )
        ORDER BY c.relname`,
      [schema, except],
    );
    if (rows.length === 0) return;

    const shown = rows.slice(0, 10).map((row) => row.tablename);
    const rest = rows.length - shown.length;
    const owner = rows[0]?.tableowner ?? "the creating role";
    // Name the reported tables, never ALL TABLES: that would also open the tables in `except` and
    // the ones that pass with column-level grants only, to anon too.
    const grantOn = rows.map((row) => `${schema}.${row.quoted}`).join(", ");
    const exceptHint =
      except.length > 0
        ? `Add it to the except list you pass to unreadableTablesCheck("${schema}") and this check will skip it.`
        : `Add it to except and this check will skip it: unreadableTablesCheck("${schema}", { except: ["<table>"] }).`;
    log.error(
      `${LOG_PREFIX} ⚠ ${String(rows.length)} table(s) in "${schema}" that service_role cannot read: ` +
        `${shown.join(", ")}${rest > 0 ? `, and ${String(rest)} more` : ""}.`,
    );
    log.error(
      `${LOG_PREFIX}   Every read of them fails with "permission denied for table", whatever their ` +
        `policies say.`,
    );
    log.error(
      `${LOG_PREFIX}   If one of them keeps service_role out on purpose, do not grant it. ${exceptHint}`,
    );
    log.error(`${LOG_PREFIX}   Otherwise, to fix it on this database:`);
    log.error(`${LOG_PREFIX}     GRANT ALL ON ${grantOn} TO anon, authenticated, service_role;`);
    log.error(
      `${LOG_PREFIX}     ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA ${schema} GRANT ALL ON TABLES TO anon, authenticated, service_role;`,
    );
  };
}
