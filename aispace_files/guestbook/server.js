const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 3000;
const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'index.html'));
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
const NAME_MAX = 20;
const MESSAGE_MAX = 200;
const BODY_MAX_BYTES = 10 * 1024;

// 접속 정보는 cafe24가 넣어 주는 환경변수로만 읽는다.
const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  max: 5,
  connectionTimeoutMillis: 5000,
});
pool.on('error', (err) => console.error('DB 연결 오류:', err.message));

// ---------- DB 준비와 권한 점검 ----------

// 점검 결과. 시작할 때 채우고 /health는 이 값만 보여준다.
let health = { ready: false };

async function setUpDatabase() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(SCHEMA_SQL);
    await client.query('COMMIT');
    health = await checkPermissions(client);
    console.log('DB 점검 결과:', JSON.stringify(health));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// 실제로 실행해 보고 되돌린다. 42501은 "권한 없음" 오류다.
async function isDenied(client, sql) {
  await client.query('BEGIN');
  try {
    await client.query(sql);
    return false;
  } catch (err) {
    if (err.code === '42501') return true;
    throw err;
  } finally {
    await client.query('ROLLBACK');
  }
}

async function checkPermissions(client) {
  const { rows } = await client.query(`
    SELECT r.rolsuper, r.rolbypassrls, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_roles r, pg_class c
     WHERE r.rolname = current_user AND c.oid = 'guestbook'::regclass`);
  const row = rows[0];
  return {
    ready: true,
    canRead: !(await isDenied(client, 'SELECT 1 FROM guestbook LIMIT 1')),
    canInsert: !(await isDenied(client, "INSERT INTO guestbook (name, message) VALUES ('점검', '점검')")),
    updateBlocked: await isDenied(client, 'UPDATE guestbook SET name = name WHERE false'),
    deleteBlocked: await isDenied(client, 'DELETE FROM guestbook WHERE false'),
    truncateBlocked: await isDenied(client, 'TRUNCATE guestbook'),
    rlsApplies:
      row.relrowsecurity && row.relforcerowsecurity && !row.rolsuper && !row.rolbypassrls,
  };
}

// DB가 서버보다 늦게 켜질 수 있으므로 될 때까지 다시 시도한다.
async function setUpWithRetry() {
  for (;;) {
    try {
      await setUpDatabase();
      return;
    } catch (err) {
      console.error('DB 준비 실패, 5초 뒤 다시 시도:', err.message);
      health = { ready: false, errorCode: err.code || 'UNKNOWN' };
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

// ---------- 요청 처리 ----------

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, status, type, body) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendJson(res, status, value) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    // 너무 큰 내용은 모으지 않고 끝까지 흘려보낸 뒤 거절한다.
    if (size <= BODY_MAX_BYTES) chunks.push(chunk);
  }
  if (size > BODY_MAX_BYTES) throw new RequestError(413, '보낸 내용이 너무 깁니다.');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, '보낸 내용의 형식이 올바르지 않습니다.');
  }
}

function checkText(value, label, max) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RequestError(400, `${label} 칸을 채워 주세요.`);
  }
  // DB의 char_length와 같게, 이모지도 한 글자로 센다.
  if ([...value].length > max) {
    throw new RequestError(400, `${label} 칸은 ${max}자까지 쓸 수 있습니다.`);
  }
  if (value.includes('\0')) {
    throw new RequestError(400, `${label} 칸에 쓸 수 없는 글자가 있습니다.`);
  }
  return value;
}

async function listEntries(res) {
  const { rows } = await pool.query(
    'SELECT id, name, message, created_at FROM guestbook ORDER BY created_at DESC, id DESC'
  );
  sendJson(res, 200, rows);
}

async function addEntry(req, res) {
  const body = await readJson(req);
  const name = checkText(body?.name, '이름', NAME_MAX);
  const message = checkText(body?.message, '한마디', MESSAGE_MAX);
  try {
    const { rows } = await pool.query(
      'INSERT INTO guestbook (name, message) VALUES ($1, $2) RETURNING id, name, message, created_at',
      [name, message]
    );
    sendJson(res, 201, rows[0]);
  } catch (err) {
    // 23514는 DB의 빈칸·글자 수 규칙에 걸렸다는 오류다.
    if (err.code === '23514') throw new RequestError(400, '이름과 한마디를 다시 확인해 주세요.');
    throw err;
  }
}

async function handle(req, res) {
  const pathname = req.url.split('?')[0];
  if (pathname === '/api/guestbook') {
    if (req.method === 'GET') return listEntries(res);
    if (req.method === 'POST') return addEntry(req, res);
    throw new RequestError(405, '읽기와 쓰기만 할 수 있습니다.');
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (pathname === '/' || pathname === '/index.html') {
      return send(res, 200, 'text/html; charset=utf-8', INDEX_HTML);
    }
    if (pathname === '/health') return sendJson(res, health.ready ? 200 : 503, health);
  }
  throw new RequestError(404, '없는 주소입니다.');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (!(err instanceof RequestError)) console.error('요청 처리 실패:', err.message);
    if (res.headersSent || res.destroyed) return res.destroy();
    // 내부 오류 내용은 밖으로 보내지 않는다.
    if (err instanceof RequestError) return sendJson(res, err.status, { error: err.message });
    sendJson(res, 500, { error: '잠시 문제가 생겼습니다. 조금 뒤에 다시 시도해 주세요.' });
  });
});

server.listen(PORT, '0.0.0.0', () => console.log(`서버 시작: ${PORT}번 포트`));
setUpWithRetry();
