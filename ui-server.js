const express = require('express');
const fs = require('fs');
const { spawn } = require('child_process');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static('public'));

const ACCOUNTS_FILE = './accounts.json';

// 계정 목록 조회
app.get('/api/accounts', (req, res) => {
  try {
    const accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf-8'));
    // 비밀번호 마스킹해서 전송
    const masked = accounts.map(a => ({ 
      name: a.name, 
      code: a.code, 
      password: '********' 
    }));
    res.json(masked);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 계정 전체 조회 (비밀번호 포함 - 수정용)
app.get('/api/accounts/:code', (req, res) => {
  try {
    const accounts = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf-8'));
    const account = accounts.find(a => a.code === req.params.code);
    if (account) {
      res.json(account);
    } else {
      res.status(404).json({ error: 'Not found' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 계정 저장
app.post('/api/accounts', (req, res) => {
  try {
    fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(req.body, null, 2), 'utf-8');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 봇 실행
app.post('/api/run', (req, res) => {
  try {
    const { codes } = req.body;
    
    const env = { ...process.env, ENABLE_55922_PROXY: '1' };
    const args = ['run.js'];
    if (codes && codes.length > 0) {
      args.push(...codes);
    }
    
    console.log(`[UI] 실행 시작: ${codes && codes.length ? codes.join(', ') : '전체'}`);
    
    const child = spawn('node', args, { 
      env,
      detached: false,
      stdio: 'inherit'
    });
    
    child.on('close', (code) => {
      console.log(`[UI] 실행 종료 (코드: ${code})`);
    });
    
    res.json({ success: true, message: '실행 시작' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = 3000;
app.listen(PORT, () => {
  console.log('');
  console.log('='.repeat(50));
  console.log('🚀 인트라넷 봇 관리 UI 시작됨');
  console.log('='.repeat(50));
  console.log(`📍 주소: http://localhost:${PORT}`);
  console.log('📝 브라우저에서 위 주소를 열어주세요!');
  console.log('⏹️  종료: Ctrl + C');
  console.log('='.repeat(50));
  console.log('');
});








