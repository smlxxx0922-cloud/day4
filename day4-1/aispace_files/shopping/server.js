const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 3000;
const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'index.html'));
const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');

const ITEM_MAX = 100;
const BODY_MAX_BYTES = 10 * 1024;
const COLUMNS = 'id, item, is_bought, created_at';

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
    health = { ready: true, ...(await checkPermissions(client)) };
    console.log('DB 점검 결과:', JSON.stringify(health));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// 시험용 한 줄을 넣고 sql을 실행해 본 뒤 모두 되돌린다. $1은 그 줄의 id다.
// 그 줄에 실제로 적용되면 true, 42501(권한 없음)이나 RLS로 막히면 false.
async function isAllowed(client, sql) {
  await client.query('BEGIN');
  try {
    const { rows } = await client.query("INSERT INTO shopping (item) VALUES ('점검') RETURNING id");
    if (!sql) return true;
    const result = await client.query(sql, sql.includes('$1') ? [rows[0].id] : []);
    return result.command === 'TRUNCATE' || result.rowCount === 1;
  } catch (err) {
    if (err.code === '42501') return false;
    throw err;
  } finally {
    await client.query('ROLLBACK');
  }
}

async function checkPermissions(client) {
  const { rows } = await client.query(`
    SELECT r.rolsuper, r.rolbypassrls, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_roles r, pg_class c
     WHERE r.rolname = current_user AND c.oid = 'shopping'::regclass`);
  const row = rows[0];
  return {
    canAdd: await isAllowed(client),
    canRead: await isAllowed(client, 'SELECT id FROM shopping WHERE id = $1'),
    canCheck: await isAllowed(client, 'UPDATE shopping SET is_bought = true WHERE id = $1'),
    canDelete: await isAllowed(client, 'DELETE FROM shopping WHERE id = $1'),
    editItemBlocked: !(await isAllowed(client, "UPDATE shopping SET item = '변경' WHERE id = $1")),
    truncateBlocked: !(await isAllowed(client, 'TRUNCATE shopping')),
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

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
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

async function listItems(res) {
  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM shopping ORDER BY created_at DESC, id DESC`
  );
  sendJson(res, 200, rows);
}

async function addItem(req, res) {
  const item = (await readJson(req))?.item;
  if (typeof item !== 'string' || item.trim() === '') {
    throw new RequestError(400, '살 것을 써 주세요.');
  }
  // DB의 char_length와 같게, 이모지도 한 글자로 센다.
  if ([...item].length > ITEM_MAX) {
    throw new RequestError(400, `살 것은 ${ITEM_MAX}자까지 쓸 수 있습니다.`);
  }
  if (item.includes('\0')) throw new RequestError(400, '쓸 수 없는 글자가 있습니다.');
  const { rows } = await pool.query(
    `INSERT INTO shopping (item) VALUES ($1) RETURNING ${COLUMNS}`,
    [item]
  );
  sendJson(res, 201, rows[0]);
}

const GONE = '이미 삭제된 항목입니다.';

async function checkItem(req, res, id) {
  const isBought = (await readJson(req))?.is_bought;
  if (typeof isBought !== 'boolean') {
    throw new RequestError(400, '체크 상태가 올바르지 않습니다.');
  }
  const { rows } = await pool.query(
    `UPDATE shopping SET is_bought = $1 WHERE id = $2 RETURNING ${COLUMNS}`,
    [isBought, id]
  );
  if (rows.length === 0) throw new RequestError(404, GONE);
  sendJson(res, 200, rows[0]);
}

async function deleteItem(res, id) {
  const { rowCount } = await pool.query('DELETE FROM shopping WHERE id = $1', [id]);
  if (rowCount === 0) throw new RequestError(404, GONE);
  sendJson(res, 200, { id });
}

async function handle(req, res) {
  const pathname = req.url.split('?')[0];
  if (pathname === '/api/shopping') {
    if (req.method === 'GET') return listItems(res);
    if (req.method === 'POST') return addItem(req, res);
  }
  // 18자리까지만 받아 bigint 범위를 넘지 않게 한다.
  const one = pathname.match(/^\/api\/shopping\/([1-9]\d{0,17})$/);
  if (one) {
    if (req.method === 'PATCH') return checkItem(req, res, one[1]);
    if (req.method === 'DELETE') return deleteItem(res, one[1]);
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
