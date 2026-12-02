const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = 3000;
const DATA_FILE = '/data/inquiries.json';
const PASSWORD = '1234';

// Generate a random token on startup
const AUTH_TOKEN = crypto.randomBytes(32).toString('hex');
const tokens = new Set();

app.use(express.json());

// Redirect trailing slashes to non-trailing (except root)
// This prevents relative path issues (./채용정보/6 resolving wrong)
app.use((req, res, next) => {
  if (req.path !== '/' && req.path.endsWith('/')) {
    const query = req.url.slice(req.path.length);
    return res.redirect(301, req.path.slice(0, -1) + query);
  }
  next();
});

// Block sensitive files
app.use((req, res, next) => {
  const blocked = ['/server.js', '/package.json', '/package-lock.json', '/node_modules', '/data', '/Dockerfile', '/docker-compose.yml', '/nginx.conf', '/.git', '/.dockerignore'];
  const lower = decodeURIComponent(req.path).toLowerCase();
  for (const b of blocked) {
    if (lower === b || lower.startsWith(b + '/')) {
      return res.status(404).send('Not found');
    }
  }
  next();
});

// Decode Korean URL paths and try .html extension
app.use((req, res, next) => {
  const decoded = decodeURIComponent(req.path);
  if (decoded === '/') return next();
  const filePath = path.join(__dirname, decoded);
  // Try .html extension first (handles 채용정보.html vs 채용정보/ folder)
  const htmlPath = filePath + '.html';
  if (fs.existsSync(htmlPath)) {
    return res.sendFile(htmlPath);
  }
  // Try exact file (not directory)
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return res.sendFile(filePath);
    }
  } catch (e) {}
  next();
});

app.use(express.static(path.join(__dirname), {
  index: 'index.html',
  redirect: false
}));

// Fallback: try .html extension for non-encoded paths
app.use((req, res, next) => {
  const decoded = decodeURIComponent(req.path);
  const filePath = path.join(__dirname, decoded + '.html');
  try {
    if (fs.existsSync(filePath)) {
      return res.sendFile(filePath);
    }
  } catch (e) {}
  next();
});

// Helper: read inquiries
function readInquiries() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    }
  } catch (e) {
    console.error('Error reading inquiries:', e.message);
  }
  return [];
}

// Helper: write inquiries
function writeInquiries(data) {
  const dir = path.dirname(DATA_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
}

// Auth middleware
function requireAuth(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: '인증이 필요합니다.' });
  }
  const token = auth.slice(7);
  if (!tokens.has(token)) {
    return res.status(401).json({ error: '유효하지 않은 토큰입니다.' });
  }
  next();
}

// 로그인 실패 횟수 제한 (방문자 IP 기준). Cloudflare 터널 뒤라 CF-Connecting-IP로만 구분한다.
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;
const loginFails = new Map();
function loginIp(req) {
  return req.headers['cf-connecting-ip'] || 'unknown';
}
function loginLimited(ip) {
  const entry = loginFails.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.first > LOGIN_WINDOW_MS) {
    loginFails.delete(ip);
    return false;
  }
  return entry.count >= LOGIN_MAX_FAILS;
}
function recordLoginFail(ip) {
  const now = Date.now();
  if (loginFails.size > 5000) {
    loginFails.forEach((v, k) => { if (now - v.first > LOGIN_WINDOW_MS) loginFails.delete(k); });
  }
  const entry = loginFails.get(ip);
  if (!entry || now - entry.first > LOGIN_WINDOW_MS) loginFails.set(ip, { count: 1, first: now });
  else entry.count += 1;
}

// POST /api/login
app.post('/api/login', (req, res) => {
  const ip = loginIp(req);
  if (loginLimited(ip)) {
    return res.status(429).json({ error: '로그인 시도가 너무 많습니다. 10분 후 다시 시도해 주세요.' });
  }
  const { password } = req.body;
  if (password !== PASSWORD) {
    recordLoginFail(ip);
    return res.status(401).json({ error: '비밀번호가 올바르지 않습니다.' });
  }
  loginFails.delete(ip);
  const token = crypto.randomBytes(32).toString('hex');
  tokens.add(token);
  res.json({ token });
});

// POST /api/inquiries - submit a new inquiry
app.post('/api/inquiries', (req, res) => {
  const { 이름, 연락처, 이메일, 문의사항 } = req.body;

  if (!이름 || !연락처) {
    return res.status(400).json({ error: '이름과 연락처는 필수입니다.' });
  }

  const inquiry = {
    id: crypto.randomUUID(),
    이름: 이름 || '',
    연락처: 연락처 || '',
    이메일: 이메일 || '',
    문의사항: 문의사항 || '',
    접수일시: new Date().toISOString()
  };

  const inquiries = readInquiries();
  inquiries.push(inquiry);
  writeInquiries(inquiries);

  res.json({ success: true, message: '문의가 접수되었습니다.' });
});

// GET /api/inquiries - list all inquiries (auth required)
app.get('/api/inquiries', requireAuth, (req, res) => {
  const inquiries = readInquiries();
  // Return newest first
  inquiries.sort((a, b) => new Date(b.접수일시) - new Date(a.접수일시));
  res.json(inquiries);
});

// DELETE /api/inquiries/:id - delete an inquiry (auth required)
app.delete('/api/inquiries/:id', requireAuth, (req, res) => {
  const { id } = req.params;
  let inquiries = readInquiries();
  const before = inquiries.length;
  inquiries = inquiries.filter(item => item.id !== id);
  if (inquiries.length === before) {
    return res.status(404).json({ error: '문의를 찾을 수 없습니다.' });
  }
  writeInquiries(inquiries);
  res.json({ success: true });
});

// Initialize data file if not exists
if (!fs.existsSync(DATA_FILE)) {
  writeInquiries([]);
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});
