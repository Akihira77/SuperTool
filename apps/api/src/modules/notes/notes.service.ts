import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { all, one, run } from '../../common/db';

type Note = {
  id: string;
  title: string;
  body: string;
  createdAt: number;
  updatedAt: number;
};

type NoteSearchScope = 'all' | 'title' | 'body';
type NoteListItem = Omit<Note, 'body'> & { snippet?: string; matches?: number };

const MAX_BODY = 1_000_000;

function countMatches(text: string, query: string): number {
  const target = query.toLowerCase();
  const haystack = text.toLowerCase();
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(target, index)) >= 0) {
    count += 1;
    index += target.length;
  }
  return count;
}

/** Potongan isi di sekitar kata yang dicari, untuk hasil pencarian. */
function bodySnippet(body: string, query: string): string | undefined {
  const index = body.toLowerCase().indexOf(query.toLowerCase());
  if (index < 0) return undefined;
  const start = Math.max(0, index - 50);
  const end = Math.min(body.length, index + query.length + 90);
  const text = body.slice(start, end).replace(/\s+/g, ' ').trim();
  return (start > 0 ? '…' : '') + text + (end < body.length ? '…' : '');
}

/** Catatan disimpan di tabel notes (SQLite). */
@Injectable()
export class NotesService {
  async list(query?: string, scope?: string): Promise<NoteListItem[]> {
    const q = (query ?? '').trim().slice(0, 200);
    if (!q) {
      return all<NoteListItem>(
        'SELECT id, title, created_at AS createdAt, updated_at AS updatedAt FROM notes ORDER BY updated_at DESC',
      );
    }
    const mode: NoteSearchScope = scope === 'title' || scope === 'body' ? scope : 'all';
    const pattern = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
    const where =
      mode === 'title'
        ? "title LIKE ? ESCAPE '\\'"
        : mode === 'body'
          ? "body LIKE ? ESCAPE '\\'"
          : "(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')";
    const params = mode === 'all' ? [pattern, pattern] : [pattern];
    const rows = all<Omit<Note, 'body'> & { body: string }>(
      `SELECT id, title, body, created_at AS createdAt, updated_at AS updatedAt FROM notes WHERE ${where} ORDER BY updated_at DESC`,
      ...params,
    );
    return rows.map(({ body, ...note }) => {
      // Hitungan mengikuti isi yang dicari: judul untuk mode judul, body untuk
      // mode isi/semua. Dengan begitu angka di listing sama dengan total jump.
      const matches = mode === 'title' ? countMatches(note.title, q) : countMatches(body, q);
      return mode === 'title'
        ? { ...note, matches }
        : { ...note, matches, snippet: bodySnippet(body, q) };
    });
  }

  async get(id: string): Promise<Note> {
    const note = one<Note>(
      'SELECT id, title, body, created_at AS createdAt, updated_at AS updatedAt FROM notes WHERE id = ?',
      id,
    );
    if (!note) throw new NotFoundException('Catatan tidak ditemukan');
    return note;
  }

  async create(input: { title?: string; body?: string }): Promise<Note> {
    if (input.title !== undefined && typeof input.title !== 'string') {
      throw new BadRequestException('Judul harus string');
    }
    if (input.body !== undefined && typeof input.body !== 'string') {
      throw new BadRequestException('Isi harus string');
    }
    const body = input.body ?? '';
    if (body.length > MAX_BODY) throw new BadRequestException('Isi catatan terlalu besar (maks 1 MB)');
    const now = Date.now();
    const note: Note = {
      id: randomUUID(),
      title: (input.title ?? 'Catatan baru').slice(0, 200),
      body,
      createdAt: now,
      updatedAt: now,
    };
    run(
      'INSERT INTO notes (id, title, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      note.id,
      note.title,
      note.body,
      note.createdAt,
      note.updatedAt,
    );
    return note;
  }

  async update(id: string, patch: { title?: string; body?: string }): Promise<Note> {
    if (patch.title !== undefined && typeof patch.title !== 'string') {
      throw new BadRequestException('Judul harus string');
    }
    if (patch.body !== undefined && typeof patch.body !== 'string') {
      throw new BadRequestException('Isi harus string');
    }
    if ((patch.body ?? '').length > MAX_BODY) {
      throw new BadRequestException('Isi catatan terlalu besar (maks 1 MB)');
    }
    const current = await this.get(id);
    const next: Note = {
      ...current,
      title: patch.title?.slice(0, 200) ?? current.title,
      body: patch.body ?? current.body,
      updatedAt: Date.now(),
    };
    run('UPDATE notes SET title = ?, body = ?, updated_at = ? WHERE id = ?', next.title, next.body, next.updatedAt, id);
    return next;
  }

  async remove(id: string): Promise<{ ok: true }> {
    if (run('DELETE FROM notes WHERE id = ?', id) === 0) throw new NotFoundException('Catatan tidak ditemukan');
    return { ok: true };
  }
}
