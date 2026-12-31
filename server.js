'use strict';
/* 台灣16張麻將 — 伺服器權威版（純 Node，無外部相依）
   牌編碼: 0-8 筒1-9, 9-17 條1-9, 18-26 萬1-9, 27-30 東南西北, 31-33 中發白, 34-41 花(春夏秋冬梅蘭竹菊)
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const BOT_DELAY = Number(process.env.BOT_DELAY_MS || 1000);
// 開局動畫（骰子→開門→四張一輪發牌→補花）最長約 5.8 秒：這段時間電腦不動作、
// 真人出牌/宣告倒數也不開始，等大家看完抓牌才開始打。前端輪詢延遲另由電腦
// 原本約 1 秒節奏吸收。可用 OPENING_ANIM_MS 調整（測試設 0）。
const OPENING_ANIM_MS = (() => { const v = Number(process.env.OPENING_ANIM_MS ?? 5900);
  return Number.isFinite(v) && v >= 0 ? v : 5900; })();
function openingWaitMs(g, now = Date.now()) {
  return g && g.openingReadyAt ? Math.max(0, g.openingReadyAt - now) : 0;
}
// 補花/槓牌節奏：每補一張花停 1 秒並喊一次「補花」（連補逐張喊）；槓牌補牌
// 也要等「槓」喊完（補到花則槓→補花逐聲喊）才可出牌。停頓期間電腦不動作、
// 真人出牌/宣告倒數不跑、真人也不能搶先打牌/自摸/槓/咪機/宣告。最後一聲
// 之後再加緩衝（正式 0.8 秒）吸收前端 700ms 輪詢延遲與語音長度，避免剛喊完
// 就出牌、棄牌牌名與補花/槓聲互相取消而聽不到。可用 FLOWER_DELAY_MS 調整
// （測試縮短，正式預設 1000，緩衝隨之等比例縮短）。
const FLOWER_DELAY_MS = (() => { const v = Number(process.env.FLOWER_DELAY_MS ?? 1000);
  return Number.isFinite(v) && v >= 0 ? v : 1000; })();
function flowerWaitMs(g, now = Date.now()) {
  return g && g.flowerReadyAt ? Math.max(0, g.flowerReadyAt - now) : 0;
}
function paceWaitMs(g, now = Date.now()) {
  return Math.max(openingWaitMs(g, now), flowerWaitMs(g, now));
}
const VOICE_BUFFER_MS = Math.round(FLOWER_DELAY_MS * 0.8); // 最後一聲喊完後的緩衝
const rooms = new Map();
const WINDS = ['東', '南', '西', '北'];
const TILE_NAMES = [];
for (let i = 1; i <= 9; i++) TILE_NAMES.push(i + '筒');
for (let i = 1; i <= 9; i++) TILE_NAMES.push(i + '條');
for (let i = 1; i <= 9; i++) TILE_NAMES.push(i + '萬');
TILE_NAMES.push('東風', '南風', '西風', '北風', '紅中', '發財', '白板',
  '春', '夏', '秋', '冬', '梅', '蘭', '竹', '菊');

function uid() { return crypto.randomBytes(16).toString('hex'); }
function roomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c;
  do { c = Array.from({ length: 6 }, () => chars[crypto.randomInt(chars.length)]).join(''); }
  while (rooms.has(c));
  return c;
}
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function buildWall() {
  const w = [];
  for (let t = 0; t < 34; t++) for (let k = 0; k < 4; k++) w.push(t);
  for (let t = 34; t < 42; t++) w.push(t);
  return shuffle(w); // 144 張
}
const sortHand = h => h.sort((a, b) => a - b);


/* ---------- 擲骰開門（台灣三顆骰子） ----------
   莊家擲 3 顆骰子，總和 sum（3–18）：
   1) 從莊家起依出牌順序（莊家算第 1 家）數 sum 家，數到的那家開他面前的牌牆。
      即 offset=(sum-1)%4，openingSeat=(dealer+offset)%4：
      sum 5/9/13/17 → 莊家自己；6/10/14/18 → 下家；3/7/11/15 → 對家；4/8/12/16 → 上家。
   2) 從該家牌牆的右邊（以該玩家自己的右手邊為準）數 sum 墩，在那裡開門摸牌。
      stack 為 1-based（右邊第 sum 墩），stackIndex=sum-1（0-based，供前端定位）。 */
function openingForSum(dealer, sum) {
  const offset = (sum - 1) % 4;
  return { seat: (dealer + offset) % 4, stack: sum, stackIndex: sum - 1, sum };
}
function rollDice(dealer) {
  const dice = [0, 0, 0].map(() => crypto.randomInt(6) + 1);
  const sum = dice.reduce((a, b) => a + b, 0);
  return { dice, opening: openingForSum(dealer, sum) };
}
/* 門風/正花由骰子決定：從莊家數總和家，數到的開門家是東，
   依出牌順序輪轉南、西、北。例：莊家骰 14 點，開門家是下家（東），
   莊家是北，正花冬/菊、門風北風。圈風仍依 windRound，不受骰子影響。 */
function seatWindOf(game, seat) {
  const eastSeat = game.opening ? game.opening.seat : (game.dealer || 0);
  return (seat - eastSeat + 4) % 4; // 0東 1南 2西 3北
}
function counts(hand) {
  const c = new Array(34).fill(0);
  for (const t of hand) if (t < 34) c[t]++;
  return c;
}

/* ---------- 胡牌判定：5 面子 + 1 將（已亮面子計入） ---------- */
function canFormSets(c, setsNeeded) {
  if (setsNeeded === 0) return c.every(v => v === 0);
  let i = c.findIndex(v => v > 0);
  if (i === -1) return setsNeeded === 0;
  // 刻子
  if (c[i] >= 3) {
    c[i] -= 3;
    if (canFormSets(c, setsNeeded - 1)) { c[i] += 3; return true; }
    c[i] += 3;
  }
  // 順子（僅數牌）
  if (i < 27 && i % 9 <= 6 && c[i + 1] > 0 && c[i + 2] > 0) {
    c[i]--; c[i + 1]--; c[i + 2]--;
    if (canFormSets(c, setsNeeded - 1)) { c[i]++; c[i + 1]++; c[i + 2]++; return true; }
    c[i]++; c[i + 1]++; c[i + 2]++;
  }
  return false;
}
function isWinning(hand, meldCount, ligu) {
  const c = counts(hand);
  if (ligu && meldCount === 0) {
    // 哩咕哩咕：八對（16 張，含摸入 17 張時其中一組三張視為一對+單吊？採嚴格八對+將）
    const pairs = c.filter(v => v >= 2).length;
    const total = hand.filter(t => t < 34).length;
    if (total === 17 && pairs === 8) return 'ligu';
  }
  const setsNeeded = 5 - meldCount;
  if (setsNeeded < 0) return false;
  for (let p = 0; p < 34; p++) {
    if (c[p] >= 2) {
      c[p] -= 2;
      const cc = c.slice();
      if (canFormSets(cc, setsNeeded)) { c[p] += 2; return 'standard'; }
      c[p] += 2;
    }
  }
  return false;
}

/* 聽牌提示（只算自己）：手牌為等待張數（16-3*副露）時，
   逐一試 34 種牌，胡得了就是聽的牌；剩餘張數 = 4 - 自己手牌
   - 四家棄牌 - 四家副露（看得到的都扣掉，估計值）。 */
function visibleCounts(room, seat, hand) {
  const g = room.game;
  const visible = counts(hand);
  for (let s = 0; s < 4; s++) {
    for (const t of g.discards[s]) if (t < 34) visible[t]++;
    for (const m of g.melds[s]) {
      if (s !== seat && m.type === 'ankan') continue; // 他人暗槓看不到，不扣剩餘張數以免洩漏
      for (const t of m.tiles) if (t < 34) visible[t]++;
    }
  }
  return visible;
}
function hypotheticalWaitTai(room, seat, hand, tile) {
  // 以目前莊家/連莊、門風、圈風、花、副露、咪機狀態試算胡這張的台數。
  // tai = 閒家放槍台數；taiRonDealer = 莊家放槍台數（閒家胡莊家時，
  // 結算另加莊家/連莊台，連n拉n=2n+1；自己是莊家時 calcTai 已含莊家台，不重複加）；
  // taiSelf = 自摸台數（門清/自摸/平胡等會不同）。前端依目前情境只顯示其中一種：
  // 自己回合摸牌顯示自摸台，別人打牌顯示該放槍者（莊家/閒家）的放槍台。
  // 海底/槓上/搶槓等時機台無法預知，不列入試算。
  const g = room.game;
  const winType = isWinning(hand.concat(tile), g.melds[seat].length, room.settings.ligu);
  if (!winType) return { tai: 0, taiRonDealer: 0, taiSelf: 0 };
  const original = g.hands[seat];
  try {
    g.hands[seat] = hand.concat(tile);
    const tai = calcTai(room, seat, winType, false, { tile }).total;
    const dealerExtra = (Number.isInteger(g.dealer) && seat !== g.dealer)
      ? 1 + (g.dealerStreak || 0) * 2 : 0;
    return {
      tai,
      taiRonDealer: tai + dealerExtra,
      taiSelf: calcTai(room, seat, winType, true, { tile }).total,
    };
  } finally { g.hands[seat] = original; }
}
function waitsForHand(room, seat, hand, visible) {
  const waits = [];
  for (let t = 0; t < 34; t++) {
    if (isWinning(hand.concat(t), room.game.melds[seat].length, room.settings.ligu))
      waits.push({ tile: t, remaining: Math.max(0, 4 - visible[t]),
        ...hypotheticalWaitTai(room, seat, hand, t) });
  }
  return waits;
}
function tenpaiWaits(room, seat) {
  const g = room.game;
  const hand = g.hands[seat];
  if (hand.length !== 16 - 3 * g.melds[seat].length) return [];
  return waitsForHand(room, seat, hand, visibleCounts(room, seat, hand));
}
/* 是否已聽牌（等待張數 16-3*副露，任一張進來能胡）。
   明槓家規用：明槓別人打的牌前若已聽牌，槓後補摸那張不能自摸，
   必須打牌；沒聽牌才明槓則補摸可槓上開花。自己摸到補槓、
   暗槓不受此限（即使已聽牌也可槓上自摸）。 */
function isTenpaiHand(room, seat, hand = room.game.hands[seat]) {
  const g = room.game;
  if (hand.length !== 16 - 3 * g.melds[seat].length) return false;
  for (let t = 0; t < 34; t++)
    if (isWinning(hand.concat(t), g.melds[seat].length, room.settings.ligu)) return true;
  return false;
}
function selfWinBlocked(room, seat) {
  const g = room.game;
  return !!(g && g.openKongNoSelfWinSeat === seat);
}
/* 過水胡也鎖自摸：過胡後鎖定未解除前，自己摸到鎖定組內的牌
   即使成胡也不能自摸，必須打牌（打牌即解除）。摸花補花、
   暗槓、自己補槓會先解除鎖定，所以那些補摸自摸不受影響。 */
function passWinSelfBlocked(room, seat) {
  const g = room.game;
  return !!(g && g.current === seat && g.drawnTile !== null &&
    g.drawnTile !== undefined && isWinPassLocked(g, seat, g.drawnTile));
}
function canSelfWin(room, seat) {
  const g = room.game;
  return !!(g && room.phase === 'playing' && g.current === seat &&
    g.turnPhase === 'discard' && !selfWinBlocked(room, seat) &&
    !passWinSelfBlocked(room, seat) &&
    isWinning(g.hands[seat], g.melds[seat].length, room.settings.ligu));
}
/* 打牌聽牌提示（只算自己）：手牌為待打張數時（17-3*副露張，不限是否輪到自己，
   讓玩家預選牌時也能看），
   逐一試打每一種手牌，打完聽牌才列出：打哪張、聽哪些、剩幾張。
   食替禁打的牌不列。剩餘張數扣掉看得到的牌（含剛打出的那張，
   它會進棄牌池，所以可見總數與打牌前相同）。結果依總剩餘張數
   多到少排序。輪詢頻繁，用手牌+可見牌做快取鍵避免重算。 */
function discardTenpaiHints(room, seat) {
  const g = room.game;
  if (!g || room.phase !== 'playing') return [];
  const hand = g.hands[seat];
  if (hand.length !== 17 - 3 * g.melds[seat].length) return [];
  const forbidden = (g.forbidden && g.forbidden.seat === seat) ? g.forbidden.tiles : [];
  const visible = visibleCounts(room, seat, hand);
  const key = [seat, room.settings.ligu ? 1 : 0, g.melds[seat].length,
    hand.slice().sort((a, b) => a - b).join(','), visible.join(','),
    forbidden.join(','), g.dealer, g.dealerStreak || 0, g.windRound || 0,
    g.opening ? g.opening.seat : '', (g.flowers && g.flowers[seat] || []).join(','),
    g.miji && g.miji[seat] ? 1 : 0,
    g.melds[seat].map(m => m.type + ':' + m.tiles.join('.')).join(';')].join('|');
  if (g._discardHintCache && g._discardHintCache.key === key)
    return g._discardHintCache.hints;
  const hints = [];
  for (const t of [...new Set(hand)]) {
    if (t >= 34 || forbidden.includes(t)) continue;
    const rest = hand.slice();
    rest.splice(rest.indexOf(t), 1);
    const waits = waitsForHand(room, seat, rest, visible);
    if (waits.length)
      hints.push({ discard: t, waits,
        totalRemaining: waits.reduce((sum, w) => sum + w.remaining, 0) });
  }
  hints.sort((a, b) => b.totalRemaining - a.totalRemaining ||
    b.waits.length - a.waits.length || a.discard - b.discard);
  g._discardHintCache = { key, hints };
  return hints;
}

/* 咪機：須門清（無任何吃/碰/槓副露，花牌不影響），且桌上任何一家都還沒有吃/碰/槓副露
   （8張內有人吃碰了，全桌都不可以再喊咪機），自己前 8 次摸打內、自己回合打某張後嚴格聽牌時可宣告；
   宣告即打出該張，之後鎖牌：自動摸打、不能吃碰槓（只能胡），
   胡牌+8台，未胡/流局不罰。
   資格審查：drawCounts 是各家自己的摸牌次數（莊家起手摸算第1次，
   槓後補牌也算），不是全桌總棄牌數；但吃/碰後打牌沒有摸牌，
   只看 drawCounts 會讓第 9 次以後自己的打牌仍可宣告，所以同時
   要求這次是自己第 8 次以內的打牌（ownDiscardCounts<8）。
   聽牌由 discardTenpaiHints 逐張試打後用 isWinning 嚴格判定。 */
function canDeclareMiji(room, seat) {
  const g = room.game;
  if (!g || room.phase !== 'playing' || g.current !== seat || g.turnPhase !== 'discard') return false;
  if (g.miji && g.miji[seat]) return false;
  if ((g.melds || []).some(m => (m || []).length)) return false; // 桌上任何一家有吃/碰/槓（含暗槓）副露，全桌不可咪機（花牌不算副露）
  if ((g.drawCounts[seat] || 0) > 8) return false;
  const ownDiscards = Array.isArray(g.ownDiscardCounts)
    ? (g.ownDiscardCounts[seat] || 0)
    : (g.discards[seat] || []).length;
  if (ownDiscards >= 8) return false;
  return discardTenpaiHints(room, seat).length > 0;
}
function declareMiji(room, seat, tile) {
  if (!canDeclareMiji(room, seat)) return false;
  if (!discardTenpaiHints(room, seat).some(h => h.discard === tile)) return false;
  if (!room.game.hands[seat].includes(tile)) return false;
  room.game.miji[seat] = true;
  log(room, room.players[seat].name + ' 宣告咪機！');
  if (doDiscard(room, seat, tile)) {
    // 宣告事件：前端跳大橫幅+喊「咪機」；seq/at 避免重連重播舊宣告
    const g = room.game;
    g.mijiSeq = (g.mijiSeq || 0) + 1;
    g.mijiEvent = { seat, name: room.players[seat].name,
      handNumber: g.handNumber, seq: g.mijiSeq, at: Date.now() };
    return true;
  }
  room.game.miji[seat] = false; // 打牌失敗不留下咪機狀態
  return false;
}

/* 聽牌宣告：自己回合打某張後聽牌即可宣告（不限門清/副露/次數），
   宣告後鎖牌不能換牌：自動摸打、不能吃碰槓、可胡直接胡不能過水，胡牌+1台。 */
function canDeclareTing(room, seat) {
  const g = room.game;
  if (!g || room.phase !== 'playing' || g.current !== seat || g.turnPhase !== 'discard') return false;
  if ((g.miji && g.miji[seat]) || (g.tingDeclared && g.tingDeclared[seat])) return false;
  return discardTenpaiHints(room, seat).length > 0;
}
function declareTing(room, seat, tile) {
  if (!canDeclareTing(room, seat)) return false;
  if (!discardTenpaiHints(room, seat).some(h => h.discard === tile)) return false;
  if (!room.game.hands[seat].includes(tile)) return false;
  if (!Array.isArray(room.game.tingDeclared)) room.game.tingDeclared = [false,false,false,false];
  room.game.tingDeclared[seat] = true;
  log(room, room.players[seat].name + ' 宣告聽牌！');
  if (doDiscard(room, seat, tile)) {
    setTimeout(() => callEvent(room, seat, '聽牌'), 350).unref?.(); // 打出牌後再喊聽牌
    return true;
  }
  room.game.tingDeclared[seat] = false;
  return false;
}
function isLockedDeclared(g, seat) {
  return !!((g.miji && g.miji[seat]) || (g.tingDeclared && g.tingDeclared[seat]));
}

/* 平胡：門清也有、非門清也有（吃牌副露可以，碰/槓副露非順子不行）、
   放槍胡（非自摸）、五組全順子、將為數牌、無字牌、無花牌、非獨聽 */
function isPinghu(room, seat, selfDraw, winTile) {
  const g = room.game;
  if (selfDraw) return false;
  if (g.melds[seat].some(m => m.type !== 'chow')) return false; // 副露須全為吃牌順子
  if (((g.flowers && g.flowers[seat]) || []).length) return false;
  const hand = g.hands[seat];
  if (hand.some(t => t >= 27)) return false;
  // 全順子+數牌將：逐一試將，剩下必須能全拆順子
  const c = counts(hand);
  let ok = false;
  for (let pair = 0; pair < 27 && !ok; pair++) {
    if (c[pair] < 2) continue;
    const cc = c.slice(); cc[pair] -= 2; let good = true;
    for (let i = 0; i < 27; i++) {
      while (cc[i] > 0) {
        if (i % 9 > 6 || cc[i+1] < cc[i] || cc[i+2] < cc[i]) { good = false; break; }
        const n = cc[i]; cc[i] -= n; cc[i+1] -= n; cc[i+2] -= n;
      }
      if (!good) break;
    }
    if (good && cc.every(v => v === 0)) ok = true;
  }
  if (!ok) return false;
  // 非獨聽：拿掉胡牌張後，能胡的牌種 >=2
  if (winTile !== undefined && winTile !== null) {
    const before = hand.slice();
    const idx = before.indexOf(winTile);
    if (idx >= 0) before.splice(idx, 1);
    let waits = 0;
    for (let t = 0; t < 27; t++) if (isWinning(before.concat(t), g.melds[seat].length, false)) waits++;
    if (waits < 2) return false;
  }
  return true;
}

/* 獨聽台：單吊 / 邊張 / 中洞各 1 台，最多只計一種。
   先拿掉胡牌張還原聽牌型，必須只有一種牌能胡（獨聽）才計；
   兩頭聽、雙碰等多種等待不計。再枚舉胡牌拆解，依胡牌張在
   拆解中的角色分類：補成將=單吊、12聽3或89聽7=邊張、
   嵌張聽中間=中洞。同一手有多種拆解也只回傳一種。 */
function winningWaitTai(room, seat, winTile) {
  const g = room.game;
  const hand = g.hands[seat];
  if (!Number.isInteger(winTile) || winTile < 0 || winTile >= 34) return null;
  const idx = hand.indexOf(winTile);
  if (idx < 0) return null;
  const before = hand.slice();
  before.splice(idx, 1);
  const meldCount = g.melds[seat].length;
  const waits = [];
  for (let t = 0; t < 34; t++)
    if (isWinning(before.concat(t), meldCount, !!(room.settings && room.settings.ligu))) waits.push(t);
  if (waits.length !== 1 || waits[0] !== winTile) return null;

  const beforeCounts = counts(before);
  const found = new Set();
  const collectSets = (c, setsNeeded, sets, out) => {
    if (setsNeeded === 0) {
      if (c.every(v => v === 0)) out.push(sets.slice());
      return;
    }
    const i = c.findIndex(v => v > 0);
    if (i < 0) return;
    if (c[i] >= 3) {
      c[i] -= 3; sets.push([i, i, i]);
      collectSets(c, setsNeeded - 1, sets, out);
      sets.pop(); c[i] += 3;
    }
    if (i < 27 && i % 9 <= 6 && c[i + 1] > 0 && c[i + 2] > 0) {
      c[i]--; c[i + 1]--; c[i + 2]--; sets.push([i, i + 1, i + 2]);
      collectSets(c, setsNeeded - 1, sets, out);
      sets.pop(); c[i]++; c[i + 1]++; c[i + 2]++;
    }
  };

  const c = counts(hand);
  const setsNeeded = 5 - meldCount;
  if (setsNeeded < 0) return null;
  for (let pair = 0; pair < 34; pair++) {
    if (c[pair] < 2) continue;
    const rest = c.slice();
    rest[pair] -= 2;
    const decompositions = [];
    collectSets(rest, setsNeeded, [], decompositions);
    for (const sets of decompositions) {
      if (pair === winTile && beforeCounts[winTile] === 1) found.add('單吊');
      for (const set of sets) {
        if (!set.includes(winTile) || set[0] === set[1]) continue; // 只看順子
        const rank = winTile % 9 + 1;
        const startRank = set[0] % 9 + 1;
        if ((startRank === 1 && rank === 3) || (startRank === 7 && rank === 7))
          found.add('邊張');
        else if (winTile === set[1]) found.add('中洞');
      }
    }
  }
  // 多種拆解同時成立時只計一種（台數相同，名稱優先序固定）
  for (const name of ['單吊', '邊張', '中洞']) if (found.has(name)) return name;
  return null;
}

/* 暗刻數：暗槓算暗刻；手牌刻子算暗刻，但放槍胡的那張補成的刻子不算暗刻
   （自摸補成的算）。多種拆解取暗刻最多者。 */
function concealedPungCount(hand, melds, selfDraw, winTile) {
  let best = melds.filter(m => m.type === 'ankan').length;
  const setsNeeded = 5 - melds.length;
  if (setsNeeded < 0) return best;
  const c = counts(hand);
  const ronPungTile = (!selfDraw && Number.isInteger(winTile) && c[winTile] === 3) ? winTile : -1;
  const search = (cc, needed, pungs) => {
    if (needed === 0) {
      if (cc.every(v => v === 0)) best = Math.max(best, melds.filter(m => m.type === 'ankan').length + pungs);
      return;
    }
    const i = cc.findIndex(v => v > 0);
    if (i < 0) return;
    if (cc[i] >= 3) {
      cc[i] -= 3;
      search(cc, needed - 1, pungs + (i === ronPungTile ? 0 : 1));
      cc[i] += 3;
    }
    if (i < 27 && i % 9 <= 6 && cc[i + 1] > 0 && cc[i + 2] > 0) {
      cc[i]--; cc[i + 1]--; cc[i + 2]--;
      search(cc, needed - 1, pungs);
      cc[i]++; cc[i + 1]++; cc[i + 2]++;
    }
  };
  for (let pair = 0; pair < 34; pair++) {
    if (c[pair] < 2) continue;
    const rest = c.slice(); rest[pair] -= 2;
    search(rest, setsNeeded, 0);
  }
  return best;
}
/* ---------- 台數計算（常見台，見 README） ----------
   ctx: {tile, haidi, gangShang, qiangGang} 時機台旗標 */
function calcTai(room, seat, winType, selfDraw, ctx = {}) {
  const g = room.game;
  const list = [];
  const add = (name, tai) => { if (tai > 0) list.push({ name, tai }); };
  const melds = g.melds[seat];
  const hand = g.hands[seat];
  const allTiles = hand.concat(melds.flatMap(m => m.tiles));
  const c = counts(allTiles);
  if (winType === 'ligu') add('哩咕哩咕', 8);
  if (ctx.haidi) add('海底撈月', 1);
  if (ctx.gangShang) add('槓上開花', 1);
  if (ctx.qiangGang) add('搶槓', 1);
  if (winType === 'standard' && isPinghu(room, seat, selfDraw, ctx.tile)) add('平胡', 2);
  if (winType === 'standard') {
    const waitTai = winningWaitTai(room, seat, ctx.tile);
    if (waitTai) add(waitTai, 1); // 單吊/邊張/中洞，最多一種
  }
  if (g.miji && g.miji[seat]) add('咪機', 8); // 咪機胡牌+8台，未胡/流局不罰
  if (g.tingDeclared && g.tingDeclared[seat]) add('聽牌宣告', 1); // 聽牌宣告胡牌+1台
  if (seat === g.dealer) add((g.dealerStreak || 0) > 0 ? `莊家連${g.dealerStreak}拉${g.dealerStreak}` : '莊家', 1 + (g.dealerStreak || 0) * 2);
  const openMelds = melds.filter(m => m.type !== 'ankan');
  // 無天胡/地胡台：起手/首摸胡照正常算門清、自摸
  if (openMelds.length === 0) add('門清', 1);
  if (selfDraw) add('自摸', 1);
  if (openMelds.length === 0 && selfDraw) add('門清自摸加台', 1);
  if (!selfDraw && melds.length === 5) add('全求人', 2);
  // 花：正花每張 1 台；湊齊花槓（四季/四君子）每組只再加 1 台（兩組都齊各加 1）
  const seatWind = seatWindOf(g, seat);
  const fl = (g.flowers && g.flowers[seat]) || [];
  let flowerTai = 0;
  for (const f of fl) {
    const idx = f - 34;
    if (idx % 4 === seatWind) flowerTai += 1;
  }
  if ([34, 35, 36, 37].every(f => fl.includes(f))) flowerTai += 1;
  if ([38, 39, 40, 41].every(f => fl.includes(f))) flowerTai += 1;
  add('花', flowerTai);
  // 三元 / 四喜（台灣常見台數）：小三元4、大三元8、小四喜8、大四喜16。
  // 小/大三元不再另計三元刻；小/大四喜不再另計門風/圈風（小四喜8台總計、大四喜16台總計）。
  const dragonSets = [31, 32, 33].filter(t => c[t] >= 3).length;
  const dragonPair = [31, 32, 33].some(t => c[t] === 2);
  const windSets = [27, 28, 29, 30].filter(t => c[t] >= 3).length;
  const windPair = [27, 28, 29, 30].some(t => c[t] === 2);
  const bigFourWinds = winType === 'standard' && windSets === 4;
  const smallFourWinds = winType === 'standard' && windSets === 3 && windPair;
  if (winType === 'standard' && dragonSets === 3) add('大三元', 8);
  else if (winType === 'standard' && dragonSets === 2 && dragonPair) add('小三元', 4);
  else for (let t = 31; t <= 33; t++) if (c[t] >= 3) add(TILE_NAMES[t], 1);
  if (bigFourWinds) add('大四喜', 16);
  else if (smallFourWinds) add('小四喜', 8);
  if (!bigFourWinds && !smallFourWinds) {
    if (c[27 + seatWind] >= 3) add('門風', 1);
    if (c[27 + (g.windRound || 0)] >= 3) add('圈風', 1);
  }
  // 碰碰胡：全刻子（將除外，簡化判定：無順子可能 — 以手牌刻子結構檢查）
  if (winType === 'standard') {
    const hc = counts(hand);
    let pairs = 0, ok = true;
    for (let t = 0; t < 34; t++) {
      if (hc[t] === 2 || hc[t] === 5) pairs++;
      else if (hc[t] % 3 !== 0) { ok = false; break; }
    }
    if (ok && pairs === 1 && melds.every(m => m.type !== 'chow')) add('碰碰胡', 4);
  }
  // 三暗刻2／四暗刻5／五暗刻8（只計最高一項；暗槓算暗刻，
  // 放槍補成的刻子不算暗刻，自摸補成的算）
  if (winType === 'standard') {
    const anko = concealedPungCount(hand, melds, selfDraw, ctx.tile);
    if (anko >= 5) add('五暗刻', 8);
    else if (anko === 4) add('四暗刻', 5);
    else if (anko === 3) add('三暗刻', 2);
  }
  // 混一色 / 清一色
  const suits = new Set(allTiles.filter(t => t < 27).map(t => Math.floor(t / 9)));
  const hasHonor = allTiles.some(t => t >= 27 && t < 34);
  if (suits.size === 1 && !hasHonor) add('清一色', 8);
  else if (suits.size === 1 && hasHonor) add('混一色', 4);
  else if (suits.size === 0 && hasHonor) add('字一色', 16);
  const total = list.reduce((s, x) => s + x.tai, 0);
  return { list, total };
}

/* ---------- 房間與牌局 ---------- */
function newRoom(name, settings) {
  const code = roomCode();
  const room = {
    code,
    settings: sanitizeSettings(settings),
    phase: 'lobby', // lobby | playing | handEnd | gameEnd
    players: [null, null, null, null],
    hostSeat: 0,
    game: null,
    log: [],
    signals: [], signalSeq: 0, voice: {}, // WebRTC 語音對話 signaling（真人之間，電腦不參與）
    createdAt: Date.now(),
  };
  const token = uid();
  room.players[0] = { token, name: cleanName(name), bot: false, lastSeen: Date.now() };
  rooms.set(code, room);
  return { room, token, seat: 0 };
}
function cleanName(n) { return String(n || '').trim().slice(0, 12); }
function validPlayerName(n) {
  const name = cleanName(n);
  // 必須自己建立名字：空白或預設名「玩家」都不能入場
  return name.length > 0 && name !== '玩家' ? name : null;
}
const TIMER_SECONDS_OPTIONS = [0, 3, 4, 5, 6, 8, 10, 15, 30]; // 0 = 不限
function sanitizeTimerSeconds(v) {
  // 未提供或非法值預設 10 秒；0 明確表示不限
  if (v === undefined || v === null || v === '') return 10;
  return TIMER_SECONDS_OPTIONS.includes(Number(v)) ? Number(v) : 10;
}
function sanitizeSettings(s) {
  s = s || {};
  const base = [30, 50, 100, 200, 300, 500, 1000].includes(Number(s.base)) ? Number(s.base) : 300;
  const tai = [10, 20, 50, 100, 200].includes(Number(s.tai)) ? Number(s.tai) : 100;
  const rounds = [1, 2, 3, 4].includes(Number(s.rounds)) ? Number(s.rounds) : 1;
  return { base, tai, rounds, ligu: !!s.ligu, forceWin: !!s.forceWin,
    claimSeconds: sanitizeTimerSeconds(s.claimSeconds),
    discardSeconds: sanitizeTimerSeconds(s.discardSeconds) };
}
/* 加入前查詢房間設定：只回公開設定，不含玩家名字/token/手牌 */
function roomInfo(room) {
  const playerCount = room.players.filter(p => p && !p.bot).length;
  const botCount = room.players.filter(p => p && p.bot).length;
  // 等待室有空位、或有電腦可被真人加入時自動踢掉，都可加入
  const joinable = room.phase === 'lobby' && playerCount < 4;
  return { code: room.code, settings: sanitizeSettings(room.settings),
    phase: room.phase, playerCount, botCount, joinable,
    reason: joinable ? '' : (room.phase !== 'lobby' ? '牌局已開始，無法加入' : '房間已滿（4 人）') };
}
/* 電腦手動新增/取消（等待室、桌主操作）：不自動遞補，
   開局須真人＋電腦滿 4 位；真人加入時自動踢掉一位電腦讓位。 */
function addBot(room, seat) {
  if (room.phase !== 'lobby') return { error: '牌局已開始，不能新增電腦' };
  let target = Number.isInteger(seat) ? seat : room.players.findIndex(p => !p);
  if (target < 0 || target > 3 || room.players[target]) return { error: '這個座位不是空位' };
  const used = new Set(room.players.filter(p => p && p.bot).map(p => p.name));
  let n = 1; while (used.has('電腦' + n)) n++;
  room.players[target] = { token: uid(), name: '電腦' + n, bot: true };
  log(room, room.players[target].name + ' 加入牌桌（桌主手動新增）');
  return { ok: true, seat: target };
}
function removeBot(room, seat) {
  if (room.phase !== 'lobby') return { error: '牌局已開始，不能取消電腦' };
  const target = Number.isInteger(seat) ? seat
    : room.players.map((p, i) => p && p.bot ? i : -1).filter(i => i >= 0).pop();
  if (target === undefined || target < 0 || target > 3 || !room.players[target] || !room.players[target].bot)
    return { error: '這個座位不是電腦' };
  log(room, room.players[target].name + ' 已被取消');
  room.players[target] = null;
  return { ok: true, seat: target };
}
function seatOf(room, token) {
  return room.players.findIndex(p => p && p.token === token);
}
/* 斷線顯示：真人靠前端每 700ms 輪詢 /api/state（及 action/signal）更新
   lastSeen；超過 3 秒沒消息視為斷線（他家 700ms 輪詢約 1 秒內看到）。
   手機滑掉/切背景時前端另以 sendBeacon /api/presence 立即標記
   explicitOffline，不必等 3 秒；
   下一次輪詢/action（回到前景）即清除。倒數計時不因斷線暫停，
   吃碰逾時自動過、出牌逾時自動打牌照常進行。 */
const OFFLINE_AFTER_MS = 3000;
function touchPlayer(room, seat, now = Date.now()) {
  const p = room && room.players[seat];
  if (p && !p.bot) { p.lastSeen = now; p.explicitOffline = false; p.offlineSince = null; }
  return p;
}
function setPlayerPresence(room, seat, online, seq, now = Date.now()) {
  const p = room && room.players[seat];
  if (!p || p.bot) return p;
  // seq 防競態：快速滑出又滑回時，遲到的舊 offline beacon 不能蓋掉新的 online
  if (typeof seq === 'number' && typeof p.presenceSeq === 'number' && seq < p.presenceSeq) return p;
  if (typeof seq === 'number') p.presenceSeq = seq;
  if (online) { p.lastSeen = now; p.explicitOffline = false; p.offlineSince = null; }
  else { p.explicitOffline = true; if (!p.offlineSince) p.offlineSince = now; }
  return p;
}
function isPlayerOnline(p, now = Date.now()) {
  if (!p) return false;
  if (p.bot) return true; // 電腦永遠在桌上
  if (p.explicitOffline) return false; // 背景/滑掉立即斷線，直到下次輪詢/action
  return typeof p.lastSeen === 'number' && now - p.lastSeen <= OFFLINE_AFTER_MS;
}
/* 整桌沒真人就關房：最後一位真人按離開（全變電腦/空位）立即刪除；
   真人還在座位上但全員斷線時，給 5 分鐘重連寬限（單純斷線/切 App/重新整理不會
   立刻整桌消失），逾時仍無人回來就刪除，首頁統計不再算這桌。
   解散中的房間保留給玩家看通知，但不計入統計。 */
const EMPTY_ROOM_GRACE_MS = 5 * 60 * 1000;
function humanOfflineSince(p) {
  if (p.explicitOffline) return typeof p.offlineSince === 'number' ? p.offlineSince : null;
  if (typeof p.lastSeen === 'number') return p.lastSeen + OFFLINE_AFTER_MS;
  return null;
}
function cleanupEmptyRooms(now = Date.now()) {
  let removed = 0;
  for (const [code, room] of [...rooms]) {
    const humans = room.players.filter(p => p && !p.bot);
    if (!humans.length) { rooms.delete(code); removed++; continue; }
    if (humans.some(p => isPlayerOnline(p, now))) continue;
    // 房間變空的時刻 = 最後一位真人斷線的時刻
    const sinceList = humans.map(humanOfflineSince);
    if (sinceList.some(v => v === null)) {
      if (!room._emptySince) room._emptySince = now;
      if (now - room._emptySince >= EMPTY_ROOM_GRACE_MS) { rooms.delete(code); removed++; }
      continue;
    }
    if (now - Math.max(...sinceList) >= EMPTY_ROOM_GRACE_MS) { rooms.delete(code); removed++; }
  }
  return removed;
}
/* 首頁公開統計：只回人數與桌數，不含名字/token/房號。
   線上人數只算真人（bot 不算），以 lastSeen／explicitOffline 判斷；
   遊戲中含 playing/handEnd/gameEnd（已開局、尚未解散的桌）。 */
function serverStats(now = Date.now()) {
  cleanupEmptyRooms(now);
  let onlinePlayers = 0, waitingRooms = 0, playingRooms = 0;
  for (const room of rooms.values()) {
    if (room.phase === 'dissolved') continue;
    if (room.phase === 'lobby') waitingRooms++; else playingRooms++;
    for (const p of room.players)
      if (p && !p.bot && isPlayerOnline(p, now)) onlinePlayers++;
  }
  return { onlinePlayers, totalRooms: waitingRooms + playingRooms, waitingRooms, playingRooms };
}
function log(room, msg) {
  room.log.push(msg);
  if (room.log.length > 60) room.log.shift();
}
/* 喊牌事件：吃/碰/槓/補花都產生序號事件，前端依 seq 唸出；明槓、補槓、暗槓語音統一只喊「槓」。
   不能靠副露數量推斷——補槓是碰副露轉槓、數量不變；暗槓後補花
   log 也會被蓋掉。暗槓事件不含牌名，不洩漏牌種。
   callEvents 保留最近事件佇列：槓後補摸到花時「槓」「補花」兩聲都要唸，
   只留最新一筆會被後者蓋掉（前端 700ms 輪詢可能只看到最後一筆）。 */
function callEvent(room, seat, text) {
  const g = room.game;
  g.callSeq = (g.callSeq || 0) + 1;
  g.callEvent = { seq: g.callSeq, seat, text };
  if (!Array.isArray(g.callEvents)) g.callEvents = [];
  g.callEvents.push(g.callEvent);
  if (g.callEvents.length > 20) g.callEvents.splice(0, g.callEvents.length - 20);
}
/* 棄牌牌名事件佇列：打太快時 700ms 輪詢可能只看到最後一張 lastDiscard，
   每張棄牌都留序號事件，前端依序排隊唸牌名，不漏唸。 */
/* 補花喊聲排程：每張花間隔 FLOWER_DELAY_MS 喊一次「補花」。
   第一張立即喊（startDelayMs=0 時），之後每隔 1 秒喊下一張；
   開局補花則配合開局動畫的補花階段時間點逐張喊。
   守衛：換局/結算後不再喊，避免舊喊聲漏進下一局。 */
function scheduleFlowerCalls(room, seat, count, startDelayMs = 0) {
  const g = room.game;
  for (let i = 0; i < count; i++) {
    const delay = startDelayMs + i * FLOWER_DELAY_MS;
    if (delay <= 0) { callEvent(room, seat, '補花'); continue; }
    const handNumber = g.handNumber;
    setTimeout(() => {
      if (room.game === g && room.phase === 'playing' && g.handNumber === handNumber)
        callEvent(room, seat, '補花');
    }, delay).unref?.();
  }
}
/* 設定補花/槓牌停頓：喊聲總數 =（槓 1 聲）+ 補花張數，每聲停 1 秒，
   最後一聲再加 VOICE_BUFFER_MS 緩衝才可出牌；期間 paceWaitMs 擋住
   電腦/倒數/真人動作（doDiscard 中央擋下，所有出牌路徑都等）。 */
function paceReplacement(room, seat, flowerCount, isKong) {
  const calls = (isKong ? 1 : 0) + flowerCount;
  if (!calls) return;
  const g = room.game;
  const readyAt = Date.now() + calls * FLOWER_DELAY_MS + VOICE_BUFFER_MS;
  if (!g.flowerReadyAt || readyAt > g.flowerReadyAt) {
    g.flowerReadyAt = readyAt;
    g.flowerPace = { seat, count: flowerCount, readyAt,
      kind: isKong ? (flowerCount ? 'kongFlower' : 'kong') : 'flower' };
  }
}
function discardEvent(room, seat, tile) {
  const g = room.game;
  g.discardSeq = (g.discardSeq || 0) + 1;
  if (!Array.isArray(g.discardEvents)) g.discardEvents = [];
  g.discardEvents.push({ seq: g.discardSeq, seat, tile });
  if (g.discardEvents.length > 40) g.discardEvents.splice(0, g.discardEvents.length - 40);
}

function startGame(room) {
  // 電腦改手動新增：開局前須滿 4 位（/api/start 已檢查），不再自動遞補
  // 抓位：隨機東南西北，東家莊
  const seats = shuffle([0, 1, 2, 3]); // seats[wind] = player index
  const players = room.players.slice();
  room.players = seats.map(i => players[i]);
  room.hostSeat = room.players.findIndex(p => !p.bot);
  // 抓位會重排座位，舊的語音 signaling/presence 作廢，前端會自動重新連線
  room.signals = []; room.voice = {};
  room.game = {
    dealer: 0, dealerStreak: 0, windRound: 0, handNumber: 1,
    scores: [0, 0, 0, 0], endSummaryViewed: [false,false,false,false],
    wall: [], wallFrontTaken: 0, wallTailTaken: 0, hands: [[], [], [], []], melds: [[], [], [], []],
    discards: [[], [], [], []], flowers: [[], [], [], []],
    current: 0, drawnTile: null, lastDiscard: null,
    turnPhase: 'discard', claims: null, result: null, grabbed: true,
    dice: null, opening: null,
    discardCount: 0, drawCounts: [0,0,0,0], anyOpenMeld: false, drawnInfo: null, pendingKong: null, miji: [false,false,false,false], tingDeclared: [false,false,false,false], ownDiscardCounts: [0,0,0,0], mijiEvent: null, mijiSeq: 0, callEvent: null, callEvents: [], callSeq: 0, discardEvents: [], discardSeq: 0, openKongNoSelfWinSeat: null, _botMijiDeclined: [false,false,false,false], selectedTiles: [null,null,null,null], _timer: null, _timerSeq: 0, nextHandReady: null, nextHandDeadline: null, _nextHandSeq: 0, ownTurnCounts: [0,0,0,0], pongPassLocks: [[],[],[],[]], chowBackLocks: [[],[],[],[]],
    // 抓位結果：seat index 即座位風（0東1南2西3北，抓位後 players 已依此排列），整場固定
    grabSeats: [0, 1, 2, 3], grabId: uid(),
  };
  log(room, '抓位完成：' + room.players.map((p, i) => WINDS[i] + '家 ' + p.name).join('、') + '，東家莊');
  startHand(room);
}

/* 牌牆雙端模型：g.wall 是剩餘連續一段，陣列尾端 = 摸牌端下一張（pop），
   陣列開頭 = 牌尾下一張（shift）。正常摸牌/發牌從摸牌端；補花與槓牌
   （明槓/補槓/暗槓）補牌一律從牌尾，連補到花也繼續從牌尾補。
   wallFrontTaken/wallTailTaken 是公開張數，前端據此畫兩端被抓走的墩。 */
function takeFrontTile(g) {
  g.wallFrontTaken = (g.wallFrontTaken || 0) + 1;
  return g.wall.pop();
}
function takeTailTile(g) {
  g.wallTailTaken = (g.wallTailTaken || 0) + 1;
  return g.wall.shift();
}
function drawTile(room, seat, source = 'draw') {
  const g = room.game;
  let src = source, flowerCount = 0;
  let fromTail = source === 'kong'; // 槓牌補牌直接從牌尾
  while (g.wall.length > 0) {
    const t = fromTail ? takeTailTile(g) : takeFrontTile(g);
    if (t >= 34) {
      clearPassLocks(g, seat); // 摸花補花解除過水碰/過水胡
      flowerCount++;
      g.flowers[seat].push(t);
      log(room, room.players[seat].name + ' 補花 ' + TILE_NAMES[t]);
      if (src === 'draw') src = 'flower';
      fromTail = true; // 補花補牌從牌尾，連花也繼續牌尾
      continue;
    }
    g.hands[seat].push(t);
    if (source !== 'deal' && (flowerCount || source === 'kong')) {
      // 補花完成（槓牌補牌含「槓」聲）才可出牌：槓後補花延後 1 秒喊，
      // 先讓「槓」喊完，再逐張喊補花，最後加緩衝
      paceReplacement(room, seat, flowerCount, source === 'kong');
      if (flowerCount) scheduleFlowerCalls(room, seat, flowerCount,
        source === 'kong' ? FLOWER_DELAY_MS : 0);
    }
    if (src !== 'deal') {
      g.drawCounts[seat]++;
      g.drawnInfo = { seat, tile: t, source: src, fromTail, wallAfter: g.wall.length,
        drawNumber: g.drawCounts[seat], discardCount: g.discardCount, anyOpenMeld: g.anyOpenMeld };
    }
    return t;
  }
  if (source !== 'deal' && (flowerCount || source === 'kong')) {
    paceReplacement(room, seat, flowerCount, source === 'kong');
    if (flowerCount) scheduleFlowerCalls(room, seat, flowerCount,
      source === 'kong' ? FLOWER_DELAY_MS : 0);
  }
  return null;
}
/* 開局補花：發牌先不補，莊家多摸後由莊家先補、再依序下家/對家/上家，
   每家把手上花牌逐張從牌尾補（補到花再從牌尾補），補完才換下一家。
   莊家摸入牌若是花，補進來的牌就是摸入牌（自摸算槓上開花）。 */
function openingFlowerReplacement(room) {
  const g = room.game;
  let dealerDrawn = g.drawnTile, dealerDrawnFromFlower = false;
  const flowerCounts = [0, 0, 0, 0]; // 各家開局補花張數（逐張延遲喊聲用）
  g.openingReplacements = [[], [], [], []]; // 開局補花換牌紀錄（只送本人，前端逐張翻開用）
  for (let k = 0; k < 4; k++) {
    const seat = (g.dealer + k) % 4;
    let i = 0;
    while (i < g.hands[seat].length) {
      const t = g.hands[seat][i];
      if (t < 34) { i++; continue; }
      g.hands[seat].splice(i, 1);
      g.flowers[seat].push(t); flowerCounts[seat]++;
      log(room, room.players[seat].name + ' 補花 ' + TILE_NAMES[t]);
      const isDealerDrawn = seat === g.dealer && t === dealerDrawn &&
        g.hands[seat].filter(x => x === t).length < 1;
      let repl = takeTailTile(g), curFlower = t;
      while (repl !== undefined && repl >= 34) {
        g.openingReplacements[seat].push({ flower: curFlower, replacement: repl });
        g.flowers[seat].push(repl); flowerCounts[seat]++;
        log(room, room.players[seat].name + ' 補花 ' + TILE_NAMES[repl]);
        curFlower = repl;
        repl = takeTailTile(g);
      }
      if (repl === undefined) break;
      g.openingReplacements[seat].push({ flower: curFlower, replacement: repl });
      g.hands[seat].push(repl);
      if (isDealerDrawn) { dealerDrawn = repl; dealerDrawnFromFlower = true; }
    }
  }
  g.drawnTile = dealerDrawn;
  g.drawCounts[g.dealer]++;
  g.drawnInfo = { seat: g.dealer, tile: dealerDrawn,
    source: dealerDrawnFromFlower ? 'flower' : 'initial', fromTail: dealerDrawnFromFlower,
    wallAfter: g.wall.length, drawNumber: g.drawCounts[g.dealer],
    discardCount: g.discardCount, anyOpenMeld: g.anyOpenMeld };
  g.openingFlowerCounts = flowerCounts;
  return dealerDrawn;
}
/* 自摸時機台旗標：海底撈月/槓上開花（無天胡/地胡） */
function selfDrawContext(room, seat) {
  const g = room.game, d = g.drawnInfo || {};
  return {
    tile: d.tile,
    haidi: d.wallAfter !== undefined && d.wallAfter <= 16,
    gangShang: d.source === 'kong' || d.source === 'flower',
  };
}

function startHand(room) {
  const g = room.game;
  // 莊家擲三顆骰子決定開門位置（每局重新擲）
  const rolled = rollDice(g.dealer);
  g.dice = rolled.dice;
  g.opening = rolled.opening;
  g.wall = buildWall();
  g.wallFrontTaken = 0; g.wallTailTaken = 0; // 牌牆雙端：正常摸牌走前端、補花/槓牌補牌走牌尾
  g.hands = [[], [], [], []];
  g.melds = [[], [], [], []];
  g.discards = [[], [], [], []];
  g.flowers = [[], [], [], []];
  g.lastDiscard = null;
  g.claims = null;
  g.result = null;
  g.scoresAtHandStart = g.scores.slice(); // 本局開始分數，結算算本局得分差（本機戰績用）
  g.discardCount = 0; g.drawCounts = [0,0,0,0]; g.anyOpenMeld = false;
  g.drawnInfo = null; g.pendingKong = null; g.forbidden = null; g.miji = [false,false,false,false]; g.tingDeclared = [false,false,false,false];
  g._botMijiDeclined = [false,false,false,false]; // 電腦每局只決定一次是否咪機
  g.ownDiscardCounts = [0,0,0,0]; // 各家自己的打牌次數（咪機8張窗口；被吃碰走的棄牌也算）
  g.mijiEvent = null; // 本局咪機宣告事件（mijiSeq 跨局遞增不重置）
  g.callEvent = null; g.callEvents = []; g.discardEvents = []; // 本局喊牌/棄牌事件（seq 跨局遞增不重置）
  g.openKongNoSelfWinSeat = null; // 明槓前已聽牌者，本次補摸不能自摸
  g.selectedTiles = [null,null,null,null]; g._timer = null; g._claimsSince = null;
  g.nextHandReady = null; g.nextHandDeadline = null; // 新局開始，清除上一局同意狀態
  g.ownTurnCounts = [0,0,0,0]; // 各家自己的摸牌回合數（碰後同回合不可補槓，下一輪自己摸牌才可）
  g.pongPassLocks = [[],[],[],[]]; // 過水碰：過碰同張牌在自己下次打牌前不可再碰
  g.chowBackLocks = [[],[],[],[]]; // 同輪吃回鎖：棄牌當下與棄牌成順的搭子組合，本輪不可用同一搭子吃
  g.winPassLocks = [[],[],[],[]]; // 過水胡：過胡時整組聽牌在解除前都不可再胡
  g.endSummaryViewed = [false,false,false,false]; // 最後一局先看胡牌結算，按下一步才看總結（各家獨立、伺服器同步）
  // 發牌 16 張（先不補花，花牌留在手上）：四張一輪、莊家起依序，
  // 每家一次抓四張（與前端開局動畫一致）；記錄各家四批牌，
  // playerView 只把本人那份送出，讓本人每抓四張就看得到牌面。
  g.dealBatches = [[], [], [], []];
  for (let round = 0; round < 4; round++)
    for (let k = 0; k < 4; k++) {
      const seat = (g.dealer + k) % 4, batch = [];
      for (let i = 0; i < 4; i++) { const t = takeFrontTile(g); batch.push(t); g.hands[seat].push(t); }
      g.dealBatches[seat].push(batch);
    }
  // 莊家多摸一張先打
  g.current = g.dealer;
  g.ownTurnCounts[g.dealer]++;
  g.drawnTile = takeFrontTile(g);
  g.dealerExtraTile = g.drawnTile; // 補花前的莊家多摸牌（本人是莊家時動畫翻開）
  g.hands[g.dealer].push(g.drawnTile);
  // 開局補花：莊家先、依序各家，補牌從牌尾
  openingFlowerReplacement(room);
  for (let s = 0; s < 4; s++) sortHand(g.hands[s]);
  g.turnPhase = 'discard';
  g.flowerReadyAt = null; g.flowerPace = null;
  // 開局補花逐張停 1 秒喊「補花」：配合前端動畫補花階段（約開局後 5.1 秒起，抓完停頓看完整手牌後，
  // 莊家先、依序各家、每張間隔 1 秒），開局等待同步拉長到喊完才開始打。
  const openingFlowers = (g.openingFlowerCounts || []).reduce((a, b) => a + b, 0);
  g.openingReadyAt = Date.now() + (OPENING_ANIM_MS > 0
    ? Math.max(OPENING_ANIM_MS, 6150 + openingFlowers * FLOWER_DELAY_MS)
    : 0); // 電腦等開局動畫＋補花喊完才動作
  if (openingFlowers) {
    let at = OPENING_ANIM_MS > 0 ? 5100 : 0;
    for (let k = 0; k < 4; k++) {
      const seat = (g.dealer + k) % 4;
      const count = (g.openingFlowerCounts || [])[seat] || 0;
      if (count) { scheduleFlowerCalls(room, seat, count, at); at += count * FLOWER_DELAY_MS; }
    }
  }
  g._openingDiscardTimer = null; g._openingClaimsTimer = null;
  room.phase = 'playing';
  log(room, `${WINDS[g.windRound]}圈第${g.handNumber}局，莊家 ${room.players[g.dealer].name}` +
    (g.dealerStreak ? `（連${g.dealerStreak}）` : ''));
  log(room, `莊家擲骰 ${g.dice.join('+')}=${g.opening.sum}，開東家` +
    `（${room.players[g.opening.seat].name}）牌牆，右邊數 ${g.opening.stack} 墩開門；` +
    `門風：` + room.players.map((p, s) => WINDS[seatWindOf(g, s)] + ' ' + p.name).join('、'));
  maybeBotAct(room);
}

function nextDraw(room) {
  const g = room.game;
  g.openKongNoSelfWinSeat = null;
  g.current = (g.current + 1) % 4;
  if (g.wall.length <= 16) { // 留 16 張流局（常見規則）
    endHandDraw(room);
    return;
  }
  if (!Array.isArray(g.ownTurnCounts)) g.ownTurnCounts = [0,0,0,0];
  g.ownTurnCounts[g.current]++; // 新一輪自己摸牌：上一輪碰的牌此時才可補槓
  if (g.claimedMeldSeat === g.current) g.claimedMeldSeat = null; // 自己摸牌後才可補槓
  const t = drawTile(room, g.current);
  if (t === null) { endHandDraw(room); return; }
  g.drawnTile = t;
  g.turnPhase = 'discard';
  maybeBotAct(room);
  maybeAutoMiji(room);
  maybeAutoForceWin(room);
}
/* ---------- 出牌 / 吃碰宣告倒數（伺服器權威） ----------
   開桌可設定 claimSeconds（吃碰槓胡回應）與 discardSeconds（出牌），
   預設各 10 秒，0 = 不限。真人逾時：宣告視為過、出牌自動打出；
   電腦維持原本約 1 秒節奏，不受倒數影響。 */
function timerSeconds(room, kind) {
  const st = room.settings || {};
  return sanitizeTimerSeconds(kind === 'claims' ? st.claimSeconds : st.discardSeconds);
}
function setGameTimer(room, kind, seat) {
  const g = room.game;
  const seconds = timerSeconds(room, kind);
  if (!seconds) { g._timer = null; return null; }
  const timer = { kind, seat: seat === undefined ? null : seat, seconds,
    deadline: Date.now() + seconds * 1000, seq: ++g._timerSeq };
  g._timer = timer;
  return timer;
}
function clearGameTimer(room, kind) {
  const g = room.game;
  if (g && g._timer && (!kind || g._timer.kind === kind)) g._timer = null;
}
function autoDiscardTile(room, seat) {
  const g = room.game;
  const hand = g.hands[seat] || [];
  const forbidden = (g.forbidden && g.forbidden.seat === seat) ? g.forbidden.tiles : [];
  const legal = t => t !== null && t !== undefined && hand.includes(t) && !forbidden.includes(t);
  // 優先打摸入的牌；沒有摸入牌（吃/碰後）打已選取的牌；再不行打最後一張合法牌（避開食替）
  if (legal(g.drawnTile)) return g.drawnTile;
  const selected = g.selectedTiles && g.selectedTiles[seat];
  if (legal(selected)) return selected;
  for (let i = hand.length - 1; i >= 0; i--) if (legal(hand[i])) return hand[i];
  return hand.length ? hand[hand.length - 1] : null;
}
function timeoutDiscard(room, seat) {
  const g = room.game;
  if (!g || room.phase !== 'playing' || g.turnPhase !== 'discard' || g.current !== seat) return false;
  if (paceWaitMs(g) > 0) { armDiscardTimer(room); return false; } // 補花/槓牌/開局停頓中不自動打，結束才重新計時
  if (room.players[seat] && room.players[seat].bot) return false;
  const tile = autoDiscardTile(room, seat);
  if (tile === null || tile === undefined) return false;
  log(room, room.players[seat].name + ' 出牌逾時，自動打出 ' + TILE_NAMES[tile]);
  return doDiscard(room, seat, tile);
}
function armDiscardTimer(room) {
  const g = room.game;
  if (!g || room.phase !== 'playing' || g.turnPhase !== 'discard') return;
  const seat = g.current;
  if (!room.players[seat] || room.players[seat].bot) { clearGameTimer(room, 'discard'); return; }
  const wait = paceWaitMs(g);
  if (wait > 0) { // 開局動畫/補花停頓期間不跑出牌倒數，結束才開始計時
    clearGameTimer(room, 'discard');
    if (!g._openingDiscardTimer) {
      g._openingDiscardTimer = setTimeout(() => {
        g._openingDiscardTimer = null;
        if (room.game === g && room.phase === 'playing' && g.turnPhase === 'discard')
          armDiscardTimer(room);
      }, wait).unref?.() || true;
    }
    return;
  }
  const timer = setGameTimer(room, 'discard', seat);
  if (!timer) return;
  const seq = timer.seq;
  setTimeout(() => {
    if (room.game === g && g._timer && g._timer.seq === seq &&
        g.turnPhase === 'discard' && g.current === seat)
      timeoutDiscard(room, seat);
  }, timer.seconds * 1000).unref?.();
}
function timeoutClaims(room) {
  const g = room.game;
  if (!g || room.phase !== 'playing' || g.turnPhase !== 'claims' || !g.claims) return false;
  if (paceWaitMs(g) > 0) { armClaimsTimer(room, g.claims); return false; } // 停頓中不逾時宣告
  let changed = false;
  for (const s of Object.keys(g.claims)) {
    if (!g.claims[s].response) {
      g.claims[s].response = { type: 'pass', timeout: true };
      changed = true;
      if (room.players[s] && !room.players[s].bot)
        log(room, room.players[s].name + ' 吃碰宣告逾時，視為過');
    }
  }
  clearGameTimer(room, 'claims');
  if (changed) resolveClaims(room);
  return changed;
}
function armClaimsTimer(room, claims) {
  const g = room.game;
  const wait = paceWaitMs(g);
  if (wait > 0) { // 宣告倒數同樣等開局動畫/補花停頓結束才開始
    clearGameTimer(room, 'claims');
    if (!g._openingClaimsTimer) {
      g._openingClaimsTimer = setTimeout(() => {
        g._openingClaimsTimer = null;
        if (room.game === g && room.phase === 'playing' &&
            g.turnPhase === 'claims' && g.claims === claims)
          armClaimsTimer(room, claims);
      }, wait).unref?.() || true;
    }
    return;
  }
  const timer = setGameTimer(room, 'claims', null);
  if (!timer) return;
  const seq = timer.seq;
  setTimeout(() => {
    if (room.game === g && g._timer && g._timer.seq === seq &&
        g.turnPhase === 'claims' && g.claims === claims)
      timeoutClaims(room);
  }, timer.seconds * 1000).unref?.();
}

/* 強制胡牌開關：真人摸到可自摸直接胡，不等按鈕 */
function maybeAutoForceWin(room) {
  const g = room.game;
  if (!g || !room.settings.forceWin || room.phase !== 'playing' || g.turnPhase !== 'discard') return;
  const seat = g.current;
  if (room.players[seat].bot || !canSelfWin(room, seat)) return;
  setTimeout(() => {
    if (room.phase !== 'playing' || room.game !== g || g.turnPhase !== 'discard' || g.current !== seat) return;
    if (paceWaitMs(g) > 0) { maybeAutoForceWin(room); return; }
    settleWin(room, [{ seat, selfDraw: true, from: null, tile: g.drawnTile }]);
  }, 700 + paceWaitMs(g));
}
/* 咪機鎖牌自動摸打：真人玩家摸牌後若未自摸，自動打出摸入的牌 */
function maybeAutoMiji(room) {
  const g = room.game;
  if (!g || room.phase !== 'playing' || g.turnPhase !== 'discard') return;
  const seat = g.current;
  if (!isLockedDeclared(g, seat) || room.players[seat].bot) return;
  if (canSelfWin(room, seat)) { // 咪機摸到胡牌直接自摸，不等按鈕
    setTimeout(() => {
      if (room.phase !== 'playing' || room.game !== g || g.turnPhase !== 'discard' || g.current !== seat) return;
      if (paceWaitMs(g) > 0) { maybeAutoMiji(room); return; }
      settleWin(room, [{ seat, selfDraw: true, from: null, tile: g.drawnTile }]);
    }, 700 + paceWaitMs(g));
    return;
  }
  const tile = g.drawnTile;
  setTimeout(() => {
    if (room.phase !== 'playing' || room.game !== g || g.turnPhase !== 'discard' || g.current !== seat) return;
    if (paceWaitMs(g) > 0) { maybeAutoMiji(room); return; } // 補花停頓中，等喊完再自動摸打
    doDiscard(room, seat, tile);
  }, 700 + paceWaitMs(g));
}

/* 牌牆只剩留16張時仍可暗槓/補槓，但不補牌、不能槓上自摸，
   槓成立後不打牌、直接流局。補摸若先摸到花牌還要再補一張，
   連花牌一起算；補完會低於16張時同樣不補牌、槓後直接流局。 */
function canKongReplacement(g) {
  let i = 0, flowers = 0; // 槓牌補牌從牌尾（陣列開頭），連花一起算
  while (i < g.wall.length && g.wall[i] >= 34) { flowers++; i++; }
  return g.wall.length - flowers - 1 >= 16;
}
function selfKongOptions(room, seat) {
  const g = room.game;
  if (isLockedDeclared(g, seat)) return []; // 咪機/聽牌宣告鎖牌不能槓
  // 只剩16張仍可暗槓/補槓，只是不補牌、槓後直接流局（見 finishSelfKong）
  const opts = [];
  const c = counts(g.hands[seat]);
  for (let t = 0; t < 34; t++) if (c[t] === 4) opts.push({ kind: 'ankan', tile: t });
  for (const m of g.melds[seat]) {
    // 家規：手上有三張碰了第四張（如三張七筒碰七筒），同回合不能馬上補槓，
    // 要過一輪、等下一次自己摸牌的回合才可補槓。舊副露無 pongTurn 視為早已碰好。
    const justPonged = m.pongTurn !== undefined &&
      ((g.ownTurnCounts && g.ownTurnCounts[seat]) || 0) <= m.pongTurn;
    // 補槓只能在自己摸牌後：本回合吃/碰進來的不能補槓（明槓補摸後可再槓）
    if (m.type === 'pong' && !justPonged && g.claimedMeldSeat !== seat && g.hands[seat].includes(m.tiles[0]))
      opts.push({ kind: 'addedKong', tile: m.tiles[0] });
  }
  return opts;
}

/* 食替：吃牌後不能立即打被吃的那張；用兩張小牌吃尾張時也不能打另一端
   例：5、6條吃7條，不能打4、7條；4、5條吃3條，不能打3、6條；吃中張只禁被吃張 */
function chowForbidden(tile, combo) {
  const out = [tile];
  if (combo.every(t => t < tile) && tile % 9 >= 3) out.push(tile - 3);
  if (combo.every(t => t > tile) && tile % 9 <= 5) out.push(tile + 3);
  return out;
}
/* 同輪吃回鎖（過水吃）：不是整張牌一律鎖 ±3，而是看棄牌當下
   手牌裡哪些「搭子」與棄牌組成順子，只鎖用同一組搭子吃的組合。
   例：5、6、7條打 5條，搭子 6、7 與 5 成順，本輪上家打 5條
   不能用 6、7 吃回，打 8條也不能用 6、7 吃 6、7、8。
   例：1、2、3條＋6、7條打 2條，只有搭子 1、3 與 2 成順被鎖；
   上家打 5條仍可用另一組搭子 6、7 吃 5、6、7。
   鎖定組合在自己打牌當下依手牌固定，自己下次打牌時重新計算。
   只限制吃，碰/槓/胡不受影響。電腦宣告同樣只用 doDiscard 的 acts。 */
function chowBackLockCombos(hand, tile) {
  if (tile >= 27) return [];
  const rest = hand.slice();
  const idx = rest.indexOf(tile);
  if (idx === -1) return [];
  rest.splice(idx, 1); // 只移除要打出的那一張，再看剩餘搭子
  const suitStart = Math.floor(tile / 9) * 9, r = tile % 9, out = [];
  for (let start = r - 2; start <= r; start++) {
    if (start < 0 || start > 6) continue;
    const seq = [suitStart + start, suitStart + start + 1, suitStart + start + 2];
    const pair = seq.filter(t => t !== tile);
    if (pair.every(t => rest.includes(t))) out.push(pair);
  }
  return out;
}
function chowBackLocks(g) {
  if (!Array.isArray(g.chowBackLocks) || g.chowBackLocks.length !== 4)
    g.chowBackLocks = [[], [], [], []];
  return g.chowBackLocks;
}
function isChowBackComboLocked(g, seat, combo) {
  const key = combo.slice().sort((a, b) => a - b).join(',');
  return chowBackLocks(g)[seat].some(pair =>
    Array.isArray(pair) && pair.slice().sort((a, b) => a - b).join(',') === key);
}
function allowedChowCombos(g, seat, hand, tile) {
  return chowCombos(hand, tile).filter(combo => !isChowBackComboLocked(g, seat, combo));
}
function isChowBackBlocked(g, seat, hand, tile) {
  const combos = chowCombos(hand, tile);
  return combos.length > 0 && allowedChowCombos(g, seat, hand, tile).length === 0;
}
function chowCombos(hand, tile) {
  const combos = [], r = tile % 9;
  if (r >= 2 && hand.includes(tile - 2) && hand.includes(tile - 1)) combos.push([tile - 2, tile - 1]);
  if (r >= 1 && r <= 7 && hand.includes(tile - 1) && hand.includes(tile + 1)) combos.push([tile - 1, tile + 1]);
  if (r <= 6 && hand.includes(tile + 1) && hand.includes(tile + 2)) combos.push([tile + 1, tile + 2]);
  return combos;
}
/* 過水碰：可碰卻沒碰（過／逾時／被優先權跳過／改選其他宣告）的牌，
   在解除前不能再碰同張；自己打牌、摸花補花、暗槓、自己補槓可解除
   （明槓不解除）。只限制碰，吃、槓、胡不受影響。
   電腦宣告同樣只用 doDiscard 產生的 acts。 */
function pongPassLocks(g) {
  if (!Array.isArray(g.pongPassLocks) || g.pongPassLocks.length !== 4)
    g.pongPassLocks = [[], [], [], []];
  return g.pongPassLocks;
}
function isPongPassLocked(g, seat, tile) {
  return pongPassLocks(g)[seat].includes(tile);
}
function recordPongPasses(g, entries, tile) {
  const locks = pongPassLocks(g);
  for (const [seatKey, c] of entries) {
    const seat = Number(seatKey);
    if (c.acts.includes('pong') && (!c.response || c.response.type !== 'pong') &&
        !locks[seat].includes(tile))
      locks[seat].push(tile);
  }
}
/* 過水胡：可胡卻沒胡（過／逾時／改選吃碰槓）時，不只同張，
   當下整組聽牌（例如聽2/5/8萬過5萬，2/5/8萬全鎖）在解除前
   都不能再胡（含搶槓）；鎖定集合在過胡當下固定，手牌之後
   改變不增減。自己打牌、摸花補花、暗槓、自己補槓可解除
   （明槓不解除）。胡別人的牌、搶槓、自己摸到鎖定牌自摸
   都不行，必須打牌解除。
   電腦宣告同樣只用產生的 acts。 */
function winPassLocks(g) {
  if (!Array.isArray(g.winPassLocks) || g.winPassLocks.length !== 4)
    g.winPassLocks = [[], [], [], []];
  return g.winPassLocks;
}
function isWinPassLocked(g, seat, tile) {
  return winPassLocks(g)[seat].includes(tile);
}
function recordWinPasses(g, entries, tile, room) {
  const locks = winPassLocks(g);
  for (const [seatKey, c] of entries) {
    const seat = Number(seatKey);
    if (!c.acts.includes('win') || (c.response && c.response.type === 'win')) continue;
    // 鎖整組聽牌：過胡當下手牌能胡的每一張都鎖（resolveClaims 在
    // 吃碰槓套用前呼叫，手牌仍是過胡當下的牌；無 room 時退回同張）
    const waits = room
      ? Array.from({ length: 34 }, (_, t) => t).filter(t =>
          isWinning(g.hands[seat].concat(t), g.melds[seat].length, room.settings.ligu))
      : [tile];
    for (const t of waits) if (!locks[seat].includes(t)) locks[seat].push(t);
    locks[seat].sort((a, b) => a - b);
  }
}
/* 解除過水：自己打牌、摸花補花、暗槓、自己補槓（明槓不解除） */
function clearPassLocks(g, seat) {
  pongPassLocks(g)[seat] = [];
  winPassLocks(g)[seat] = [];
}
/* 家規：明槓不能槓上家打出的牌。claimant 的上家是 (claimant + 3) % 4，
   即 discarder === (claimant + 3) % 4（等同 claimant === (discarder + 1) % 4）時不可槓；
   碰、胡不限來源，吃牌仍只限上家。電腦宣告同樣只用這裡產生的 acts。 */
function canClaimKong(discarder, claimant) {
  return claimant !== (discarder + 1) % 4;
}
function doDiscard(room, seat, tile) {
  const g = room.game;
  if (paceWaitMs(g) > 0) return false; // 開局/補花/槓牌喊聲未完，任何人（真人/電腦/逾時/咪機自動）都不能出牌
  const idx = g.hands[seat].indexOf(tile);
  if (idx === -1) return false;
  if (g.forbidden && g.forbidden.seat === seat && g.forbidden.tiles.includes(tile)) return false; // 食替
  g.forbidden = null;
  clearPassLocks(g, seat); // 自己已打牌，過水碰/過水胡解除
  chowBackLocks(g)[seat] = chowBackLockCombos(g.hands[seat], tile); // 同輪吃回鎖：只鎖棄牌當下與棄牌成順的搭子（須在移除棄牌前算）
  clearGameTimer(room, 'discard');
  if (Array.isArray(g.selectedTiles)) g.selectedTiles[seat] = null;
  if (g.openKongNoSelfWinSeat === seat) g.openKongNoSelfWinSeat = null; // 已打牌，限制結束
  g.hands[seat].splice(idx, 1);
  sortHand(g.hands[seat]);
  g.drawnTile = null;
  g.discards[seat].push(tile);
  if (!Array.isArray(g.ownDiscardCounts)) g.ownDiscardCounts = [0,0,0,0];
  g.ownDiscardCounts[seat]++;
  const di = g.drawnInfo;
  g.lastDiscard = { tile, from: seat,
    firstDiscard: g.discardCount === 0,
    lastDiscard: !!(di && di.seat === seat && di.wallAfter <= 16) };
  g.discardCount++;
  discardEvent(room, seat, tile);
  g.drawnInfo = null;
  log(room, room.players[seat].name + ' 打 ' + TILE_NAMES[tile]);
  // 計算可宣告者
  const claims = {};
  for (let s = 0; s < 4; s++) {
    if (s === seat) continue;
    const acts = [];
    if (!isWinPassLocked(g, s, tile) && isWinning(g.hands[s].concat(tile), g.melds[s].length, room.settings.ligu)) acts.push('win'); // 過水胡鎖定中不給胡
    if (isLockedDeclared(g, s)) { // 咪機/聽牌宣告鎖牌：不能吃碰槓，只能胡；可胡直接胡，不能過水
      if (acts.length) claims[s] = { acts, combos: [], response: { type: 'win', auto: true } };
      continue;
    }
    const cnt = g.hands[s].filter(t => t === tile).length;
    const noNextDraw = g.wall.length - 16 <= 3; // 可摸牌=牌牆-留16張流局；可摸<=3張時其他三家先摸、宣告者已無下一手可摸，只能胡，不能吃碰槓（明槓）；可摸>=4張才可吃碰明槓；自己回合補槓/暗槓不受此限（只剩16張仍可槓，但不補牌、槓後直接流局）
    if (!noNextDraw && cnt >= 3 && canClaimKong(seat, s)) acts.push('kong'); // 明槓不能槓上家
    if (!noNextDraw && cnt >= 2 && !isPongPassLocked(g, s, tile)) acts.push('pong'); // 過水碰鎖定中不給碰
    if (!noNextDraw && s === (seat + 1) % 4 && tile < 27) {
      const allCombos = chowCombos(g.hands[s], tile);
      const combos = allowedChowCombos(g, s, g.hands[s], tile); // 只排除被鎖的同一搭子，其他搭子可吃
      if (combos.length) {
        acts.push('chow');
        claims[s] = { acts, combos, response: null };
      } else if (allCombos.length && acts.length) {
        claims[s] = { acts, combos: [], response: null, chowBackBlocked: true };
      }
    }
    if (acts.length && !claims[s]) claims[s] = { acts, combos: [], response: null };
    else if (claims[s]) claims[s].acts = acts;
    if (room.settings.forceWin && claims[s] && acts.includes('win'))
      claims[s].response = { type: 'win', auto: true }; // 強制胡牌開關：可胡直接胡，不能過水
  }
  if (Object.keys(claims).length === 0) {
    g.claims = null;
    nextDraw(room);
  } else {
    g.claims = claims; g._autoWinDelayed = false;
    g._claimsSince = Date.now();
    g.turnPhase = 'claims';
    // 電腦宣告者稍後回應
    for (const s of Object.keys(claims)) {
      if (room.players[s].bot) setTimeout(() => botClaim(room, Number(s)), BOT_DELAY * 0.8);
    }
    // 吃碰宣告倒數（預設 10 秒，可設定，0=不限）：逾時未回應視為過
    armClaimsTimer(room, claims);
    resolveClaims(room); // 咪機自動胡：無其他可胡者時直接結算
  }
  return true;
}

/* 宣告優先權：胡 > 碰/槓 > 吃。已選的宣告若高於所有未回應者
   能選的最高優先權，立即結算，不等低優先權者（例如有人碰了，
   就跳過吃牌詢問）。胡還要等其他可胡者回應，才能判定
   一炮雙響攔胡/三響付三家。 */
function claimPriority(type) {
  return type === 'win' ? 3 : (type === 'pong' || type === 'kong') ? 2
    : type === 'chow' ? 1 : 0;
}
function canResolveClaimsEarly(claims) {
  const entries = Object.values(claims);
  const pending = entries.filter(c => !c.response);
  if (!pending.length) return true;
  const chosen = Math.max(0, ...entries.filter(c => c.response)
    .map(c => claimPriority(c.response.type)));
  if (!chosen) return false;
  const pendingMax = Math.max(0, ...pending.map(c =>
    Math.max(0, ...c.acts.map(claimPriority))));
  return chosen > pendingMax;
}
function resolveClaims(room) {
  const g = room.game;
  if (!g.claims) return;
  const entries = Object.entries(g.claims);
  if (!canResolveClaimsEarly(g.claims)) return; // 等更高/同等優先權者回應
  // 自動胡（咪機/聽牌宣告/強制胡牌）先停 1.4 秒：讓大家看清放槍的牌與「胡」標籤，再進結算
  const autoWinners = entries.filter(([, c]) => c.response && c.response.type === 'win' && c.response.auto);
  if (autoWinners.length && g._autoWinDelayed !== 'done' && !g._autoWinDelayed) {
    g._autoWinDelayed = true;
    clearGameTimer(room, 'claims');
    setTimeout(() => { for (const [seat] of autoWinners) callEvent(room, Number(seat), '胡'); }, 700).unref?.(); // 先讓棄牌名喊完
    setTimeout(() => { g._autoWinDelayed = 'done'; resolveClaims(room); }, 1400).unref?.();
    return;
  }
  // 提前結算：未回應的低優先權者視為過（吃牌面板隨 claims 清除消失）
  for (const [, c] of entries) if (!c.response) c.response = { type: 'pass', skipped: true };
  if (!(g.lastDiscard && g.lastDiscard.kongRob)) recordPongPasses(g, entries, g.lastDiscard.tile); // 過水碰
  recordWinPasses(g, entries, g.lastDiscard.tile, room); // 過水胡整組聽牌（含搶槓過胡）
  const { tile, from } = g.lastDiscard;
  const winners = entries.filter(([, c]) => c.response.type === 'win').map(([s]) => Number(s));
  const claims = g.claims;
  const ld = g.lastDiscard;
  g.claims = null;
  clearGameTimer(room, 'claims');
  if (ld.kongRob) { // 搶槓窗口
    const pending = g.pendingKong; g.pendingKong = null;
    if (winners.length) {
      removeTiles(g.hands[from], tile, 1); // 被搶走的補槓牌離開槓家手牌
      log(room, room.players[pickRonWinner(winners, from)].name + ' 搶槓胡 ' + TILE_NAMES[tile]);
      settleWin(room, [{ seat: pickRonWinner(winners, from), selfDraw: false, from, tile,
        ctx: { tile, qiangGang: true } }]);
      return;
    }
    executeAddedKong(room, pending.seat, pending.tile, false); // 無人搶槓，補槓成立（宣告時已喊）
    return;
  }
  if (winners.length) {
    // 一炮多響規則：單響正常胡；兩響只有攔胡（離放槍者最近的一家胡，放槍者只付該家）；
    // 三響三家全胡，放槍者付三家（每家各算底+台）。
    const sorted = winners.slice().sort((a,b) => ((a-from+4)%4)-((b-from+4)%4));
    let notice = null, winSeats = sorted;
    if (winners.length === 2) {
      winSeats = [sorted[0]];
      notice = `一炮雙響！${room.players[sorted[0]].name} 攔胡` +
        `（${room.players[sorted[1]].name} 也可胡，兩響只有攔胡，放槍者只付 ${room.players[sorted[0]].name}）`;
    } else if (winners.length === 3) {
      notice = `一炮三響！${sorted.map(x => room.players[x].name).join('、')} 三家全胡，放槍者付三家`;
    }
    if (notice) log(room, notice);
    settleWin(room, winSeats.map(seat => ({ seat, selfDraw: false, from, tile,
      ctx: { tile } })), notice);
    return;
  }
  const pongKong = entries.find(([, c]) => c.response.type === 'pong' || c.response.type === 'kong');
  const chow = entries.find(([, c]) => c.response.type === 'chow');
  const chosen = pongKong || chow;
  if (!chosen) { nextDraw(room); return; }
  const seat = Number(chosen[0]);
  const resp = chosen[1].response;
  g.anyOpenMeld = true;
  g.claimedMeldSeat = resp.type === 'kong' ? null : seat; // 吃/碰進來不能補槓；明槓補摸後可再槓
  // 從棄牌池移除被吃碰槓的牌
  const pool = g.discards[from];
  pool.splice(pool.lastIndexOf(tile), 1);
  g.lastDiscard = null;
  if (resp.type === 'pong') {
    removeTiles(g.hands[seat], tile, 2);
    g.melds[seat].push({ type: 'pong', tiles: [tile, tile, tile], from,
      pongTurn: (g.ownTurnCounts && g.ownTurnCounts[seat]) || 0 }); // 同回合不可補槓
    log(room, room.players[seat].name + ' 碰 ' + TILE_NAMES[tile]); callEvent(room, seat, '碰');
    g.openKongNoSelfWinSeat = null;
    g.current = seat; g.drawnTile = null; g.turnPhase = 'discard'; g.forbidden = null;
    maybeBotAct(room);
  } else if (resp.type === 'kong') {
    // 明槓前先判定是否已聽牌（手牌未動、副露未加時）；已聽牌者
    // 本次補摸不能自摸（不公開 log，避免洩漏聽牌），必須打牌。
    const wasTenpai = isTenpaiHand(room, seat);
    removeTiles(g.hands[seat], tile, 3);
    g.melds[seat].push({ type: 'kong', tiles: [tile, tile, tile, tile], from });
    log(room, room.players[seat].name + ' 明槓 ' + TILE_NAMES[tile]); callEvent(room, seat, '槓');
    g.current = seat;
    g.openKongNoSelfWinSeat = wasTenpai ? seat : null;
    g.drawnTile = drawTile(room, seat, 'kong');
    g.turnPhase = 'discard';
    maybeBotAct(room);
  } else if (resp.type === 'chow') {
    const combo = resp.combo;
    for (const t of combo) removeTiles(g.hands[seat], t, 1);
    const tiles = combo.concat(tile).sort((a, b) => a - b);
    g.melds[seat].push({ type: 'chow', tiles, from, claimed: tile }); // claimed=被吃的那張，顯示放中間
    log(room, room.players[seat].name + ' 吃 ' + TILE_NAMES[tile]); callEvent(room, seat, '吃');
    g.openKongNoSelfWinSeat = null;
    g.current = seat; g.drawnTile = null; g.turnPhase = 'discard';
    g.forbidden = { seat, tiles: chowForbidden(tile, combo) }; // 食替
    maybeBotAct(room);
  }
}
function removeTiles(hand, tile, n) {
  for (let i = 0; i < n; i++) {
    const idx = hand.indexOf(tile);
    if (idx >= 0) hand.splice(idx, 1);
  }
}

function settleWin(room, winners, notice = null) {
  // winners: [{seat, selfDraw, from, tile}]
  const g = room.game;
  const { base, tai } = room.settings;
  const details = [];
  for (const w of winners) {
    // 胡的那張：放槍/搶槓是 w.tile；自摸是剛摸入的 drawnTile（結算顯示放最右邊）
    const winningTile = w.tile ?? (w.selfDraw && g.current === w.seat ? g.drawnTile : null);
    if (!w.selfDraw) g.hands[w.seat].push(w.tile);
    const winType = isWinning(g.hands[w.seat], g.melds[w.seat].length, room.settings.ligu);
    const t = calcTai(room, w.seat, winType, w.selfDraw,
      { ...(w.ctx || {}), tile: (w.ctx && w.ctx.tile) ?? winningTile });
    let amount = base + tai * t.total;
    const payments = [];
    if (w.selfDraw) {
      for (let s = 0; s < 4; s++) {
        if (s === w.seat) continue;
        let pay = amount;
        if (s === g.dealer || w.seat === g.dealer) pay += tai * (1 + g.dealerStreak * 2);
        payments.push({ from: s, amount: pay });
        g.scores[s] -= pay; g.scores[w.seat] += pay;
      }
    } else {
      let pay = amount;
      if (w.from === g.dealer && w.seat !== g.dealer) pay += tai * (1 + g.dealerStreak * 2);
      payments.push({ from: w.from, amount: pay });
      g.scores[w.from] -= pay; g.scores[w.seat] += pay;
    }
    details.push({
      seat: w.seat, selfDraw: w.selfDraw, from: w.from ?? null, winningTile,
      hand: sortHand(g.hands[w.seat].slice()), melds: g.melds[w.seat],
      flowers: g.flowers[w.seat], taiList: t.list, taiTotal: t.total, payments,
    });
    log(room, room.players[w.seat].name + (w.selfDraw ? ' 自摸胡牌' : ' 胡牌') + `，${t.total} 台`);
  }
  g.result = { type: 'win', winners: details, notice };
  finishHand(room, winners.some(w => w.seat === g.dealer));
}
// 截胡優先序：放槍者的下家（+1）最優先，其次 +2、+3
function pickRonWinner(winnerSeats, from) {
  return winnerSeats.slice().sort((a, b) =>
    ((a - from + 4) % 4) - ((b - from + 4) % 4))[0];
}
function settleRon(room, winnerSeats, from, tile) {
  settleWin(room, winnerSeats.map(seat => ({ seat, selfDraw: false, from, tile })));
}
function endHandDraw(room) {
  const g = room.game;
  g.result = { type: 'draw' };
  log(room, '流局');
  finishHand(room, true); // 流局莊家連莊
}

/* ---------- 本局結算同意下一局 ----------
   每局（非最後一局）結算後，全體真人按「同意下一局」才開下一局；
   電腦自動同意。結算起 10 秒倒數（伺服器 deadline 為準），
   到期未全員同意也強制開下一局（setTimeout + watchdog 雙備援）。
   最後一局 gameEnd 兩階段總結流程不變，不適用同意制。 */
const NEXT_HAND_READY_SECONDS = 10;
function allNextHandReady(room) {
  const g = room.game;
  if (!g || !Array.isArray(g.nextHandReady)) return false;
  return room.players.every((p, s) => !p || p.bot || g.nextHandReady[s]);
}
function startNextHand(room, forced) {
  const g = room.game;
  if (!g || room.phase !== 'handEnd') return false; // 防同意/逾時/watchdog 重複開局
  if (forced) log(room, '結算 10 秒到期，自動開始下一局');
  nextHand(room);
  return true;
}
function maybeStartNextHand(room) {
  if (room.phase === 'handEnd' && allNextHandReady(room)) return startNextHand(room, false);
  return false;
}
function agreeNextHand(room, seat) {
  const g = room.game;
  if (!g || room.phase !== 'handEnd') return { error: '目前不是結算同意階段' };
  if (!Array.isArray(g.nextHandReady))
    g.nextHandReady = room.players.map(p => !!(p && p.bot));
  g.nextHandReady[seat] = true;
  const started = maybeStartNextHand(room);
  return { ok: true, started };
}
function armNextHandTimer(room) {
  const g = room.game;
  const seq = ++g._nextHandSeq;
  g.nextHandReady = room.players.map(p => !!(p && p.bot)); // 電腦自動同意
  g.nextHandDeadline = Date.now() + NEXT_HAND_READY_SECONDS * 1000;
  setTimeout(() => {
    if (room.game === g && g._nextHandSeq === seq && room.phase === 'handEnd' &&
        Date.now() >= g.nextHandDeadline)
      startNextHand(room, true);
  }, NEXT_HAND_READY_SECONDS * 1000).unref?.();
}
/* 結算四家手牌快照：每局結束（胡牌/流局）才附在 result.allHands，
   含各家副露（暗槓翻開）、暗牌（排序）與花牌；牌局進行中不送出，
   playerView 也只在 handEnd/gameEnd 才給 result，避免提前洩漏暗牌。 */
function settlementAllHands(room) {
  const g = room.game;
  return [0, 1, 2, 3].map(seat => ({
    seat,
    hand: sortHand((g.hands[seat] || []).slice()),
    melds: (g.melds[seat] || []).map(m => ({ ...m, tiles: m.tiles.slice() })),
    flowers: (g.flowers[seat] || []).slice(),
  }));
}
function finishHand(room, dealerStays) {
  const g = room.game;
  if (g.result) {
    g.result.allHands = settlementAllHands(room);
    // 結算剩餘牌牆：反轉後第一張是摸牌端下一張、最後一張是牌尾下一張；
    // 只附在 result，playerView 進行中不送 result，不會提前洩漏牌牆。
    g.result.remainingWall = (g.wall || []).slice().reverse();
  }
  g.turnPhase = 'end';
  g.claims = null;
  g._timer = null;
  g.nextDealerStays = dealerStays;
  // 判斷是否打完設定圈數：莊家輪完一圈且不連莊
  const willRotate = !dealerStays;
  const nextWind = g.windRound + (willRotate && g.dealer === 3 ? 1 : 0);
  if (nextWind >= room.settings.rounds) {
    room.phase = 'gameEnd';
    g.nextHandReady = null; g.nextHandDeadline = null; // 最後一局不走同意制
    g.endSummaryViewed = [false,false,false,false]; // 兩階段：先胡牌/流局結算，再看總結金額
  } else {
    room.phase = 'handEnd';
    armNextHandTimer(room); // 全員同意或 10 秒到期強制下一局
  }
  // 本機戰績事件：前端存 localStorage（不用登入），以 id 去重，
  // 同一局結算畫面重複輪詢/重連只記一次。grabId 每場牌局不同，
  // 房間代碼重用或伺服器重啟也不會與舊局撞號。
  if (g.result) {
    const startScores = g.scoresAtHandStart || g.scores;
    g.result.stats = {
      id: (g.grabId || room.code) + ':' + g.handNumber,
      gameId: g.grabId || null,
      handNumber: g.handNumber, windRound: g.windRound,
      gameEnd: room.phase === 'gameEnd',
      base: room.settings.base, tai: room.settings.tai,
      type: g.result.type,
      players: room.players.map(p => p ? { name: p.name, bot: !!p.bot } : null),
      scores: g.scores.slice(),
      scoreDelta: g.scores.map((s, i) => s - (startScores[i] || 0)),
      winners: (g.result.winners || []).map(w => ({
        seat: w.seat, selfDraw: !!w.selfDraw, from: w.from ?? null,
        taiTotal: w.taiTotal || 0, miji: !!(g.miji && g.miji[w.seat]),
      })),
      mijiDeclared: [0, 1, 2, 3].filter(s => g.miji && g.miji[s]),
    };
    if (room.phase === 'gameEnd') {
      // 最終結算保留在房間：玩家若錯過 gameEnd 輪詢（背景/斷線/桌主已重開），
      // 之後任一階段 playerView 都會再送，戰績可同步覆蓋成最終金額，不停在上一局。
      room.lastFinalStats = JSON.parse(JSON.stringify(g.result.stats));
      room.lastFinalPlayerRefs = room.players.slice();
    }
  }
}
function nextHand(room) {
  const g = room.game;
  g.nextHandReady = null; g.nextHandDeadline = null; g._nextHandSeq = (g._nextHandSeq || 0) + 1;
  if (g.nextDealerStays) {
    g.dealerStreak++;
  } else {
    g.dealer = (g.dealer + 1) % 4;
    g.dealerStreak = 0;
    if (g.dealer === 0) g.windRound++;
  }
  g.handNumber++;
  startHand(room);
}

/* ---------- 電腦玩家 ---------- */
function tileUsefulness(hand, t) {
  const c = counts(hand);
  let score = 0;
  if (c[t] >= 3) score += 8;
  else if (c[t] === 2) score += 4; // 對子權重降低，避免電腦老是往碰碰胡靠
  if (t < 27) {
    const r = t % 9;
    if (c[t - 1] && Math.floor((t - 1) / 9) === Math.floor(t / 9)) score += 3;
    if (c[t + 1] && Math.floor((t + 1) / 9) === Math.floor(t / 9)) score += 3;
    if (r >= 2 && c[t - 2]) score += 1.5;
    if (r <= 6 && c[t + 2]) score += 1.5;
    if (r === 0 || r === 8) score -= 1;
  } else {
    if (t >= 31) score += 2; // 三元留著碰
    if (c[t] === 1) score -= 2; // 孤張字牌先打
  }
  return score;
}
function botDiscardTile(room, seat) {
  const g = room.game, hand = g.hands[seat];
  const forbidden = (g.forbidden && g.forbidden.seat === seat) ? g.forbidden.tiles : [];
  const meldTypes = new Set(g.melds[seat].flatMap(m => m.tiles));
  let candidates = [...new Set(hand)].filter(t => !forbidden.includes(t));
  if (!candidates.length) candidates = [...new Set(hand)]; // 只剩禁打牌時才例外（正常局不會）
  let worst = candidates[0], worstScore = Infinity;
  for (const t of candidates) {
    let s = tileUsefulness(hand, t) + Math.random() * 0.5;
    if (meldTypes.has(t)) s += 100; // 不打與副露同種的牌（吃七條不打七條）
    if (s < worstScore) { worstScore = s; worst = t; }
  }
  return worst;
}
/* 電腦咪機節制：真人不受影響。電腦只在聽牌夠好（總剩餘 >=5 張）
   時考慮，且每局第一次遇到好聽牌只擲一次 35% 機率；擲輸就本局
   不再宣告（避免前 8 摸每回合重擲、累積到幾乎必喊）。 */
const BOT_MIJI_MIN_REMAINING = 5;
const BOT_MIJI_PROBABILITY = 0.35;
function botMijiDecision(room, seat, random = Math.random) {
  const g = room.game;
  if (!canDeclareMiji(room, seat)) return null;
  const hint = discardTenpaiHints(room, seat)
    .find(h => h.totalRemaining >= BOT_MIJI_MIN_REMAINING);
  if (!hint) return null; // 聽牌不夠好：不宣告，也不消耗本局決定機會
  if (!Array.isArray(g._botMijiDeclined)) g._botMijiDeclined = [false,false,false,false];
  if (g._botMijiDeclined[seat]) return { hint, declare: false };
  if (random() >= BOT_MIJI_PROBABILITY) {
    g._botMijiDeclined[seat] = true;
    return { hint, declare: false };
  }
  return { hint, declare: true };
}
function scheduleBotAct(room, seat, delay) {
  const g = room.game;
  const seq = (g._botActSeq = (g._botActSeq || 0) + 1);
  setTimeout(() => { if (room.game === g && g._botActSeq === seq) botActNow(room, seat); },
    delay).unref?.();
}
function botActNow(room, seat) {
  const g = room.game;
  if (!g || room.phase !== 'playing' || g.turnPhase !== 'discard' || g.current !== seat) return;
  const wait = paceWaitMs(g);
  if (wait > 0) { scheduleBotAct(room, seat, wait + BOT_DELAY); return; }
  try {
    if (canSelfWin(room, seat)) { // 明槓前已聽牌被擋時不自摸，往下打牌
      settleWin(room, [{ seat, selfDraw: true, ctx: selfDrawContext(room, seat) }]);
      return;
    }
    if (g.miji && g.miji[seat]) {
      // 咪機自動摸打；drawnTile 為 null（碰/槓後等）時改打合法牌，避免卡死
      if (g.drawnTile !== null && g.drawnTile !== undefined && doDiscard(room, seat, g.drawnTile)) return;
      if (doDiscard(room, seat, botDiscardTile(room, seat))) return;
      throw new Error('miji bot discard failed');
    }
    const mijiDecision = botMijiDecision(room, seat);
    if (mijiDecision && mijiDecision.declare &&
        declareMiji(room, seat, mijiDecision.hint.discard)) return;
    if (mijiDecision && !mijiDecision.declare &&
        doDiscard(room, seat, mijiDecision.hint.discard)) return;
    // 未宣告時仍打出該張保持聽牌，只是不鎖牌、不拿咪機台
    const kongs = selfKongOptions(room, seat);
    if (kongs.length && Math.random() < 0.9) {
      doSelfKong(room, seat, kongs[0]);
      return;
    }
    if (doDiscard(room, seat, botDiscardTile(room, seat))) return;
    throw new Error('bot discard failed');
  } catch (e) {
    // 電腦動作例外時保底：逐張試打合法牌，絕不讓牌局卡死
    console.error('botActNow fallback', e);
    if (room.phase === 'playing' && g.turnPhase === 'discard' && g.current === seat) {
      for (const t of [...new Set(g.hands[seat])]) {
        if (doDiscard(room, seat, t)) return;
      }
    }
  }
}
function maybeBotAct(room) {
  const g = room.game;
  if (!g || room.phase !== 'playing' || g.turnPhase !== 'discard') return;
  const seat = g.current;
  if (!room.players[seat].bot) { armDiscardTimer(room); return; }
  clearGameTimer(room, 'discard');
  const wait = paceWaitMs(g);
  g._botTurnSince = Date.now() + wait; g._botTurnSeat = seat;
  g._botTurnKey = [g.handNumber, g.discardCount, seat, g.hands[seat].length,
    g.melds[seat].length, g.wall.length].join('|');
  scheduleBotAct(room, seat, wait + BOT_DELAY);
}
/* 防卡死 watchdog：電腦回合或宣告等待超過數秒無進展時強制推進。
   正常 BOT_DELAY 約 1 秒，4 秒未動視為計時器遺失/例外，重新執行。 */
function watchdogTick() {
  const now = Date.now();
  cleanupEmptyRooms(now);
  for (const room of rooms.values()) {
    const g = room.game;
    if (!g) continue;
    try {
      if (room.phase === 'handEnd') {
        // 結算同意備援：全員已同意或 10 秒到期（計時器遺失時）強制下一局
        if (allNextHandReady(room)) startNextHand(room, false);
        else if (g.nextHandDeadline && now >= g.nextHandDeadline) startNextHand(room, true);
        continue;
      }
      if (room.phase !== 'playing' || paceWaitMs(g, now) > 0) continue; // 開局動畫/補花停頓中不催電腦/倒數
      if (g.turnPhase === 'discard' && room.players[g.current] && room.players[g.current].bot) {
        if (!g._botTurnSince) { g._botTurnSince = now; g._botTurnSeat = g.current; }
        else if (now - g._botTurnSince > 4000) {
          g._botTurnSince = now;
          botActNow(room, g.current);
        }
      } else if (g.turnPhase === 'discard' && room.players[g.current] && !room.players[g.current].bot) {
        // 真人出牌倒數備援：計時器遺失時 watchdog 依 deadline 強制自動打牌
        if (g._timer && g._timer.kind === 'discard' && now >= g._timer.deadline)
          timeoutDiscard(room, g.current);
        else if (!g._timer && timerSeconds(room, 'discard')) armDiscardTimer(room);
      } else if (g.turnPhase === 'claims' && g.claims) {
        if (g._timer && g._timer.kind === 'claims' && now >= g._timer.deadline) {
          timeoutClaims(room); // 吃碰宣告逾時視為過（watchdog 備援）
        } else {
          if (!g._claimsSince) g._claimsSince = now;
          else if (now - g._claimsSince > 4000) {
            // 先讓未回應的電腦宣告，再嘗試結算（真人等宣告倒數逾時）
            for (const s of Object.keys(g.claims)) {
              if (!g.claims[s].response && room.players[s] && room.players[s].bot)
                botClaim(room, Number(s));
            }
            if (g.claims && canResolveClaimsEarly(g.claims)) resolveClaims(room);
            if (g.turnPhase === 'claims') g._claimsSince = now; // 等真人，不重複催
          }
        }
      } else {
        g._claimsSince = null;
      }
      if (g.turnPhase !== 'discard') g._botTurnSince = null;
    } catch (e) { console.error('watchdog', e); }
  }
}
setInterval(watchdogTick, 1000).unref();
function botClaim(room, seat) {
  const g = room.game;
  if (!g.claims || !g.claims[seat] || g.claims[seat].response) return;
  const wait = paceWaitMs(g);
  if (wait > 0) { // 開局動畫/補花停頓未結束，電腦宣告也等結束
    if (!g.claims[seat]._openingRetry) {
      g.claims[seat]._openingRetry = true;
      setTimeout(() => botClaim(room, seat), wait + BOT_DELAY * 0.8).unref?.();
    }
    return;
  }
  const c = g.claims[seat];
  let resp = { type: 'pass' };
  if (c.acts.includes('win')) resp = { type: 'win' };
  else if (c.acts.includes('kong')) resp = { type: 'kong' };
  else if (c.acts.includes('pong')) {
    const tile = g.lastDiscard.tile;
    // 碰牌節制：字牌多半碰、數牌少碰，避免電腦太容易碰碰胡
    const pairs = counts(g.hands[seat]).filter(v => v >= 2).length;
    const pongProb = tile >= 27 ? 0.7 : (pairs >= 4 ? 0.55 : 0.22);
    if (Math.random() < pongProb) resp = { type: 'pong' };
  } else if (c.acts.includes('chow') && Math.random() < 0.5) {
    const tile = g.lastDiscard.tile, hand = g.hands[seat];
    // 手上已有同張牌時吃牌會剩孤張同牌（如已有七條又吃七條），不吃
    if (!hand.includes(tile)) {
      // 選吃完後剩餘手牌最有用的組合（不拆對子優先）
      let best = c.combos[0], bestScore = -Infinity;
      for (const combo of c.combos) {
        const rest = hand.slice();
        for (const t of combo) rest.splice(rest.indexOf(t), 1);
        const score = [...new Set(rest)].reduce((a, t) => a + tileUsefulness(rest, t), 0);
        if (score > bestScore) { bestScore = score; best = combo; }
      }
      resp = { type: 'chow', combo: best };
    }
  }
  c.response = resp;
  resolveClaims(room);
}
function executeAddedKong(room, seat, tile, announce = true) {
  const g = room.game;
  removeTiles(g.hands[seat], tile, 1);
  const m = g.melds[seat].find(m => m.type === 'pong' && m.tiles[0] === tile);
  if (m) { m.type = 'addedKong'; m.tiles.push(tile); }
  log(room, room.players[seat].name + ' 補槓 ' + TILE_NAMES[tile]);
  if (announce) callEvent(room, seat, '槓'); // 搶槓窗口已宣告過者不重喊
  g.openKongNoSelfWinSeat = null; // 自己摸到補槓可槓上自摸，即使已聽牌
  finishSelfKong(room, seat);
  return true;
}
/* 自家槓成立後：補摸不吃掉留16張才補牌；只剩16張（或補花連補
   會低於16張）不補牌、不能槓上自摸，也不打牌，直接流局。 */
function finishSelfKong(room, seat) {
  const g = room.game;
  g.current = seat;
  if (!canKongReplacement(g)) {
    g.drawnTile = null;
    g.drawnInfo = null;
    log(room, room.players[seat].name + ' 槓後只剩16張，不補牌直接流局');
    endHandDraw(room);
    return;
  }
  g.drawnTile = drawTile(room, seat, 'kong');
  g.turnPhase = 'discard';
  maybeBotAct(room);
}
function doSelfKong(room, seat, opt) {
  const g = room.game;
  if (opt.kind === 'ankan') { // 暗槓不可搶槓
    removeTiles(g.hands[seat], opt.tile, 4);
    g.melds[seat].push({ type: 'ankan', tiles: [opt.tile, opt.tile, opt.tile, opt.tile], from: seat });
    clearPassLocks(g, seat); // 暗槓解除過水碰/過水胡
    log(room, room.players[seat].name + ' 暗槓'); callEvent(room, seat, '槓');
    g.openKongNoSelfWinSeat = null; // 暗槓可槓上自摸，即使已聽牌
    finishSelfKong(room, seat);
    return true;
  }
  // 補槓：先開搶槓窗口，他家可胡這張（搶槓），無人胡才成立
  clearPassLocks(g, seat); // 自己補槓解除過水碰/過水胡
  const claims = {};
  for (let s = 0; s < 4; s++) {
    if (s === seat) continue;
    if (!isWinPassLocked(g, s, opt.tile) && isWinning(g.hands[s].concat(opt.tile), g.melds[s].length, room.settings.ligu))
      claims[s] = { acts: ['win'], combos: [], response: (isLockedDeclared(g, s) || room.settings.forceWin) ? { type: 'win', auto: true } : null }; // 過水胡鎖定中不可搶槓胡鎖定牌；咪機/聽牌宣告/強制胡牌可搶槓直接胡
  }
  if (!Object.keys(claims).length) { executeAddedKong(room, seat, opt.tile); return true; }
  g.pendingKong = { seat, tile: opt.tile };
  g.lastDiscard = { tile: opt.tile, from: seat, kongRob: true };
  g.claims = claims; g._autoWinDelayed = false;
  g._claimsSince = Date.now();
  g.turnPhase = 'claims';
  log(room, room.players[seat].name + ' 補槓 ' + TILE_NAMES[opt.tile] + '（可搶槓）');
  callEvent(room, seat, '槓');
  for (const s of Object.keys(claims))
    if (room.players[s].bot) setTimeout(() => botClaim(room, Number(s)), BOT_DELAY * 0.8);
  armClaimsTimer(room, claims); // 搶槓宣告同吃碰倒數，逾時視為過
  resolveClaims(room); // 咪機自動搶槓胡
  return true;
}

/* ---------- 語音對話 signaling（WebRTC 中繼） ----------
   前端點「語音對話」後才加入；伺服器只轉送 offer/answer/ICE，
   聲音本身走 WebRTC 點對點，不經過伺服器。電腦玩家不參與。 */
const SIGNAL_TYPES = ['offer', 'answer', 'ice', 'bye'];
function voicePresence(room) {
  const now = Date.now(), out = {};
  for (const [seat, v] of Object.entries(room.voice || {})) {
    if (v && v.on && now - v.ts < 15000) out[seat] = { on: true, muted: !!v.muted };
    else delete room.voice[seat];
  }
  return out;
}
function handleSignal(room, seat, body) {
  if (!room.signals) { room.signals = []; room.signalSeq = 0; room.voice = {}; }
  const me = room.players[seat];
  if (!me || me.bot) return { error: '只有真人玩家可以語音對話' };
  const action = body.action;
  if (action === 'presence' || action === 'poll') {
    if (body.on === false) delete room.voice[seat];
    else room.voice[seat] = { on: true, muted: !!body.muted, ts: Date.now() };
  }
  if (action === 'leave') {
    delete room.voice[seat];
    room.signals = room.signals.filter(m => m.from !== seat && m.to !== seat);
    return { ok: true, voice: voicePresence(room), seq: room.signalSeq };
  }
  if (action === 'send') {
    const to = Number(body.to);
    if (!Number.isInteger(to) || to < 0 || to > 3 || to === seat) return { error: '語音對象錯誤' };
    const target = room.players[to];
    if (!target || target.bot) return { error: '對方不是真人玩家' };
    if (!SIGNAL_TYPES.includes(body.type)) return { error: '未知 signaling 類型' };
    const data = body.data === undefined ? null : body.data;
    if (JSON.stringify(data || '').length > 30000) return { error: 'signaling 資料過大' };
    room.voice[seat] = { on: true, muted: !!body.muted, ts: Date.now() };
    const msg = { id: ++room.signalSeq, from: seat, to, type: body.type, data, ts: Date.now() };
    room.signals.push(msg);
    const cutoff = Date.now() - 60000;
    room.signals = room.signals.filter(m => m.ts > cutoff).slice(-200);
    return { ok: true, id: msg.id, voice: voicePresence(room), seq: room.signalSeq };
  }
  if (action === 'poll' || action === 'presence') {
    const since = Number(body.since || 0);
    const messages = room.signals.filter(m => m.to === seat && m.id > since);
    return { ok: true, messages, voice: voicePresence(room), seq: room.signalSeq };
  }
  return { error: '未知語音動作' };
}

/* ---------- 玩家視角（不外洩他人暗牌） ---------- */
/* 暗槓遮罩：牌局進行中，他人暗槓只給牌背（tiles=-1），不洩漏牌種；
   自己暗槓可見；結算/牌局結束（非 playing）翻開顯示牌面。 */
function maskedMelds(room, seat) {
  const g = room.game;
  return g.melds.map((melds, s) => melds.map(m =>
    (room.phase === 'playing' && s !== seat && m.type === 'ankan')
      ? { type: 'ankan', tiles: m.tiles.map(() => -1), from: s, concealed: true }
      : m));
}
function playerView(room, seat, now = Date.now()) {
  const g = room.game;
  const view = {
    code: room.code, phase: room.phase, settings: room.settings,
    hostSeat: room.hostSeat, mySeat: seat, dissolved: !!room.dissolved,
    players: room.players.map(p => p ? { name: p.name, bot: p.bot, online: isPlayerOnline(p, now) } : null),
    voice: voicePresence(room),
    log: room.log.slice(-12),
    // 上一場最終結算（戰績同步用）；ownSeat 換算回該場座位，重開抓位重排也不會認錯自己
    lastFinalStats: room.lastFinalStats ? Object.assign({}, room.lastFinalStats, {
      ownSeat: room.lastFinalPlayerRefs && seat >= 0
        ? room.lastFinalPlayerRefs.indexOf(room.players[seat]) : seat }) : null,
  };
  if (g) {
    view.game = {
      dealer: g.dealer, dealerStreak: g.dealerStreak, windRound: g.windRound,
      handNumber: g.handNumber, scores: g.scores, wallCount: g.wall.length,
      wallFrontTaken: g.wallFrontTaken || 0, wallTailTaken: g.wallTailTaken || 0,
      drawFromTail: !!(g.drawnInfo && g.drawnInfo.fromTail),
      dice: g.dice, opening: g.opening,
      seatWinds: [0, 1, 2, 3].map(s => seatWindOf(g, s)),
      grabSeats: g.grabSeats, grabId: g.grabId,
      current: g.current, turnPhase: g.turnPhase,
      discards: g.discards, flowers: g.flowers, melds: maskedMelds(room, seat),
      handCounts: g.hands.map(h => h.length),
      myHand: seat >= 0 ? g.hands[seat].slice() : [],
      // 開局發牌翻牌用：只送本人四批牌＋（本人莊家時）多摸牌＋本人補花換牌，
      // 他家牌面一律不送，前端他家只顯示牌背。
      myOpeningDeal: seat >= 0 ? {
        batches: ((g.dealBatches && g.dealBatches[seat]) || []).map(b => b.slice()),
        extra: seat === g.dealer && g.dealerExtraTile !== undefined ? g.dealerExtraTile : null,
        replacements: ((g.openingReplacements && g.openingReplacements[seat]) || [])
          .map(r => ({ flower: r.flower, replacement: r.replacement })),
      } : null,
      drawnTile: (seat === g.current && g.turnPhase === 'discard') ? g.drawnTile : null,
      lastDiscard: g.lastDiscard,
      // 結算（含四家手牌 allHands）只在結算階段送出，進行中一律不給
      result: (room.phase === 'handEnd' || room.phase === 'gameEnd') ? g.result : null,
      myEndStage: room.phase === 'gameEnd' && seat >= 0 && g.endSummaryViewed && g.endSummaryViewed[seat] ? 'summary' : 'settlement',
      endSummaryViewed: g.endSummaryViewed ? g.endSummaryViewed.slice() : [false,false,false,false],
      myClaims: null, canSelfWin: false, mySelfWinBlocked: false, myPassWinSelfBlocked: false, selfKongs: [],
      myWaits: seat >= 0 ? tenpaiWaits(room, seat) : [], // 只算自己，不外洩他人
      myDiscardHints: seat >= 0 ? discardTenpaiHints(room, seat) : [], // 只算自己，待打張數即可預覽
      claimKongRob: !!(g.lastDiscard && g.lastDiscard.kongRob),
      myForbiddenDiscards: (g.forbidden && g.forbidden.seat === seat) ? g.forbidden.tiles.slice() : [],
      myPongPassLocks: seat >= 0 ? pongPassLocks(g)[seat].slice() : [],
      myWinPassLocks: seat >= 0 ? winPassLocks(g)[seat].slice() : [],
      myChowBackLocks: seat >= 0 ? chowBackLocks(g)[seat].map(pair => pair.slice()) : [],
      // 同輪吃回被擋：上家這張所有吃法都用到被鎖搭子時，前端顯示提示（無其他宣告時不開宣告窗）
      myChowBackBlocked: !!(seat >= 0 && room.phase === 'playing' && g.lastDiscard && !g.lastDiscard.kongRob &&
        g.lastDiscard.from === (seat + 3) % 4 && g.lastDiscard.tile < 27 &&
        !(g.miji && g.miji[seat]) && isChowBackBlocked(g, seat, g.hands[seat], g.lastDiscard.tile)),
      miji: g.miji ? g.miji.slice() : [false,false,false,false],
      tingDeclared: g.tingDeclared ? g.tingDeclared.slice() : [false,false,false,false],
      canDeclareMiji: seat >= 0 ? canDeclareMiji(room, seat) : false,
      canDeclareTing: seat >= 0 ? canDeclareTing(room, seat) : false,
      flowerPace: (g.flowerPace && flowerWaitMs(g, now) > 0)
        ? { ...g.flowerPace, serverNow: now } : null, // 補花/槓牌停頓中（前端顯示並停用出牌）
      openingPace: openingWaitMs(g, now) > 0
        ? { readyAt: g.openingReadyAt, serverNow: now } : null, // 開局抓牌/補花未完，真人莊家也不能先打
      mijiEvent: g.mijiEvent || null, callEvent: g.callEvent || null,
      callEvents: Array.isArray(g.callEvents) ? g.callEvents.slice() : (g.callEvent ? [g.callEvent] : []),
      discardEvents: Array.isArray(g.discardEvents) ? g.discardEvents.slice() : [],
      timer: (room.phase === 'playing' && g._timer) ? { ...g._timer, serverNow: Date.now() } : null,
      nextHandReady: Array.isArray(g.nextHandReady) ? g.nextHandReady.slice() : null,
      nextHandTimer: (room.phase === 'handEnd' && g.nextHandDeadline)
        ? { deadline: g.nextHandDeadline, seconds: NEXT_HAND_READY_SECONDS, serverNow: Date.now() } : null,
    };
    if (seat >= 0 && g.claims && g.claims[seat] && !g.claims[seat].response) {
      // 已有人選更高優先權（碰/槓壓吃、胡壓碰吃）時，不再顯示低優先權面板
      const myMax = Math.max(0, ...g.claims[seat].acts.map(claimPriority));
      const chosenMax = Math.max(0, ...Object.values(g.claims)
        .filter(c => c.response).map(c => claimPriority(c.response.type)));
      if (chosenMax <= myMax)
        view.game.myClaims = { acts: g.claims[seat].acts, combos: g.claims[seat].combos, tile: g.lastDiscard.tile };
    }
    // 倒數只給要做決定的人看：出牌只給出牌者，吃碰只給有宣告面板的人；其他人不送 deadline
    if (view.game.timer) {
      const t = view.game.timer;
      const mine = t.kind === 'claims' ? !!view.game.myClaims : t.seat === seat;
      if (!mine) view.game.timer = null;
    }
    if (seat >= 0 && seat === g.current && g.turnPhase === 'discard' && room.phase === 'playing') {
      view.game.canSelfWin = canSelfWin(room, seat);
      view.game.mySelfWinBlocked = selfWinBlocked(room, seat) &&
        !!isWinning(g.hands[seat], g.melds[seat].length, room.settings.ligu);
      view.game.myPassWinSelfBlocked = passWinSelfBlocked(room, seat) &&
        !!isWinning(g.hands[seat], g.melds[seat].length, room.settings.ligu);
      view.game.selfKongs = selfKongOptions(room, seat);
    }
  }
  return view;
}

/* ---------- HTTP ---------- */
const indexHtml = () => fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
}

function handleAction(room, seat, body) {
  const g = room.game;
  const type = body.type;
  if (type === 'cancelRoom') {
    if (room.phase !== 'lobby') return { error: '牌局已開始，不能取消開桌' };
    if (seat !== room.hostSeat) return { error: '只有桌主可以取消開桌' };
    room.dissolved = true; room.phase = 'dissolved';
    log(room, '桌主取消開桌，房間已解散');
    setTimeout(() => rooms.delete(room.code), 60000).unref?.();
    return { ok: true, dissolved: true };
  }
  if (type === 'leaveRoom') {
    if (room.phase !== 'lobby') return { error: '牌局已開始，請用離開牌桌' };
    if (seat === room.hostSeat) return { error: '桌主請用取消開桌' };
    if (room.voice) delete room.voice[seat];
    if (room.signals) room.signals = room.signals.filter(m => m.from !== seat && m.to !== seat);
    const name = room.players[seat] ? room.players[seat].name : '';
    room.players[seat] = null;
    log(room, name + ' 離開房間');
    cleanupEmptyRooms(); // 最後一位真人離開就直接關房
    return { ok: true, left: true };
  }
  if (type === 'addBot' || type === 'removeBot') {
    if (seat !== room.hostSeat) return { error: '只有桌主可以新增／取消電腦' };
    return type === 'addBot' ? addBot(room, body.seat) : removeBot(room, body.seat);
  }
  if (type === 'leave') {
    const p = room.players[seat];
    if (p && !p.bot) {
      if (room.voice) delete room.voice[seat];
      if (room.signals) room.signals = room.signals.filter(m => m.from !== seat && m.to !== seat);
      p.bot = true;
      p.name = p.name + '（電腦接手）';
      log(room, p.name + ' 離開牌桌，電腦接手');
      if (room.hostSeat === seat) {
        const nh = room.players.findIndex(x => x && !x.bot);
        if (nh >= 0) room.hostSeat = nh;
      }
      if (!room.players.some(x => x && !x.bot)) { cleanupEmptyRooms(); return { ok: true, closed: true }; }
      if (g && room.phase === 'playing') {
        if (g.turnPhase === 'claims' && g.claims && g.claims[seat] && !g.claims[seat].response)
          setTimeout(() => botClaim(room, seat), BOT_DELAY * 0.5);
        maybeBotAct(room);
      }
      if (g && room.phase === 'handEnd') {
        // 結算中離開視為同意（電腦接手自動同意），全員同意就立即下一局
        if (!Array.isArray(g.nextHandReady)) g.nextHandReady = room.players.map(q => !!(q && q.bot));
        g.nextHandReady[seat] = true;
        maybeStartNextHand(room);
      }
    }
    return { ok: true };
  }
  if (!g) return { error: '牌局尚未開始' };
  if (type === 'viewSummary') {
    if (room.phase !== 'gameEnd') return { error: '牌局尚未結束' };
    if (!g.endSummaryViewed) g.endSummaryViewed = [false,false,false,false];
    g.endSummaryViewed[seat] = true; // 各家自己按下一步；重連仍停在總結畫面
    return { ok: true };
  }
  if (type === 'readyNextHand' || type === 'nextHand') {
    // 同意下一局：全體真人同意才開局（舊版 nextHand 相容為同意，不再桌主獨斷）
    return agreeNextHand(room, seat);
  }
  if (type === 'select') {
    // 同步已選取的牌，出牌逾時且無摸入牌時自動打這張
    if (!Array.isArray(g.selectedTiles)) g.selectedTiles = [null,null,null,null];
    const t = body.tile === null || body.tile === undefined ? null : Number(body.tile);
    g.selectedTiles[seat] = (t !== null && g.hands[seat] && g.hands[seat].includes(t)) ? t : null;
    return { ok: true };
  }
  if (['discard', 'selfWin', 'selfKong', 'miji', 'ting', 'claim'].includes(type) &&
      paceWaitMs(g) > 0)
    return { error: openingWaitMs(g) > 0 ? '開局抓牌中，請稍等'
      : (g.flowerPace && g.flowerPace.kind === 'kong' ? '槓牌補牌中，請稍等' : '補花中，請稍等') }; // 喊聲全部完成才可動作
  if (type === 'ting') {
    if (!declareTing(room, seat, Number(body.tile)))
      return { error: '現在不能宣告聽牌（須自己回合、打出後聽牌）' };
    return { ok: true };
  }
  if (type === 'miji') {
    if (!declareMiji(room, seat, Number(body.tile)))
      return { error: '現在不能咪機（須門清且桌上無人吃碰槓、前8次摸打內、打出後聽牌）' };
    return { ok: true };
  }
  if (type === 'discard') {
    if (room.phase !== 'playing' || g.turnPhase !== 'discard' || g.current !== seat)
      return { error: '還沒輪到你' };
    if (g.forbidden && g.forbidden.seat === seat && g.forbidden.tiles.includes(Number(body.tile)))
      return { error: '食替：吃牌後不能立即打這張' };
    if (isLockedDeclared(g, seat) && Number(body.tile) !== g.drawnTile)
      return { error: '鎖牌中：只能自動摸打，不能換牌' };
    if (!doDiscard(room, seat, Number(body.tile))) return { error: '沒有這張牌' };
    return { ok: true };
  }
  if (type === 'selfWin') {
    if (room.phase !== 'playing' || g.turnPhase !== 'discard' || g.current !== seat)
      return { error: '還沒輪到你' };
    if (selfWinBlocked(room, seat) &&
        isWinning(g.hands[seat], g.melds[seat].length, room.settings.ligu))
      return { error: '明槓前已聽牌，本次補摸不能自摸，請打牌' };
    if (passWinSelfBlocked(room, seat) &&
        isWinning(g.hands[seat], g.melds[seat].length, room.settings.ligu))
      return { error: '過水胡鎖定中，摸到鎖定牌也不能自摸，請打牌解除' };
    if (!canSelfWin(room, seat))
      return { error: '尚未聽牌胡牌' };
    settleWin(room, [{ seat, selfDraw: true, ctx: selfDrawContext(room, seat) }]);
    return { ok: true };
  }
  if (type === 'selfKong') {
    if (room.phase !== 'playing' || g.turnPhase !== 'discard' || g.current !== seat)
      return { error: '還沒輪到你' };
    const opt = selfKongOptions(room, seat).find(o => o.tile === Number(body.tile) && o.kind === body.kind);
    if (!opt) return { error: body.kind === 'addedKong'
      ? '碰牌後不能馬上補槓，要過一輪、等下一次自己摸牌才可以' : '不能槓這張' };
    doSelfKong(room, seat, opt);
    return { ok: true };
  }
  if (type === 'claim') {
    if (!g.claims || !g.claims[seat]) return { error: '沒有可宣告的動作' };
    if (g.claims[seat].response) return { error: '已回應' };
    const t = body.claimType;
    if (t !== 'pass' && !g.claims[seat].acts.includes(t)) return { error: '不能做這個動作' };
    let combo = null;
    if (t === 'chow') {
      combo = g.claims[seat].combos[Number(body.comboIndex || 0)];
      if (!combo) return { error: '吃牌組合錯誤' };
    }
    g.claims[seat].response = { type: t, combo };
    resolveClaims(room);
    return { ok: true };
  }
  return { error: '未知動作' };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, must-revalidate' }); // 避免 PWA/桌面版快取舊頁面看不到新按鈕
      res.end(indexHtml());
      return;
    }
    if (req.method === 'GET' && ['/manifest.json','/icon.svg','/icon-192.png','/icon-512.png'].includes(url.pathname)) {
      const types = { '.json':'application/manifest+json; charset=utf-8', '.svg':'image/svg+xml', '.png':'image/png' };
      const file = path.join(__dirname, 'public', url.pathname.slice(1));
      try {
        const data = fs.readFileSync(file);
        res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream',
          'Cache-Control': 'public, max-age=86400' });
        res.end(data);
      } catch { res.writeHead(404); res.end('not found'); }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, { ok: true, rooms: rooms.size });
    }
    if (req.method === 'GET' && url.pathname === '/api/stats') {
      return sendJson(res, serverStats());
    }
    if (req.method === 'GET' && url.pathname === '/api/room') {
      const room = rooms.get(String(url.searchParams.get('code') || '').toUpperCase().trim());
      if (!room) return sendJson(res, { error: '找不到這個房間，請確認代碼' }, 404);
      return sendJson(res, roomInfo(room));
    }
    if (req.method === 'POST' && url.pathname === '/api/create') {
      const body = await readBody(req);
      if (!validPlayerName(body.name)) return sendJson(res, { error: '請先輸入你的名字，才能開桌遊玩' }, 400);
      const { room, token, seat } = newRoom(body.name, body.settings);
      return sendJson(res, { code: room.code, token, seat, view: playerView(room, seat) });
    }
    if (req.method === 'POST' && url.pathname === '/api/join') {
      const body = await readBody(req);
      const room = rooms.get(String(body.code || '').toUpperCase().trim());
      if (!room) return sendJson(res, { error: '找不到這個房間，請確認代碼' }, 404);
      // 重連
      if (body.token) {
        const seat = seatOf(room, body.token);
        if (seat >= 0) {
          touchPlayer(room, seat);
          if (room.players[seat].bot && room.phase !== 'lobby') {
            // 已離開被電腦接手者回來：恢復真人
            room.players[seat].bot = false;
            room.players[seat].name = room.players[seat].name.replace('（電腦接手）', '');
          }
          return sendJson(res, { code: room.code, token: body.token, seat, view: playerView(room, seat) });
        }
      }
      if (!validPlayerName(body.name)) return sendJson(res, { error: '請先輸入你的名字，才能加入遊玩' }, 400);
      if (room.phase !== 'lobby') return sendJson(res, { error: '牌局已開始，無法加入' }, 400);
      let seat = room.players.findIndex(p => !p);
      if (seat === -1) {
        // 滿座但有電腦：真人加入自動踢掉一位電腦（最後一位）讓位
        seat = room.players.map((p, i) => p && p.bot ? i : -1).filter(i => i >= 0).pop();
        if (seat === undefined) return sendJson(res, { error: '房間已滿（4 人）' }, 400);
        log(room, room.players[seat].name + ' 被自動踢掉，真人加入讓位');
      }
      const token = uid();
      room.players[seat] = { token, name: cleanName(body.name), bot: false, lastSeen: Date.now() };
      log(room, room.players[seat].name + ' 加入牌桌');
      return sendJson(res, { code: room.code, token, seat, view: playerView(room, seat) });
    }
    if (req.method === 'POST' && url.pathname === '/api/start') {
      const body = await readBody(req);
      const room = rooms.get(String(body.code || '').toUpperCase());
      if (!room) return sendJson(res, { error: '找不到房間' }, 404);
      const seat = seatOf(room, body.token);
      touchPlayer(room, seat);
      if (seat !== room.hostSeat) return sendJson(res, { error: '只有桌主可以開始' }, 403);
      if (body.settings) room.settings = sanitizeSettings(body.settings);
      if (room.phase === 'gameEnd' && !(room.game && room.game.endSummaryViewed && room.game.endSummaryViewed[seat]))
        return sendJson(res, { error: '請先按下一步查看總結，再開新局' }, 400);
      if (room.phase === 'lobby' && room.players.some(p => !p))
        return sendJson(res, { error: '還有空位：請等朋友加入，或在等待室手動新增電腦補滿 4 位再開始' }, 400);
      if (room.phase === 'lobby' || room.phase === 'gameEnd') {
        room.log = [];
        startGame(room); // 抓位會重排座位，必須用 token 重新找自己的座位
        return sendJson(res, { view: playerView(room, seatOf(room, body.token)) });
      }
      return sendJson(res, { view: playerView(room, seat) });
    }
    if (req.method === 'POST' && url.pathname === '/api/presence') {
      const body = await readBody(req);
      const room = rooms.get(String(body.code || '').toUpperCase());
      if (!room) return sendJson(res, { error: '找不到房間' }, 404);
      const seat = seatOf(room, body.token);
      if (seat === -1) return sendJson(res, { error: '身分驗證失敗，請重新加入' }, 403);
      setPlayerPresence(room, seat, body.online === true,
        typeof body.seq === 'number' ? body.seq : undefined);
      cleanupEmptyRooms();
      return sendJson(res, { ok: true, online: isPlayerOnline(room.players[seat]) });
    }
    if (req.method === 'POST' && url.pathname === '/api/action') {
      const body = await readBody(req);
      const room = rooms.get(String(body.code || '').toUpperCase());
      if (!room) return sendJson(res, { error: '找不到房間' }, 404);
      const seat = seatOf(room, body.token);
      if (seat === -1) return sendJson(res, { error: '身分驗證失敗，請重新加入' }, 403);
      touchPlayer(room, seat);
      const r = handleAction(room, seat, body);
      if (r.error) return sendJson(res, r, 400);
      return sendJson(res, { ok: true, view: playerView(room, seat) });
    }
    if (req.method === 'POST' && url.pathname === '/api/signal') {
      const body = await readBody(req);
      const room = rooms.get(String(body.code || '').toUpperCase());
      if (!room) return sendJson(res, { error: '找不到房間' }, 404);
      const seat = seatOf(room, body.token);
      if (seat === -1) return sendJson(res, { error: '身分驗證失敗，請重新加入' }, 403);
      // 語音 signaling 不算心跳：背景語音輪詢若更新 lastSeen，
      // 滑掉畫面的玩家會永遠顯示在線。心跳只認 /api/state 輪詢與 action。
      const r = handleSignal(room, seat, body);
      if (r.error) return sendJson(res, r, 400);
      return sendJson(res, r);
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      const room = rooms.get(String(url.searchParams.get('code') || '').toUpperCase());
      if (!room) return sendJson(res, { error: '找不到房間' }, 404);
      const seat = seatOf(room, url.searchParams.get('token') || '');
      touchPlayer(room, seat); // 輪詢即心跳；斷線者停止輪詢，3 秒後顯示斷線
      return sendJson(res, { view: playerView(room, seat) });
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  } catch (e) {
    console.error(e);
    sendJson(res, { error: '伺服器錯誤' }, 500);
  }
});

// 清理閒置房間（2 小時）
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms)
    if (now - room.createdAt > 2 * 3600 * 1000) rooms.delete(code);
}, 10 * 60 * 1000).unref();

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => console.log('Mahjong server listening on ' + PORT));
}
module.exports = { server, rooms, maskedMelds, isWinning, calcTai, concealedPungCount, winningWaitTai, buildWall, TILE_NAMES, pickRonWinner, openingForSum, rollDice, seatWindOf, chowForbidden, botDiscardTile, handleSignal, voicePresence, isPinghu, selfDrawContext, claimPriority, canResolveClaimsEarly, tenpaiWaits, discardTenpaiHints, hypotheticalWaitTai, canClaimKong, isPongPassLocked, recordPongPasses, chowBackLockCombos, isChowBackComboLocked, allowedChowCombos, isChowBackBlocked, chowCombos, isWinPassLocked, recordWinPasses, clearPassLocks, drawTile, openingFlowerReplacement, doDiscard, canDeclareMiji, declareMiji, settleWin, isTenpaiHand, canSelfWin, selfWinBlocked, passWinSelfBlocked, resolveClaims, doSelfKong, playerView, handleAction, finishHand, botActNow, botMijiDecision, selfKongOptions, canKongReplacement, nextDraw, BOT_MIJI_MIN_REMAINING, BOT_MIJI_PROBABILITY, sanitizeSettings, roomInfo, sanitizeTimerSeconds, TIMER_SECONDS_OPTIONS, armDiscardTimer, armClaimsTimer, timeoutDiscard, timeoutClaims, autoDiscardTile, watchdogTick, agreeNextHand, allNextHandReady, settlementAllHands, startNextHand, NEXT_HAND_READY_SECONDS, touchPlayer, setPlayerPresence, callEvent, discardEvent, isPlayerOnline, OFFLINE_AFTER_MS, serverStats, cleanupEmptyRooms, EMPTY_ROOM_GRACE_MS, addBot, removeBot, OPENING_ANIM_MS, openingWaitMs, FLOWER_DELAY_MS, VOICE_BUFFER_MS, flowerWaitMs, paceWaitMs, botClaim };
