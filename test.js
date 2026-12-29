'use strict';
/* 自動測試：1) 胡牌判定單元測試 2) 啟動伺服器，模擬 1 真人 + 3 電腦打完整一局到結算 */
process.env.BOT_DELAY_MS = '5';
const assert = require('assert');
const { server, isWinning, buildWall, pickRonWinner } = require('./server.js');

// --- 胡牌判定 ---
assert.strictEqual(buildWall().length, 144, '144 張牌');
// 標準胡：111222333筒 444條 55萬 + 3 組面子已亮（手牌 8 張 = 2 面子 + 將）
assert.ok(isWinning([0,0,0, 1,1,1, 21,21], 3, false), '標準胡');
// 16 張全手牌：5 面子 + 將
assert.ok(isWinning([0,1,2, 3,4,5, 9,10,11, 18,19,20, 27,27,27, 31,31], 0, false), '門清胡');
// 未胡
assert.ok(!isWinning([0,1,3, 4,5,7, 9,10,12, 18,19,21, 27,28,29, 31,32], 0, false), '未胡判定');
// 哩咕哩咕八對
assert.strictEqual(isWinning([0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8], 0, true), 'ligu', '哩咕哩咕');
// 截胡：放槍者 0 的下家 1 最優先，其次 2、3；放槍者 2 時下家 3 優先於 0、1
assert.strictEqual(pickRonWinner([2, 3, 1], 0), 1, '截胡下家優先');
assert.strictEqual(pickRonWinner([3, 2], 0), 2, '截胡次近者');
assert.strictEqual(pickRonWinner([0, 1, 3], 2), 3, '截胡跨座位順序');
assert.strictEqual(pickRonWinner([1], 0), 1, '截胡單一胡家');
console.log('單元測試通過：胡牌判定、144 張牌、截胡優先序');

const PORT = 34567;
async function api(path, body) {
  const r = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, data: await r.json() };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  await new Promise(r => server.listen(PORT, '127.0.0.1', r));
  try {
    const home = await fetch(`http://127.0.0.1:${PORT}/`);
    assert.strictEqual(home.status, 200, '首頁 200');
    assert.ok((await home.text()).includes('台灣16張麻將'), '首頁內容');

    const created = await api('/api/create', { name: '測試員', settings: { base: 300, tai: 100, rounds: 1, ligu: true } });
    assert.strictEqual(created.status, 200);
    const { code, token } = created.data;
    assert.strictEqual(code.length, 6, '6 碼房間代碼');

    // 錯誤代碼加入應失敗
    const bad = await api('/api/join', { code: 'ZZZZZZ', name: '路人' });
    assert.strictEqual(bad.status, 404, '錯誤代碼 404');

    // 第二位真人加入 + 重連
    const joined = await api('/api/join', { code, name: '朋友' });
    assert.strictEqual(joined.status, 200, '朋友加入');
    const rejoin = await api('/api/join', { code, token: joined.data.token });
    assert.strictEqual(rejoin.data.seat, joined.data.seat, '重連回原座位');

    const started = await api('/api/start', { code, token });
    assert.strictEqual(started.data.view.phase, 'playing', '開局');
    const g0 = started.data.view.game;
    assert.strictEqual(g0.handCounts.reduce((a,b)=>a+b,0) + g0.wallCount +
      g0.flowers.flat().length, 144, '牌數總和 144');
    // 不外洩他人暗牌：view 只有 myHand
    assert.ok(!('hands' in g0), '不外洩他人手牌');

    // 模擬兩位真人自動打牌（能胡就胡、能宣告就過、輪到就打第一張），直到本局結算
    const humans = [{ token }, { token: joined.data.token }];
    let discards = 0, finished = false;
    for (let step = 0; step < 3000 && !finished; step++) {
      for (const h of humans) {
        const st = await api(`/api/state?code=${code}&token=${h.token}`);
        const v = st.data.view;
        if (v.phase === 'handEnd' || v.phase === 'gameEnd') { finished = true; break; }
        const g = v.game;
        if (g.myClaims) {
          const type = g.myClaims.acts.includes('win') ? 'win' : 'pass';
          await api('/api/action', { code, token: h.token, type: 'claim', claimType: type });
        } else if (g.current === v.mySeat && g.turnPhase === 'discard') {
          if (g.canSelfWin) {
            await api('/api/action', { code, token: h.token, type: 'selfWin' });
          } else {
            const r = await api('/api/action', { code, token: h.token, type: 'discard', tile: g.myHand[0] });
            if (r.status === 200) discards++;
          }
        }
      }
      await sleep(10);
    }
    assert.ok(finished, '一局打到結算');
    const final = await api(`/api/state?code=${code}&token=${token}`);
    const fv = final.data.view;
    console.log(`模擬對局完成：真人棄牌 ${discards} 次，結算類型=${fv.game.result.type}，` +
      `分數=${fv.game.scores.join('/')}`);
    assert.strictEqual(fv.game.scores.reduce((a,b)=>a+b,0), 0, '分數總和為 0（零和）');
    if (fv.game.result.type === 'win') {
      for (const w of fv.game.result.winners)
        console.log(`  胡家座位${w.seat} ${w.selfDraw?'自摸':'放槍'} ${w.taiTotal}台`);
    }
    console.log('整合測試通過');
  } finally {
    server.close();
  }
})().catch(e => { console.error('測試失敗:', e); process.exit(1); });
