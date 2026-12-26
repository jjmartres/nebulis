import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

// Isolated DATA_DIR before any server module loads (paths.ts reads it at import).
vi.hoisted(() => {
  const _fs = require('fs') as typeof import('fs');
  const _path = require('path') as typeof import('path');
  const _process = require('process') as typeof import('process');
  const _root = _path.join(_process.cwd(), '.test-tmp');
  _fs.mkdirSync(_root, { recursive: true });
  process.env.DATA_DIR = _fs.mkdtempSync(_path.join(_root, 'nebulis-mosaic-goal-test-'));
});

import {
  getIntegrationBreakdown,
  getIntegrationBreakdownAsync,
  setIntegrationGoals,
  getIntegrationProgressForGoalObjects,
} from '../../server/lib/library/integration';
import { recordLibraryFile } from '../../server/lib/library/libraryFiles';
import { stmts } from '../../server/lib/library/objects';
import { LIBRARY_DIR } from '../../server/lib/paths';
import db from '../../server/lib/db';

const OBJECT_ID = 'IC434_mosaic';
const FOLDER = 'IC434_mosaic';

// A mosaic's goal is the depth every panel needs, so each panel counts only its share of the frames.

// ─── FITS helpers ────────────────────────────────────────────────────────────

function card(key: string, value: string | number): string {
  const v = typeof value === 'number' ? String(value).padStart(20) : `'${value}'`;
  return `${key.padEnd(8)}= ${v}`.padEnd(80);
}

/** A minimal FITS file: header cards (optionally padded with filler cards so
 *  the interesting ones land past the first 2880-byte block) + a data block. */
function fitsBuffer(cards: [string, string | number][], fillerCards = 0): Buffer {
  const lines: string[] = [
    `SIMPLE  = ${'T'.padStart(20)}`.padEnd(80),
    card('BITPIX', 16),
    card('NAXIS', 0),
  ];
  for (let i = 0; i < fillerCards; i++) lines.push(card(`HIST${String(i).padStart(4, '0')}`, i));
  for (const [k, v] of cards) lines.push(card(k, v));
  lines.push('END'.padEnd(80));
  let header = lines.join('');
  const pad = (2880 - (header.length % 2880)) % 2880;
  header += ' '.repeat(pad);
  return Buffer.concat([Buffer.from(header, 'ascii'), Buffer.alloc(2880)]);
}

function seedObject(): void {
  stmts.upsertObject.run(
    OBJECT_ID, FOLDER, 0, new Date().toISOString(), 0, null,
    null, null, null, null, null, null, null, null, null,
  );
}

function addSub(
  fileName: string,
  night: string,
  cards: [string, string | number][],
  fillerCards = 0,
): string {
  const dir = path.join(LIBRARY_DIR, FOLDER);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), fitsBuffer(cards, fillerCards));
  recordLibraryFile({
    objectId: OBJECT_ID,
    folderName: FOLDER,
    fileName,
    role: 'sub',
    captureDate: night,
    captureTime: '230000',
    sessionDateOverride: night,
  });
  return `${FOLDER}/${fileName}`;
}

beforeEach(() => {
  for (const t of ['libraryFiles', 'libraryObjects', 'captureInfo', 'objectIntegrationGoals', 'filterAliases', 'subFrameHeaderCache']) {
    db.prepare(`DELETE FROM ${t}`).run();
  }
  fs.rmSync(LIBRARY_DIR, { recursive: true, force: true });
  fs.mkdirSync(LIBRARY_DIR, { recursive: true });
  seedObject();
});

/** An ASIAIR mosaic frame of one panel: `Light_IC434_<row>-<col>_300.0s_...`. */
const sub = (panel: string, i: number, filter = 'H') =>
  addSub(`Light_IC434_${panel}_300.0s_Bin1_${filter}_gain20_20261225-2${String(i).padStart(5, '0')}_0${String(i).padStart(3, '0')}.fit`, '2026-12-25', [['FILTER', filter], ['EXPTIME', 300]]);

describe('a mosaic counts each panel\'s share toward the goal', () => {
  it('divides a filter\'s integration by its panels, and keeps the whole integration as it is', async () => {
    let i = 0;
    for (const [panel, n] of [['1-1', 14], ['1-2', 14], ['2-1', 14], ['2-2', 12]] as const) for (let k = 0; k < n; k++) sub(panel, i++);
    setIntegrationGoals(OBJECT_ID, [{ filter: 'H', goalSec: 16 * 3600 }]);

    const b = await getIntegrationBreakdownAsync(OBJECT_ID);
    const h = b.filters.find(f => f.filter === 'H')!;
    expect(h.frames).toBe(54);
    expect(h.exposureSec).toBe(54 * 300);
    expect(h.panels).toBe(4);
    expect(h.goalExposureSec).toBe(Math.round((54 * 300) / 4));
    expect(b.totalExposureSec).toBe(54 * 300);
    expect(getIntegrationBreakdown(OBJECT_ID).filters[0].goalExposureSec).toBe(4050);

    const [progress] = await getIntegrationProgressForGoalObjects();
    expect(progress.filters).toEqual([{ filter: 'H', goalSec: 57600, exposureSec: 4050, remainingSec: 57600 - 4050 }]);
  });

  it('counts each filter over the panels it was shot for', async () => {
    let i = 0;
    for (const panel of ['1-1', '1-2']) for (let k = 0; k < 4; k++) sub(panel, i++, 'H');
    for (let k = 0; k < 6; k++) sub('1-1', i++, 'OIII');
    const b = await getIntegrationBreakdownAsync(OBJECT_ID);
    const h = b.filters.find(f => f.filter === 'H')!;
    const o = b.filters.find(f => f.filter === 'OIII')!;
    expect(h.panels).toBe(2);
    expect(h.goalExposureSec).toBe(1200);
    // One panel alone is a plain field.
    expect(o.panels).toBeUndefined();
    expect(o.goalExposureSec).toBeUndefined();
  });

  it('leaves a field that is not a mosaic as it was', async () => {
    stmts.upsertObject.run('IC434', 'IC434', 0, new Date().toISOString(), 0, null, null, null, null, null, null, null, null, null, null);
    const dir = path.join(LIBRARY_DIR, 'IC434');
    fs.mkdirSync(dir, { recursive: true });
    // The same name pattern, filed under a plain object: not read as a panel.
    const name = 'Light_IC434_1-1_300.0s_Bin1_H_gain20_20261225-210000_0001.fit';
    fs.writeFileSync(path.join(dir, name), fitsBuffer([['FILTER', 'H'], ['EXPTIME', 300]]));
    recordLibraryFile({ objectId: 'IC434', folderName: 'IC434', fileName: name, role: 'sub', captureDate: '2026-12-25', captureTime: '230000', sessionDateOverride: '2026-12-25' });
    const f = (await getIntegrationBreakdownAsync('IC434')).filters[0];
    expect(f.exposureSec).toBe(300);
    expect(f.panels).toBeUndefined();
    expect(f.goalExposureSec).toBeUndefined();
  });
});
