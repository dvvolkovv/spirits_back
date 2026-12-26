import * as fs from 'fs';
import * as path from 'path';
import type { ChannelTurnFile } from '../chat/chat.service';

/**
 * Какие файлы чата уходят в ход релея (спека 2026-12-25-tg-bot-via-relay,
 * раздел 1 «Вложения»). Релей между ходами загрузки не хранит, поэтому с
 * каждым ходом — вложения хода и папка чата, новые первыми, в пределах
 * лимита релея (upload.array("files", 10)) и потолка на ход.
 */
export const RELAY_MAX_FILES = 10;
export const RELAY_MAX_BYTES = 50 * 1024 * 1024;

const SKIP_DIRS = new Set(['node_modules', '__pycache__', 'venv', '.venv']);

const TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
};

export function contentTypeFor(name: string): string {
  return TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * Имя файла в папке хода на релее. Файлы ложатся в её корень, а это рабочий
 * каталог CLI хода: файл с инструкциями проекта он прочтёт как свои правила —
 * Claude читает CLAUDE.md, Codex — AGENTS.md и AGENTS.override.md, Qwen —
 * QWEN.md, Gemini — GEMINI.md, и список будет расти с провайдерами. Прислать
 * такой файл в группу может посторонний. Поэтому правило, а не список: всё,
 * что кончается на .md (без учёта регистра) или начинается с точки, уходит
 * под именем upload-<имя> без ведущих точек; содержимое не меняется.
 */
export function relayFileName(name: string): string {
  if (!name.startsWith('.') && !/\.md$/i.test(name)) return name;
  return `upload-${name.replace(/^\.+/, '')}`;
}

export interface FileStat { path: string; size: number; mtimeMs: number }

/** Кандидаты по порядку подачи: вложения хода, затем папка — новые первыми; без повторов. */
function orderCandidates(current: FileStat[], workspace: FileStat[]): FileStat[] {
  const seen = new Set<string>();
  const out: FileStat[] = [];
  for (const f of [...current, ...[...workspace].sort((a, b) => b.mtimeMs - a.mtimeMs)]) {
    if (seen.has(f.path)) continue;
    seen.add(f.path);
    out.push(f);
  }
  return out;
}

export function pickRelayFiles(current: FileStat[], workspace: FileStat[]): string[] {
  const out: string[] = [];
  let total = 0;
  for (const f of orderCandidates(current, workspace)) {
    if (out.length >= RELAY_MAX_FILES) break;
    if (total + f.size > RELAY_MAX_BYTES) continue;
    out.push(f.path);
    total += f.size;
  }
  return out;
}

// Ввод-вывод — асинхронный: ход читает до 50 МБ, и синхронное чтение
// останавливало бы event loop всего API (веб-чат, другие боты) на это время.

async function statOf(p: string): Promise<FileStat | null> {
  try {
    const s = await fs.promises.stat(p);
    return s.isFile() ? { path: p, size: s.size, mtimeMs: s.mtimeMs } : null;
  } catch {
    return null;
  }
}

async function listWorkspace(dir: string | null): Promise<FileStat[]> {
  if (!dir) return [];
  const out: FileStat[] = [];
  const walk = async (d: string): Promise<void> => {
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { await walk(full); continue; }
      const st = e.isFile() ? await statOf(full) : null;
      if (st) out.push(st);
    }
  };
  await walk(dir);
  return out;
}

export interface RelayFiles {
  files: ChannelTurnFile[];
  /** Имена не приложенных (сверх 10 файлов, сверх 50 МБ, нечитаемые) — в тело хода (skippedFilesNote). */
  skipped: string[];
}

/** Вложения хода и папка чата — буферами для multipart; что не вошло — по имени. */
export async function readRelayFiles(attachments: string[], workspace: string | null): Promise<RelayFiles> {
  const current: FileStat[] = [];
  const unreadable: string[] = [];
  for (const p of attachments) {
    const st = await statOf(p);
    if (st) current.push(st);
    else unreadable.push(path.basename(p));
  }
  const workspaceFiles = await listWorkspace(workspace);
  const picked = new Set(pickRelayFiles(current, workspaceFiles));
  const files: ChannelTurnFile[] = [];
  const skipped: string[] = [];
  for (const f of orderCandidates(current, workspaceFiles)) {
    if (!picked.has(f.path)) { skipped.push(path.basename(f.path)); continue; }
    try {
      const buffer = await fs.promises.readFile(f.path);
      files.push({ name: relayFileName(path.basename(f.path)), buffer, contentType: contentTypeFor(f.path) });
    } catch {
      // Файл пропал между stat и чтением — без него, но по имени.
      skipped.push(path.basename(f.path));
    }
  }
  return { files, skipped: [...skipped, ...unreadable] };
}

/** Столько имён, сколько старый путь перечислял из папки чата (tg-router listWorkspace). */
const SKIPPED_NAMES_MAX = 40;

/**
 * Строка тела хода о не приложенных файлах (спека, раздел 1 «Вложения»: не
 * поместившиеся — по имени, как в старом пути). Имя файла задаёт тот, кто его
 * прислал, — в группе посторонний: переводы строк и квадратные скобки
 * вырезаются, чтобы имя не закрыло нашу скобку, не открыло свою служебную
 * и не начало новую строку. Нечего сказать — ''.
 */
export function skippedFilesNote(skipped: string[]): string {
  if (!skipped.length) return '';
  const names = skipped
    .slice(0, SKIPPED_NAMES_MAX)
    .map((n) => n.replace(/[[\]]/g, '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const more = skipped.length > SKIPPED_NAMES_MAX ? `, и ещё ${skipped.length - SKIPPED_NAMES_MAX}` : '';
  return `[Не приложены к этому ходу, слишком много или слишком большие: ${names.join(', ')}${more}]`;
}
