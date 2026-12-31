//! Single-statement SQL for developer tables. Bind all data through parameters.
use std::collections::BTreeMap;

use rusqlite::{
    params_from_iter,
    types::{ToSqlOutput, ValueRef},
    Batch, Connection, Statement, ToSql, Transaction,
};
use serde::{Deserialize, Serialize};

use super::{DbHandle, ReadOnlyDb};
use crate::LocusError;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum SqlValue {
    Null,
    Integer(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

impl ToSql for SqlValue {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(ToSqlOutput::Borrowed(match self {
            Self::Null => ValueRef::Null,
            Self::Integer(v) => ValueRef::Integer(*v),
            Self::Real(v) => ValueRef::Real(*v),
            Self::Text(v) => ValueRef::Text(v.as_bytes()),
            Self::Blob(v) => ValueRef::Blob(v),
        }))
    }
}

impl TryFrom<ValueRef<'_>> for SqlValue {
    type Error = LocusError;

    fn try_from(value: ValueRef<'_>) -> Result<Self, Self::Error> {
        Ok(match value {
            ValueRef::Null => Self::Null,
            ValueRef::Integer(v) => Self::Integer(v),
            ValueRef::Real(v) => Self::Real(v),
            ValueRef::Text(v) => Self::Text(
                std::str::from_utf8(v)
                    .map_err(|_| LocusError::SqlError("invalid UTF-8 in SQL text".into()))?
                    .to_owned(),
            ),
            ValueRef::Blob(v) => Self::Blob(v.to_vec()),
        })
    }
}

pub type SqlRow = BTreeMap<String, SqlValue>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub changes: u64,
    pub last_insert_rowid: i64,
}

// Skip leading SQLite comments and empty statements before checking control keywords.
fn skip_trivia(mut sql: &str) -> &str {
    loop {
        sql = sql
            .trim_start_matches(|c: char| c.is_ascii_whitespace() || matches!(c, ';' | '\u{feff}'));
        if let Some(comment) = sql.strip_prefix("--") {
            sql = comment.split_once('\n').map_or("", |(_, rest)| rest);
        } else if let Some(comment) = sql.strip_prefix("/*") {
            sql = comment.split_once("*/").map_or("", |(_, rest)| rest);
        } else {
            return sql;
        }
    }
}

fn take_keyword(sql: &str) -> (&str, &str) {
    let sql = skip_trivia(sql);
    let end = sql
        .find(|c: char| !c.is_ascii_alphabetic())
        .unwrap_or(sql.len());
    sql.split_at(end)
}

// EXPLAIN still performs prepare-time actions of the underlying statement.
fn underlying_keyword(sql: &str) -> &str {
    let (first, rest) = take_keyword(sql);
    if !first.eq_ignore_ascii_case("EXPLAIN") {
        return first;
    }
    let (next, rest) = take_keyword(rest);
    if next.eq_ignore_ascii_case("QUERY") {
        let (plan, rest) = take_keyword(rest);
        if plan.eq_ignore_ascii_case("PLAN") {
            return take_keyword(rest).0;
        }
    }
    next
}

fn prepare<'a>(conn: &'a Connection, sql: &str) -> Result<Statement<'a>, LocusError> {
    // Some PRAGMAs take effect during prepare. Check boundaries before preparing
    // even the first statement. SQLite understands quoted semicolons and triggers.
    let sql = skip_trivia(sql);
    for (pos, _) in sql.match_indices(';') {
        let (prefix, tail) = sql.split_at(pos + 1);
        if skip_trivia(tail).is_empty() {
            break;
        }
        let prefix = std::ffi::CString::new(prefix)
            .map_err(|_| LocusError::SqlError("NUL in SQL statement".into()))?;
        // SAFETY: prefix is a live NUL-terminated string for the duration of the call.
        if unsafe { rusqlite::ffi::sqlite3_complete(prefix.as_ptr()) } != 0 {
            return Err(LocusError::SqlError(
                "expected a single SQL statement".into(),
            ));
        }
    }
    Batch::new(conn, sql)
        .next()?
        .ok_or_else(|| LocusError::SqlError("expected a SQL statement".into()))
}

/// Use SQLite's direct-write classification, excluding PRAGMAs that can act during preparation.
pub fn is_read_only_statement(conn: &Connection, sql: &str) -> Result<bool, LocusError> {
    if underlying_keyword(sql).eq_ignore_ascii_case("PRAGMA") {
        return Ok(false);
    }
    Ok(prepare(conn, sql)?.readonly())
}

fn collect_rows(mut stmt: Statement<'_>, params: &[SqlValue]) -> Result<Vec<SqlRow>, LocusError> {
    let mut rows = stmt.query(params_from_iter(params))?;
    let mut result = Vec::new();
    while let Some(row) = rows.next()? {
        let mut values = SqlRow::new();
        for (i, name) in row.as_ref().column_names().into_iter().enumerate() {
            values.insert(name.to_owned(), SqlValue::try_from(row.get_ref(i)?)?);
        }
        result.push(values);
    }
    Ok(result)
}

/// Run a parameterized query, including writes with RETURNING on writable connections.
pub fn sql_query(
    conn: &Connection,
    sql: &str,
    params: &[SqlValue],
) -> Result<Vec<SqlRow>, LocusError> {
    collect_rows(prepare(conn, sql)?, params)
}

/// Execute a statement without result columns. The row ID is connection-scoped.
pub fn sql_exec(
    conn: &Connection,
    sql: &str,
    params: &[SqlValue],
) -> Result<ExecResult, LocusError> {
    let mut stmt = prepare(conn, sql)?;
    if stmt.column_count() != 0 {
        return Err(LocusError::SqlError(
            "use sql_query for statements returning rows".into(),
        ));
    }
    let before = conn.total_changes();
    stmt.execute(params_from_iter(params))?;
    // SQLite leaves changes() untouched for DDL. Exclude indirect trigger writes.
    let changes = if conn.total_changes() == before {
        0
    } else {
        conn.changes()
    };
    Ok(ExecResult {
        changes,
        last_insert_rowid: conn.last_insert_rowid(),
    })
}

impl DbHandle {
    pub fn sql_query(&self, sql: &str, params: &[SqlValue]) -> Result<Vec<SqlRow>, LocusError> {
        self.with_conn(|conn| sql_query(conn, sql, params))
    }

    pub fn sql_exec(&self, sql: &str, params: &[SqlValue]) -> Result<ExecResult, LocusError> {
        self.with_conn(|conn| sql_exec(conn, sql, params))
    }

    /// Use only the supplied transaction inside the callback. The writer lock is held.
    pub fn sql_transaction<T>(
        &self,
        f: impl FnOnce(&SqlTx<'_>) -> Result<T, LocusError>,
    ) -> Result<T, LocusError> {
        self.with_tx(|tx| f(&SqlTx(tx)))
    }
}

pub struct SqlTx<'a>(&'a Transaction<'a>);

impl SqlTx<'_> {
    fn check(&self, sql: &str) -> Result<(), LocusError> {
        // ON CONFLICT ROLLBACK can end a transaction even if the caller catches the error.
        if self.0.is_autocommit() {
            return Err(LocusError::SqlError(
                "transaction already rolled back".into(),
            ));
        }
        if matches!(
            take_keyword(sql).0.to_ascii_uppercase().as_str(),
            "BEGIN" | "COMMIT" | "END" | "ROLLBACK" | "SAVEPOINT" | "RELEASE"
        ) {
            return Err(LocusError::SqlError(
                "transaction control belongs to sql_transaction".into(),
            ));
        }
        Ok(())
    }

    pub fn query(&self, sql: &str, params: &[SqlValue]) -> Result<Vec<SqlRow>, LocusError> {
        self.check(sql)?;
        sql_query(self.0, sql, params)
    }

    pub fn exec(&self, sql: &str, params: &[SqlValue]) -> Result<ExecResult, LocusError> {
        self.check(sql)?;
        sql_exec(self.0, sql, params)
    }
}

impl ReadOnlyDb {
    pub fn sql_query(&self, sql: &str, params: &[SqlValue]) -> Result<Vec<SqlRow>, LocusError> {
        self.with_conn(|conn| {
            // PRAGMA, ATTACH and transaction control can affect connection state even
            // when SQLite reports no direct writes. Restrict inspection to queries.
            if !matches!(
                underlying_keyword(sql).to_ascii_uppercase().as_str(),
                "SELECT" | "WITH" | "VALUES"
            ) {
                return Err(LocusError::SqlError("expected a read-only query".into()));
            }
            let stmt = prepare(conn, sql)?;
            if !stmt.readonly() {
                return Err(LocusError::SqlError("expected a read-only query".into()));
            }
            collect_rows(stmt, params)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::EncryptionMode;
    use SqlValue::*;

    const KEY: EncryptionMode = EncryptionMode::Key([0x31; 32]);

    fn database() -> Result<DbHandle, LocusError> {
        let db = DbHandle::open_in_memory(KEY)?;
        db.sql_exec(
            "CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT UNIQUE)",
            &[],
        )?;
        Ok(db)
    }

    #[test]
    fn developer_table_crud() -> Result<(), LocusError> {
        let db = database()?;
        let inserted = db.sql_exec(
            "INSERT INTO items(label) VALUES (?)",
            &[Text("first".into())],
        )?;
        assert_eq!(
            inserted,
            ExecResult {
                changes: 1,
                last_insert_rowid: 1
            }
        );
        assert_eq!(db.sql_exec("CREATE TABLE extra(x)", &[])?.changes, 0);
        let id = [Integer(inserted.last_insert_rowid)];
        assert_eq!(
            db.sql_exec(
                "UPDATE items SET label = ? WHERE id = ?",
                &[Text("new".into()), Integer(1)]
            )?
            .changes,
            1
        );
        assert_eq!(
            db.sql_query("SELECT label FROM items WHERE id = ?", &id)?[0]["label"],
            Text("new".into())
        );
        assert_eq!(
            db.sql_exec("DELETE FROM items WHERE id = ?", &id)?.changes,
            1
        );
        assert_eq!(
            db.sql_exec("DELETE FROM items WHERE id = ?", &id)?.changes,
            0
        );
        Ok(())
    }

    #[test]
    fn bound_values_round_trip_without_interpolation() -> Result<(), LocusError> {
        let db = database()?;
        let values = [
            Null,
            Integer(i64::MAX),
            Real(-1.25),
            Text("猫'); DROP TABLE items; --".into()),
            Blob(vec![0, 255, 1]),
        ];
        db.sql_exec("CREATE TABLE data(a,b,c,d,e)", &[])?;
        db.sql_exec("INSERT INTO data VALUES (?,?,?,?,?)", &values)?;
        let rows = db.sql_query("SELECT * FROM data", &[])?;
        assert!(rows[0].values().eq(values.iter()));
        assert!(db.sql_query("SELECT * FROM items", &[])?.is_empty());
        Ok(())
    }

    #[test]
    fn transaction_commits_or_rolls_back_as_a_unit() -> Result<(), LocusError> {
        let db = database()?;
        let insert = "INSERT INTO items VALUES (?,NULL)";
        let rows = db.sql_transaction(|tx| {
            tx.exec(insert, &[Integer(1)])?;
            tx.exec(insert, &[Integer(2)])?;
            tx.query("SELECT id FROM items ORDER BY id", &[])
        })?;
        assert_eq!(rows.len(), 2);
        let err = db
            .sql_transaction(|tx| {
                tx.exec("DELETE FROM items", &[])?;
                tx.exec(insert, &[Integer(3)])?;
                Err::<(), _>(LocusError::SqlError("cancel".into()))
            })
            .unwrap_err();
        assert_eq!(err.code(), "SQL_ERROR");
        assert_eq!(db.sql_query("SELECT id FROM items ORDER BY id", &[])?, rows);
        Ok(())
    }

    #[test]
    fn callback_cannot_commit_early_or_continue_after_rollback() -> Result<(), LocusError> {
        let db = database()?;
        let insert = "INSERT INTO items(id) VALUES (1)";
        assert!(db
            .sql_transaction(|tx| {
                tx.exec(insert, &[])?;
                tx.query("; /* comment */ -- end\n CoMmIt", &[])
            })
            .is_err());
        assert!(db
            .sql_transaction(|tx| {
                tx.exec(insert, &[])?;
                assert!(tx
                    .exec("INSERT OR ROLLBACK INTO items(id) VALUES (1)", &[])
                    .is_err());
                tx.exec(insert, &[])
            })
            .is_err());
        assert!(db.sql_query("SELECT * FROM items", &[])?.is_empty());
        Ok(())
    }

    #[test]
    fn sql_errors_and_rejected_statements_have_no_partial_writes() -> Result<(), LocusError> {
        let db = database()?;
        for sql in [
            "bad syntax",
            "-- empty",
            "INSERT INTO items(id) VALUES (1),(1)",
            "INSERT INTO items(id) VALUES (1); DELETE FROM items",
            "INSERT INTO items(id) VALUES (1) RETURNING id",
            "DELETE FROM items WHERE id = ?",
        ] {
            assert_eq!(db.sql_exec(sql, &[]).unwrap_err().code(), "SQL_ERROR");
        }
        assert!(db.sql_query("SELECT * FROM items", &[])?.is_empty());
        assert_eq!(
            db.sql_query("SELECT CAST(x'FF' AS TEXT)", &[])
                .unwrap_err()
                .code(),
            "SQL_ERROR"
        );
        Ok(())
    }

    #[test]
    fn rejected_batches_preserve_writer_settings() -> Result<(), LocusError> {
        let db = database()?;
        assert!(!db.with_conn(|c| is_read_only_statement(c, "EXPLAIN PRAGMA foreign_keys=OFF"))?);
        for sql in [
            "SELECT 1; PRAGMA foreign_keys=OFF",
            "PRAGMA foreign_keys=OFF; SELECT 1",
            "; /* prefix */ SELECT ';'; -- next\n PRAGMA foreign_keys=OFF",
        ] {
            assert!(db.sql_query(sql, &[]).is_err());
            assert_eq!(
                db.sql_query("PRAGMA foreign_keys", &[])?[0]["foreign_keys"],
                Integer(1)
            );
        }
        db.sql_exec(
            "CREATE TRIGGER log_item AFTER INSERT ON items BEGIN
            UPDATE items SET label='a;b' WHERE id=new.id;
            SELECT 1; END; -- trailing comment",
            &[],
        )?;
        assert_eq!(
            db.sql_query(";; SELECT 'a;b' AS v; /* ; */ ;", &[])?[0]["v"],
            Text("a;b".into())
        );
        Ok(())
    }

    #[test]
    fn explain_preserves_reader_settings() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("vault.db");
        let _writer = DbHandle::open(&path, KEY)?;
        let reader = ReadOnlyDb::open(&path, KEY)?;
        for sql in [
            "EXPLAIN PRAGMA query_only=OFF",
            "explain /* comment */ PRAGMA busy_timeout=0",
            "EXPLAIN QUERY PLAN -- comment\n PRAGMA query_only=OFF",
            "SELECT 1; PRAGMA busy_timeout=0",
        ] {
            let result = reader.sql_query(sql, &[]);
            reader.with_conn(|c| {
                assert_eq!(
                    c.query_row("PRAGMA query_only", [], |r| r.get::<_, i64>(0))?,
                    1
                );
                assert_eq!(
                    c.query_row("PRAGMA busy_timeout", [], |r| r.get::<_, i64>(0))?,
                    5000
                );
                Ok(())
            })?;
            assert!(result.is_err(), "{sql}");
        }
        for sql in ["EXPLAIN SELECT 1", "EXPLAIN /* x */ QUERY PLAN SELECT 1"] {
            assert!(!reader.sql_query(sql, &[])?.is_empty());
        }
        Ok(())
    }

    #[test]
    fn read_only_inspection_rejects_writes() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("vault.db");
        let db = DbHandle::open(&path, KEY)?;
        db.sql_exec("CREATE TABLE items(id INTEGER)", &[])?;
        db.sql_exec("INSERT INTO items VALUES (1)", &[])?;
        let reader = ReadOnlyDb::open(&path, KEY)?;
        let select = "/* inspect */ SELECT id FROM items WHERE id = ?; -- ok";
        assert!(db.with_conn(|c| is_read_only_statement(c, select))?);
        for sql in [
            "INSERT INTO items VALUES (2)",
            "UPDATE items SET id=2",
            "DELETE FROM items",
            "DROP TABLE items",
            "WITH x AS (SELECT 1) DELETE FROM items RETURNING id",
        ] {
            assert!(!db.with_conn(|c| is_read_only_statement(c, sql))?);
            assert_eq!(reader.sql_query(sql, &[]).unwrap_err().code(), "SQL_ERROR");
        }
        for sql in [
            "PRAGMA query_only=OFF",
            "SELECT 1; DELETE FROM items",
            "BEGIN",
        ] {
            assert!(reader.sql_query(sql, &[]).is_err());
        }
        assert_eq!(
            reader.sql_query(select, &[Integer(1)])?[0]["id"],
            Integer(1)
        );
        Ok(())
    }

    #[test]
    fn full_database_rolls_back_and_reopens() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("vault.db");
        let db = DbHandle::open(&path, KEY)?;
        db.sql_exec("CREATE TABLE items(id INTEGER PRIMARY KEY, data BLOB)", &[])?;
        db.sql_exec("INSERT INTO items VALUES (1, NULL)", &[])?;
        // Cap this connection at its current allocation without filling the host disk.
        db.with_conn(|conn| {
            let pages: i64 = conn.pragma_query_value(None, "page_count", |r| r.get(0))?;
            conn.pragma_update(None, "max_page_count", pages)?;
            Ok(())
        })?;
        let error = db
            .sql_transaction(|tx| {
                tx.exec("DELETE FROM items", &[])?;
                tx.exec("INSERT INTO items VALUES (2, zeroblob(1048576))", &[])?;
                Ok(())
            })
            .unwrap_err();
        assert!(
            error.to_string().contains("database or disk is full"),
            "{error}"
        );
        drop(db);
        let reopened = DbHandle::open(&path, KEY)?;
        let rows = reopened.sql_query("SELECT id FROM items", &[])?;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], Integer(1));
        reopened.sql_exec("INSERT INTO items VALUES (2, NULL)", &[])?;
        Ok(())
    }

    #[test]
    fn busy_writer_reports_storage_locked() -> Result<(), LocusError> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("vault.db");
        let db = DbHandle::open(&path, KEY)?;
        db.sql_exec("CREATE TABLE items(id INTEGER)", &[])?;
        let other = DbHandle::open(&path, KEY)?;
        other.with_conn(|c| Ok(c.busy_timeout(std::time::Duration::ZERO)?))?;
        db.sql_transaction(|tx| {
            tx.exec("INSERT INTO items VALUES (1)", &[])?;
            assert_eq!(
                other.sql_exec("DELETE FROM items", &[]).unwrap_err().code(),
                "STORAGE_LOCKED"
            );
            Ok(())
        })
    }
}
