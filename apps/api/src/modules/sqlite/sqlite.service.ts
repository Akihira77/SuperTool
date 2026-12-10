import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DatabaseSync } from 'node:sqlite';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { cfg } from '../../config';

/** Batas baris yang dikirim ke browser supaya tabel besar tidak membekukan UI. */
const MAX_ROWS = 500;
/** Hanya perintah baca yang boleh lewat. */
const READ_ONLY = /^(select|with|pragma|explain)\b/i;
/** Tabel berisi kredensial sesi & token Google: tidak pernah ditampilkan viewer. */
const HIDDEN_TABLES = new Set(['account', 'google_tokens']);
const HIDDEN_TABLE_REF = /\b(account|google_tokens)\b/i;
const QUOTED_HIDDEN_REF = /['"`[]\s*(account|google_tokens)\s*['"`\]]/i;

function stripSqlLiterals(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''");
}

type Row = Record<string, unknown>;

function quote(name: string): string {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/**
 * Penampil database aplikasi (super-tool.db). Selalu dibuka read-only:
 * viewer tidak boleh merusak data yang sedang dipakai proses utama.
 * satu koneksi per request, ditutup lagi — DB kecil, tidak perlu pool.
 */
@Injectable()
export class SqliteService {
  private readonly logger = new Logger(SqliteService.name);

  private file(): string {
    return join(cfg.dataDir, 'super-tool.db');
  }

  private open(): DatabaseSync {
    // readOnly: viewer tidak pernah menulis. WAL sudah permanen di file database
    // (diset oleh koneksi utama), busy_timeout mencegah "database is locked"
    // ketika proses utama sedang menulis saat viewer membaca.
    const db = new DatabaseSync(this.file(), { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA query_only = ON');
    } catch {
      // pragma opsional
    }
    return db;
  }

  async info() {
    const info = await stat(this.file()).catch(() => null);
    const db = this.open();
    try {
      const objects = (
        db
          .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .all() as Array<{ name: string; type: string }>
      ).filter((item) => !HIDDEN_TABLES.has(item.name.toLowerCase()));
      const tables = objects.map((item) => {
        let rows = 0;
        try {
          rows = Number((db.prepare('SELECT COUNT(*) AS n FROM ' + quote(item.name)).get() as { n: number }).n);
        } catch {
          rows = -1;
        }
        return { name: item.name, type: item.type, rows };
      });
      return { path: this.file(), size: info?.size ?? 0, mtime: info?.mtimeMs ?? 0, tables };
    } finally {
      db.close();
    }
  }

  async table(name: string, limit = 100, offset = 0) {
    if (HIDDEN_TABLES.has(String(name).trim().toLowerCase())) throw new NotFoundException('Tabel tidak ditemukan');
    const db = this.open();
    try {
      const exists = db
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?")
        .get(String(name));
      if (!exists) throw new NotFoundException('Tabel tidak ditemukan');
      const total = Number((db.prepare('SELECT COUNT(*) AS n FROM ' + quote(name)).get() as { n: number }).n);
      const size = Math.min(MAX_ROWS, Math.max(1, Number(limit) || 100));
      const start = Math.max(0, Number(offset) || 0);
      const columns = (db.prepare('PRAGMA table_info(' + quote(name) + ')').all() as Array<{ name: string }>).map(
        (column) => column.name,
      );
      const rows = db
        .prepare('SELECT * FROM ' + quote(name) + ' LIMIT ' + size + ' OFFSET ' + start)
        .all() as Row[];
      return { table: name, columns, rows, total, limit: size, offset: start };
    } finally {
      db.close();
    }
  }

  async query(sql: string) {
    const text = String(sql ?? '').trim();
    if (!text) throw new BadRequestException('SQL kosong');
    if (!READ_ONLY.test(text)) {
      throw new BadRequestException('Hanya SELECT / WITH / PRAGMA / EXPLAIN yang diizinkan');
    }
    if (text.replace(/;\s*$/, '').includes(';')) {
      throw new BadRequestException('Satu perintah per query');
    }
    if (QUOTED_HIDDEN_REF.test(text) || HIDDEN_TABLE_REF.test(stripSqlLiterals(text))) {
      throw new BadRequestException('Tabel tersebut tidak boleh diakses lewat penampil ini');
    }
    const db = this.open();
    try {
      const rows: Row[] = [];
      let columns: string[] = [];
      let truncated = false;
      // iterate() berhenti di MAX_ROWS: hasil SELECT besar tidak masuk RAM semua.
      for (const row of db.prepare(text).iterate() as Iterable<Row>) {
        if (!columns.length) columns = Object.keys(row);
        if (rows.length >= MAX_ROWS) {
          truncated = true;
          break;
        }
        rows.push(row);
      }
      return { columns, rows, total: rows.length, truncated };
    } catch (err) {
      this.logger.error('Query penampil gagal: ' + (err as Error).message);
      throw new BadRequestException('SQL gagal dijalankan');
    } finally {
      db.close();
    }
  }
}
