// 테이블 만들기. 로컬·Neon 모두 같은 명령: npm run db:init
import { readFile } from 'node:fs/promises';
import { pool } from '../db.mjs';

const sql = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8');
try {
  await pool.query(sql);
  const { rows } = await pool.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name");
  console.log('테이블 준비 완료:', rows.map(r => r.table_name).join(', '));
} catch (error) {
  console.error('테이블을 만들지 못했습니다:', error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
