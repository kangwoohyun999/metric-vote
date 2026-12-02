import pg from 'pg';

// 배포(Neon)에서는 DATABASE_URL 하나만 넣는다. 로컬(Docker)에서는 PG* 값을 쓴다.
const url = process.env.DATABASE_URL;
const local = {
  host: process.env.PGHOST || '127.0.0.1',
  port: Number(process.env.PGPORT || 55434),
  database: process.env.PGDATABASE || 'metric_vote',
  user: process.env.PGUSER || 'vote',
  password: process.env.PGPASSWORD || 'vote_local',
};

export const pool = new pg.Pool({
  ...(url ? { connectionString: url } : local),
  // Neon은 TLS 연결만 받는다. 접속 문자열에 sslmode=require가 있으면 pg가 TLS를 켠다.
  connectionTimeoutMillis: 5000,
  query_timeout: 5000,
  max: 5,
});
pool.on('error', error => console.error(`DB connection: ${error.code || 'unavailable'}`));
