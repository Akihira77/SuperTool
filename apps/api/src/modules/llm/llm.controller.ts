import { BadRequestException, Body, Controller, Get, HttpException, Logger, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { cfg } from '../../config';

const SYSTEM_PROMPT = [
  'Kamu senior DevOps yang menjelaskan konfigurasi nginx dan Linux ke developer berpengalaman.',
  'Jawab dalam bahasa Indonesia, markdown sederhana, tanpa pembuka atau penutup.',
  '',
  'Aturan:',
  '- Sebut direktif/parameter yang disorot dan nilai efektifnya.',
  '- Jelaskan efek konkret saat request berjalan: siapa yang menangani, apa yang berubah pada request/response/upstream.',
  '- Sebut akibatnya kalau baris itu diubah atau dihapus.',
  '- Jebakan hanya kalau relevan (urutan direktif, konteks server/location, default tersembunyi, konflik antar blok).',
  '- Maksimal 8 baris, poin pendek. Jangan mengulang kode kalimat demi kalimat.',
  '- Kalau sintaks potongan itu salah, sebut apa yang salah lebih dulu.',
].join('\n');

type Chunk = {
  choices?: Array<{ message?: { content?: string }; delta?: { content?: string }; text?: string }>;
};

function baseUrl(): string {
  return cfg.llm.baseUrl.replace(/\/+$/, '');
}

/** Ambil semua objek JSON utuh dari teks (menangani SSE, NDJSON, atau satu objek). */
function jsonObjects(text: string): Chunk[] {
  const found: Chunk[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (char === '}') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const raw = text.slice(start, i + 1);
        try {
          found.push(JSON.parse(raw) as Chunk);
        } catch {
          // lewati potongan yang rusak
        }
        start = -1;
      }
      if (depth < 0) depth = 0;
    }
  }
  return found;
}

function answerFrom(text: string): string {
  const parts: string[] = [];
  for (const chunk of jsonObjects(text)) {
    const choice = chunk.choices?.[0];
    const piece = choice?.message?.content ?? choice?.delta?.content ?? choice?.text;
    if (piece) parts.push(piece);
  }
  return parts.join('').trim();
}

async function callLlm(path: string, init?: RequestInit, apiKey?: string): Promise<Response> {
  const key = (apiKey ?? '').trim() || cfg.llm.apiKey;
  try {
    return await fetch(baseUrl() + path, {
      ...init,
      signal: AbortSignal.timeout(120_000),
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: 'Bearer ' + key } : {}),
        ...(init?.headers as Record<string, string> | undefined),
      },
    });
  } catch {
    throw new BadRequestException('LLM tidak bisa dihubungi (' + baseUrl() + ')');
  }
}

const budgetHits = new Map<string, number[]>();
const BUDGET_LIMIT = 30;
const BUDGET_WINDOW_MS = 60_000;
const BUDGET_MAX_KEYS = 1000;

function assertBudget(bucket: string, ip: string): void {
  const now = Date.now();
  const key = bucket + ':' + ip;
  const hits = (budgetHits.get(key) ?? []).filter((at) => now - at < BUDGET_WINDOW_MS);
  if (hits.length >= BUDGET_LIMIT) {
    throw new HttpException('Terlalu banyak permintaan LLM. Coba lagi sebentar lagi.', 429);
  }
  if (hits.length === 0 && !budgetHits.has(key) && budgetHits.size >= BUDGET_MAX_KEYS) {
    throw new HttpException('Terlalu banyak permintaan LLM. Coba lagi sebentar lagi.', 429);
  }
  hits.push(now);
  budgetHits.set(key, hits);
  if (budgetHits.size > BUDGET_MAX_KEYS) {
    for (const [name, value] of budgetHits) {
      if (!value.some((at) => now - at < BUDGET_WINDOW_MS)) budgetHits.delete(name);
    }
  }
}

@Controller('llm')
export class LlmController {
  private readonly logger = new Logger(LlmController.name);

  @Get('models')
  models(@Req() req: Request) {
    assertBudget('models', req.ip ?? 'unknown');
    return this.fetchModels('');
  }

  @Post('models')
  modelsWithKey(@Req() req: Request, @Body() body: { apiKey?: string }) {
    assertBudget('models', req.ip ?? 'unknown');
    return this.fetchModels(String(body?.apiKey ?? '').trim().slice(0, 500));
  }

  private async fetchModels(apiKey: string) {
    try {
      const response = await callLlm('/models', undefined, apiKey);
      const text = await response.text();
      if (!response.ok) {
        this.logger.error('LLM /models membalas ' + response.status + ': ' + text.slice(0, 300));
        return { ok: false, baseUrl: baseUrl(), models: [] as string[], error: 'LLM membalas HTTP ' + response.status };
      }
      const data = JSON.parse(text) as { data?: Array<{ id: string }>; models?: Array<{ id?: string; name?: string }> };
      const models = [...(data.data ?? []), ...(data.models ?? [])]
        .map((item) => (item as any).id ?? (item as any).name)
        .filter((id): id is string => Boolean(id));
      return { ok: true, baseUrl: baseUrl(), models };
    } catch (err) {
      this.logger.error('LLM /models gagal: ' + (err as Error).message);
      return { ok: false, baseUrl: baseUrl(), models: [] as string[], error: 'LLM tidak bisa dihubungi' };
    }
  }

  @Post('explain')
  async explain(
    @Req() req: Request,
    @Body()
    body: { code?: string; model?: string; question?: string; apiKey?: string; context?: string; path?: string },
  ) {
    assertBudget('explain', req.ip ?? 'unknown');
    const code = String(body?.code ?? '').slice(0, 20_000).trim();
    if (!code) throw new BadRequestException('Tidak ada teks yang dipilih');
    const model = String(body?.model ?? cfg.llm.model ?? '').trim();
    if (!model) throw new BadRequestException('Model LLM belum dipilih');
    const context = String(body?.context ?? '').slice(0, 12_000).trim();
    const path = String(body?.path ?? '').slice(0, 200).trim();

    const picked = '### SOROTAN\n' + code + (context ? '\n\n### SEKITARNYA\n' + context : '');
    const question =
      String(body?.question ?? '').trim() ||
      'Jelaskan baris yang disorot: apa fungsinya di konteks ini, dan apa akibatnya kalau diubah atau dihapus.' +
        (path ? ' Berkas: ' + path + '.' : '');
    const response = await callLlm(
      '/chat/completions',
      {
        method: 'POST',
        body: JSON.stringify({
          model,
          stream: false,
          temperature: 0.3,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: question + '\n\n' + picked },
          ],
        }),
      },
      String(body?.apiKey ?? '').trim().slice(0, 500),
    );

    const text = await response.text();
    if (!response.ok) {
      this.logger.error('LLM explain membalas ' + response.status + ': ' + text.slice(0, 300));
      throw new BadRequestException('LLM membalas HTTP ' + response.status);
    }

    const answer = answerFrom(text);
    if (!answer) {
      const type = response.headers.get('content-type') ?? '?';
      this.logger.error('Balasan LLM kosong (' + type + '): ' + text.slice(0, 200));
      throw new BadRequestException('Balasan LLM tidak berisi teks (' + type + ')');
    }
    return { text: answer, model };
  }
}
