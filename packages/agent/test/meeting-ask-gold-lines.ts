// SPDX-License-Identifier: AGPL-3.0-only
// The transcript lines of the ask gold set (#9275): the six invented meeting scripts of docs/runbooks/meetings-eval-scripts/, one numbered line for each turn, read from the committed Markdown so that a line id can
// never drift from the script. A line id is `hop-01:007`: the recording name of the script and the position of the turn in it (from 1). No recordings, no real names and no contact details are involved: every
// name in the scripts is invented.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SCRIPTS_DIR = join(import.meta.dirname, '..', '..', '..', 'docs', 'runbooks', 'meetings-eval-scripts');

// The day each invented meeting is held (the "Scene" of its script names the weekday and the day of the month; the year is the one in which those days fall on those weekdays).
const MEETINGS: ReadonlyArray<{ id: string; file: string; heldOn: string }> = [
  { id: 'hop-01', file: '01-hop-ban-hang-tuan.md', heldOn: '2026-11-16' },
  { id: 'hop-02', file: '02-chot-so-ke-toan-cuoi-thang.md', heldOn: '2026-11-02' },
  { id: 'hop-03', file: '03-tuyen-dung-nhan-vien-moi.md', heldOn: '2026-11-17' },
  { id: 'hop-04', file: '04-standup-san-pham.md', heldOn: '2026-11-18' },
  { id: 'hop-05', file: '05-khach-hang-don-hang-tre.md', heldOn: '2026-11-19' },
  { id: 'hop-06', file: '06-dam-phan-gia-nha-cung-cap.md', heldOn: '2026-11-17' },
];

export interface GoldLine {
  // `hop-01:007`.
  id: string;
  meetingId: string;
  // The 1-based position of the turn in its script.
  position: number;
  speaker: string;
  text: string;
  // Seconds from the start of the meeting, estimated from the words said so far (the scripts carry no times).
  startSeconds: number;
}

export interface GoldMeeting {
  id: string;
  // The title of the script, as the ask would show a meeting title.
  title: string;
  // `YYYY-MM-DD`.
  heldOn: string;
  // The ISO instant the ask is given as `heldAt` (the morning of that day, Vietnam time, as UTC).
  heldAt: string;
  lines: readonly GoldLine[];
}

const TURN_RE = /^\[([^\]]+)\] (.+)$/u;
// About two and a half syllables a second at a natural pace.
const SYLLABLES_PER_SECOND = 2.5;

export const lineId = (meetingId: string, position: number): string => `${meetingId}:${String(position).padStart(3, '0')}`;

// The turns of the "Script" section of one script: every `[Speaker] text` line up to the next heading.
export function parseScript(markdown: string, meetingId: string): { title: string; lines: GoldLine[] } {
  const rows = markdown.split(/\r?\n/u);
  const heading = rows.find((row) => row.startsWith('# '));
  const title = (heading ?? meetingId).replace(/^#\s+/u, '').replace(/^Script \d+:\s*/u, '').trim();
  const start = rows.findIndex((row) => row.trim() === '## Script');
  if (start === -1) throw new Error(`no "## Script" section in ${meetingId}`);
  const lines: GoldLine[] = [];
  let syllables = 0;
  for (const row of rows.slice(start + 1)) {
    if (row.startsWith('## ')) break;
    const turn = TURN_RE.exec(row.trim());
    if (turn === null) continue;
    const text = (turn[2] as string).trim();
    const position = lines.length + 1;
    lines.push({ id: lineId(meetingId, position), meetingId, position, speaker: (turn[1] as string).trim(), text, startSeconds: Math.round(syllables / SYLLABLES_PER_SECOND) });
    syllables += text.split(/\s+/u).length;
  }
  if (lines.length === 0) throw new Error(`no turn in ${meetingId}`);
  return { title, lines };
}

let cache: readonly GoldMeeting[] | null = null;

export function loadGoldMeetings(): readonly GoldMeeting[] {
  if (cache !== null) return cache;
  cache = MEETINGS.map((meeting) => {
    const parsed = parseScript(readFileSync(join(SCRIPTS_DIR, meeting.file), 'utf8'), meeting.id);
    return { id: meeting.id, title: parsed.title, heldOn: meeting.heldOn, heldAt: `${meeting.heldOn}T02:00:00.000Z`, lines: parsed.lines };
  });
  return cache;
}

export function goldLineById(): ReadonlyMap<string, GoldLine> {
  const byId = new Map<string, GoldLine>();
  for (const meeting of loadGoldMeetings()) for (const line of meeting.lines) byId.set(line.id, line);
  return byId;
}
