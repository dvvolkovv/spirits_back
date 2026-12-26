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
 * Имя файла в папке хода на релее. Папка хода — рабочий каталог Claude CLI:
 * CLAUDE.md, CLAUDE.local.md, AGENTS.md и файлы с точкой в начале (.claude…)
 * он может прочесть как инструкции проекта, а прислать такой файл в группу
 * может посторонний. Такие уходят под именем upload-<имя> без ведущих точек;
 * содержимое не меняется.
 */
const PROJECT_FILES = new Set(['claude.md', 'claude.local.md', 'agents.md']);

export function relayFileName(name: string): string {
  if (!name.startsWith('.') && !PROJECT_FILES.has(name.toLowerCase())) return name;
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

function statOf(p: string): FileStat | null {
  try {
    const s = fs.statSync(p);
    return s.isFile() ? { path: p, size: s.size, mtimeMs: s.mtimeMs } : null;
  } catch {
    return null;
  }
}

function listWorkspace(dir: string | null): FileStat[] {
  if (!dir) return [];
  const out: FileStat[] = [];
  const walk = (d: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      const st = e.isFile() ? statOf(full) : null;
      if (st) out.push(st);
    }
  };
  walk(dir);
  return out;
}

export interface RelayFiles {
  files: ChannelTurnFile[];
  /** Имена не приложенных (сверх 10 файлов, сверх 50 МБ, нечитаемые) — в тело хода (skippedFilesNote). */
  skipped: string[];
}

/** Вложения хода и папка чата — буферами для multipart; что не вошло — по имени. */
export function readRelayFiles(attachments: string[], workspace: string | null): RelayFiles {
  const current: FileStat[] = [];
  const unreadable: string[] = [];
  for (const p of attachments) {
    const st = statOf(p);
    if (st) current.push(st);
    else unreadable.push(path.basename(p));
  }
  const workspaceFiles = listWorkspace(workspace);
  const picked = new Set(pickRelayFiles(current, workspaceFiles));
  const files: ChannelTurnFile[] = [];
  const skipped: string[] = [];
  for (const f of orderCandidates(current, workspaceFiles)) {
    if (!picked.has(f.path)) { skipped.push(path.basename(f.path)); continue; }
    try {
      files.push({ name: relayFileName(path.basename(f.path)), buffer: fs.readFileSync(f.path), contentType: contentTypeFor(f.path) });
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
 * прислал, — в группе посторонний: переводы строк и «]» вырезаются, чтобы имя
 * не закрыло скобку и не начало строку, похожую на служебную. Нечего сказать — ''.
 */
export function skippedFilesNote(skipped: string[]): string {
  if (!skipped.length) return '';
  const names = skipped
    .slice(0, SKIPPED_NAMES_MAX)
    .map((n) => n.replace(/\]/g, '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const more = skipped.length > SKIPPED_NAMES_MAX ? `, и ещё ${skipped.length - SKIPPED_NAMES_MAX}` : '';
  return `[Не приложены к этому ходу, слишком много или слишком большие: ${names.join(', ')}${more}]`;
}
