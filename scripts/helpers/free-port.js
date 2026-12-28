const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// 正在用的端口各占一个文件，写着是哪个测试进程。系统分配的端口到服务端真正监听之间有一小段空档，
// 并行跑的两个测试在这段空档里可能拿到同一个，其中一个就会连到别人的服务端上。
const claims = path.join(os.tmpdir(), 'ots-test-ports');
const mine = [];

function claim(port) {
  const file = path.join(claims, String(port));
  fs.mkdirSync(claims, { recursive:true });
  for (let tries = 0; tries < 2; tries += 1) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag:'wx' });
      if (!mine.length) process.on('exit', () => mine.forEach(item => fs.rmSync(item, { force:true })));
      mine.push(file);
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // 刚建好还没写进去的（空的）也算有人占着。留下它的进程已经没了：删掉再占。
      let owner = '';
      try { owner = fs.readFileSync(file, 'utf8'); } catch (_) { /* 刚被删掉 */ }
      try { if (!owner || process.kill(Number(owner), 0)) return false; } catch (gone) { if (gone.code !== 'ESRCH') return false; }
      fs.rmSync(file, { force:true });
    }
  }
  return false;
}

// 让系统分配一个当前空闲的端口。以前用 51000 + pid%1000 这类固定区间，
// 并行跑测试时两个测试可能撞到同一个端口，服务端起不来，健康检查超时。
function freePortSync() {
  const script = "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{process.stdout.write(String(s.address().port));s.close();});";
  for (;;) {
    const port = Number(execFileSync(process.execPath, ['-e', script], { encoding:'utf8' }));
    if (claim(port)) return port;
  }
}

module.exports = { freePortSync };
