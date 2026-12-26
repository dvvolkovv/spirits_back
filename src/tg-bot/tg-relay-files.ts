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

export function pickRelayFiles(current: FileStat[], workspace: FileStat[]): string[] {
  const seen = new Set<string>();
  const ordered = [...current, ...[...workspace].sort((a, b) => b.mtimeMs - a.mtimeMs)];
  const out: string[] = [];
  let total = 0;
  for (const f of ordered) {
    if (seen.has(f.path)) continue;
    seen.add(f.path);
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

/** Вложения хода и папка чата — буферами для multipart. Нечитаемое пропускается. */
export function readRelayFiles(attachments: string[], workspace: string | null): ChannelTurnFile[] {
  const current = attachments.map(statOf).filter((x): x is FileStat => x !== null);
  const picked = pickRelayFiles(current, listWorkspace(workspace));
  const files: ChannelTurnFile[] = [];
  for (const p of picked) {
    try {
      files.push({ name: relayFileName(path.basename(p)), buffer: fs.readFileSync(p), contentType: contentTypeFor(p) });
    } catch { /* файл пропал между stat и чтением — без него */ }
  }
  return files;
}
