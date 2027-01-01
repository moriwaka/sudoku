import {spawn} from 'node:child_process';
import {mkdtempSync, rmSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

const dir = mkdtempSync(tmpdir() + '/sudoku-');
function replaceOnce(src, target, replacement) {
  const first = src.indexOf(target);
  assert.notEqual(first, -1, `Hook target not found: ${target}`);
  assert.equal(src.indexOf(target, first + target.length), -1, `Hook target matched multiple times: ${target}`);
  return src.slice(0, first) + replacement + src.slice(first + target.length);
}
const html = readFileSync(new URL('code_artifact.html', import.meta.url), 'utf8');
let patchedHtml = html;
patchedHtml = replaceOnce(patchedHtml, 'const timeLimitMs = 700;', 'const timeLimitMs = Infinity;');
patchedHtml = replaceOnce(patchedHtml, 'const STORAGE_KEY =', `
      let seed = typeof document === "undefined" ? 42 : 17;
      const seededRandom = () => (seed = seed * 16807 % 2147483647) / 2147483647;
      const STORAGE_KEY =`);
patchedHtml = replaceOnce(patchedHtml, 'Math.random() * (i + 1)', 'seededRandom() * (i + 1)');
patchedHtml = replaceOnce(patchedHtml, '      initApp();', `
      if (${Boolean(process.env.TEST_NO_WEB_LOCKS)}) {
        Object.defineProperty(navigator,'locks',{value:undefined});
        if (!location.hash && !localStorage.length) {
          indexedDB.open = function () {
            delete this.open;
            throw new DOMException('Temporary failure', 'UnknownError');
          };
        }
      }
      initApp().then(()=> {
        window.game = {idle:()=>pendingSave, validateAsync, state, applyHint, undoLastMove, redoLastMove, inputNumber, saveProgress,
          copyTextSafe, countSolutions, requestNewPuzzle, generateAsync, renderBoard, formatHintTechnique, findLogicalHint,
          applyCandidateElimination, applyHintElimsToMemos, prefetchedPuzzles, cancelPrefetch,
          canEditBoard, getConflictSet, runAnswerCheck, runWorker, prefix, STORAGE_KEY};
      });
`);
writeFileSync(dir + '/game.html', patchedHtml);
const chrome = spawn(process.env.CHROME_BIN || 'google-chrome',['--headless','--remote-debugging-pipe','--user-data-dir='+dir+'/profile'],
  {stdio:['ignore','ignore','pipe','pipe','pipe']});
const exited = new Promise(resolve => {
  chrome.once('close', resolve);
  chrome.once('error', resolve);
});
let chromeStderr = '';
chrome.stderr.setEncoding('utf8');
chrome.stderr.on('data', chunk => {
  if (chromeStderr.length < 4096) chromeStderr += chunk.slice(0, 4096 - chromeStderr.length);
});
chrome.stdio[4].setEncoding('utf8');
let buffer = '', id = 0, sessionId;
const pending = new Map();
let browserError;
function browserFailed(error) {
  if (!browserError) {
    if (chromeStderr.trim() && !error.message.includes(chromeStderr.trim())) {
      error = Error(error.message + '\n' + chromeStderr.trim());
    }
    browserError = error;
  }
  for (const {reject} of pending.values()) reject(browserError);
  pending.clear();
}
const onSignal = () => {
  try { chrome.kill('SIGKILL'); } catch {}
  try { rmSync(dir, {recursive: true, force: true, maxRetries: 3}); } catch {}
  process.exit(1);
};
process.once('SIGINT', onSignal);
process.once('SIGTERM', onSignal);
chrome.on('error', browserFailed);
chrome.stdio[3].on('error', browserFailed);
chrome.stdio[4].on('error', browserFailed);
chrome.once('close', (code, signal) => browserFailed(Error('Chrome exited ('+(signal || code)+')')));
chrome.stdio[4].on('data', data => {
  buffer += data;
  const parts = buffer.split('\0');
  buffer = parts.pop();
  for (const part of parts) {
    const msg = JSON.parse(part);
    const request = pending.get(msg.id);
    if (!request) continue;
    pending.delete(msg.id);
    if (msg.error) request.reject(Error(msg.error.message));
    else request.resolve(msg.result);
  }
});
function send(method, params={}, target=sessionId) {
  return new Promise((resolve,reject)=>{
    if (browserError) return reject(browserError);
    pending.set(++id, {resolve,reject});
    chrome.stdio[3].write(JSON.stringify({method,params,id,sessionId:target})+'\0');
  });
}
async function run(expression) {
  const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
  if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || expression);
  if (!expression.includes('window.leaving')) {
    const idleRes = await send('Runtime.evaluate',{expression:'window.game?.idle()',awaitPromise:true});
    if (idleRes.exceptionDetails) throw Error(idleRes.exceptionDetails.exception?.description || 'pendingSave rejected');
  }
  return r.result.value;
}
const timeout=setTimeout(()=>chrome.kill(),60000);
async function ready() {
  for(let i=0;i<100;i++){
    await new Promise(r=>setTimeout(r,50));
    if(await run('!!window.game && !window.leaving').catch(()=>false)) return;
    if (browserError) throw browserError;
  }
  throw Error('game did not load');
}
try {
  const {targetId}=await send('Target.createTarget',{url:'about:blank'});
  ({sessionId}=await send('Target.attachToTarget',{targetId,flatten:true}));
  await send('Emulation.setDeviceMetricsOverride',{width:320,height:700,deviceScaleFactor:1,mobile:true});
  await send('Page.navigate',{url:pathToFileURL(dir+'/game.html').href});
  await ready();
  if (process.env.TEST_NO_WEB_LOCKS) {
    assert.equal(await run('saveWarning.hidden'),false);
    await run('keepLocal.click()');
    assert.equal(await run('saveWarning.hidden && !!localStorage.getItem(game.prefix+game.state.puzzle.join(""))'),true);
    console.log('IndexedDB connection retry OK');
  }
  assert.equal(await run('document.documentElement.scrollWidth <= 320'),true);
  await run('Promise.all(document.querySelector(".app").getAnimations().map(a=>a.finished)).then(()=>true)');
  assert.equal(await run(`(() => {
    const rect=numpad.getBoundingClientRect();
    const buttons=[...document.querySelectorAll('.diff-btn')];
    return rect.bottom<=innerHeight && numpad.firstElementChild.offsetWidth>=30 &&
      buttons.every(btn=>btn.offsetHeight<40);
  })()`),true);
  assert.equal(await run('Array.from(document.querySelectorAll(".cell")).filter(c=>c.tabIndex===0).length'),1);
  for (const [width,height] of [[320,700],[320,568],[375,667],[390,844],[1366,768],[1280,720]]) {
    await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:width<820});
    await run('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    const positions=await run(`(()=>{
      const measure=()=>[board,numpad,...numpad.children].map(el=>{
        const r=el.getBoundingClientRect();
        if (r.top<0 || r.bottom>innerHeight || r.left<0 || r.right>innerWidth) throw Error('clipped '+el.outerHTML.slice(0,100));
        return [r.left,r.top,r.width,r.height];
      });
      const normal=measure();
      const dockPos=getComputedStyle(playControls).position;
      const toolRow=playControls.querySelector('.tool-row');
      if (innerWidth<820) {
        if (!problemMenuBtn.offsetHeight || generateBtn.offsetHeight || savedGames.offsetHeight) throw Error('mobile menu not collapsed');
        problemMenuBtn.click();
        if (!generateBtn.offsetHeight || !savedGames.offsetHeight || problemMenuBtn.getAttribute('aria-expanded')!=='true') throw Error('mobile menu not accessible');
        problemMenuBtn.click();
        if (dockPos!=='fixed') throw Error('mobile dock not fixed');
        const br=board.getBoundingClientRect(), dr=playControls.getBoundingClientRect();
        const nr=numpad.getBoundingClientRect(), tr=toolRow.getBoundingClientRect();
        if (br.bottom>dr.top+0.5) throw Error('board overlaps mobile dock');
        if (nr.right>tr.left+0.5) throw Error('numpad not left of tools');
        const numTops=new Set([...numpad.children].map(el=>Math.round(el.getBoundingClientRect().top)));
        const numLefts=new Set([...numpad.children].map(el=>Math.round(el.getBoundingClientRect().left)));
        if (numTops.size!==3 || numLefts.size!==3) throw Error('mobile numpad not 3x3');
        const allBtns=[...playControls.querySelectorAll('button')];
        if (allBtns.length!==15) throw Error('expected 15 dock buttons');
        for (const el of allBtns) {
          const r=el.getBoundingClientRect();
          if (r.top<0 || r.bottom>innerHeight || r.left<0 || r.right>innerWidth) throw Error('dock button clipped');
        }
        const posOf=el=>{ const r=el.getBoundingClientRect(); return [Math.round(r.left),Math.round(r.top)]; };
        if (posOf(autoMemoToggleBtn)[0]>=posOf(undoBtn)[0] || posOf(checkBtn)[0]>=posOf(eraseBtn)[0] ||
            posOf(hintBtn)[0]>=posOf(memoToggleBtn)[0]) throw Error('tool column order');
        if (!(posOf(autoMemoToggleBtn)[1]<posOf(checkBtn)[1] && posOf(checkBtn)[1]<posOf(hintBtn)[1]) ||
            !(posOf(undoBtn)[1]<posOf(eraseBtn)[1] && posOf(eraseBtn)[1]<posOf(memoToggleBtn)[1])) throw Error('tool row order');
      } else {
        if (problemMenuBtn.offsetHeight || !generateBtn.offsetHeight || !savedGames.offsetHeight) throw Error('desktop menu hidden');
        if (dockPos!=='static') throw Error('desktop dock should not be fixed');
        if (Math.round(numpad.children[0].getBoundingClientRect().top)!==Math.round(numpad.children[8].getBoundingClientRect().top)) {
          throw Error('desktop numpad not single row');
        }
      }
      const selected=board.querySelector('.cell.selected');
      const normalBorder=getComputedStyle(selected,'::after').borderTopColor;
      memoToggleBtn.click();
      const memo=measure();
      const memoAfter=getComputedStyle(selected,'::after');
      if (!board.classList.contains('memo-mode') || memoAfter.borderTopColor===normalBorder ||
          memoAfter.borderTopStyle!=='dashed') throw Error('missing memo cursor style');
      if (!modeHelp.offsetHeight) throw Error('missing memo instructions');
      document.dispatchEvent(new KeyboardEvent('keydown',{key:'m'}));
      if (board.classList.contains('memo-mode') ||
          getComputedStyle(selected,'::after').borderTopColor!==normalBorder) throw Error('memo cursor did not reset');
      return [normal,memo,measure()];
    })()`);
    assert.deepEqual(positions[1],positions[0],width+'px memo on');
    assert.deepEqual(positions[2],positions[0],width+'px memo off');
  }
  await send('Emulation.setDeviceMetricsOverride',{width:320,height:700,deviceScaleFactor:1,mobile:true});
  console.log('stable keypad and visible board on mobile and laptop OK');
  assert.equal(await run(`(()=>{
    const s=game.state, i=s.selectedIdx, n=s.solution[i], btn=numpad.children[n-1];
    const left=9-s.userBoard.filter(v=>v===n).length;
    if(btn.querySelector('.num-left').textContent!=='残'+left ||
        btn.ariaLabel!==n+'、残り'+left+'個、数字を入力') return false;
    memoToggleBtn.click();
    if(!btn.ariaLabel.includes('メモを追加')) return false;
    btn.click();
    if(!btn.ariaLabel.includes('メモを削除')) return false;
    game.undoLastMove();
    autoMemoToggleBtn.click();
    if(!btn.ariaLabel.includes('候補から除外')) return false;
    btn.click();
    if(!btn.ariaLabel.includes('候補を復元')) return false;
    game.undoLastMove();
    autoMemoToggleBtn.click(); memoToggleBtn.click();
    return !s.history.length && !s.memoMode && !s.autoMemo;
  })()`),true);
  console.log('digit counts and accessible memo actions OK');
  assert.equal(await run(`(()=>{
    const s=game.state, idx=s.selectedIdx;
    toggleAnswerBtn.click();
    if (!answerDialog.open || !answerDialog.contains(document.activeElement) ||
        document.activeElement===revealAnswerBtn || !answerNotice.textContent.includes("答え表示あり")) return false;
    for (const key of ['1','m','a','ArrowRight']) document.dispatchEvent(new KeyboardEvent('keydown',{key}));
    answerDialog.querySelector('[autofocus]').click();
    return !answerDialog.open && !s.showAnswer && !s.answerViewed && !s.history.length &&
      !s.memoMode && !s.autoMemo && s.selectedIdx===idx && !board.querySelector('.answer-revealed') &&
      !JSON.parse(localStorage.getItem(game.prefix+s.puzzle.join(''))).answerViewed;
  })()`),true);
  console.log('answer confirmation protects shortcuts and cancel leaves score unchanged OK');
  assert.equal(await run(`(async()=>{
    const original=AudioContext.prototype.resume;
    let attempts=0, unhandled=false;
    const rejected=()=>{unhandled=true};
    addEventListener('unhandledrejection',rejected);
    const state=Object.getOwnPropertyDescriptor(BaseAudioContext.prototype,'state');
    try {
      Object.defineProperty(BaseAudioContext.prototype,'state',{configurable:true,get:()=>'suspended'});
      AudioContext.prototype.resume=()=>{
        attempts++;
        return Promise.reject(new DOMException('Navigated away from page','InvalidStateError'));
      };
      for(let i=0;i<4;i++) soundToggleBtn.click();
      await new Promise(resolve=>setTimeout(resolve,100));
      return attempts===2 && !unhandled;
    } finally {
      Object.defineProperty(BaseAudioContext.prototype,'state',state);
      AudioContext.prototype.resume=original;
      removeEventListener('unhandledrejection',rejected);
    }
  })()`),true);
  console.log('audio resume rejection and retry OK');
  assert.equal(await run(`(()=>{
    const s=game.state, start=s.selectedIdx;
    const key=(key,repeat=false,isComposing=false)=>
      document.dispatchEvent(new KeyboardEvent('keydown',{key,repeat,isComposing}));
    const digit=String(s.solution[start]);
    key(digit,true);
    key('m',true);
    key('a',true);
    key(digit,false,true);
    if(s.history.length || s.memoMode || s.autoMemo || s.userBoard[start]) return false;
    key(digit);
    key(digit,true);
    if(s.userBoard[start]!==Number(digit) || s.history.length!==1) return false;
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Z',ctrlKey:true,shiftKey:true}));
    if(s.userBoard[start]!==Number(digit) || s.history.length!==1) return false;
    game.undoLastMove();
    key('ArrowRight',true);
    if(s.selectedIdx===start) return false;
    key('ArrowLeft',true);
    return s.selectedIdx===start;
  })()`),true);
  console.log('keyboard repeat and composition OK');
  assert.equal(await run(`(()=>{
    const s=game.state, i=s.selectedIdx;
    const fixed=s.puzzle.findIndex((v,k)=>v && Math.floor(k/9)===Math.floor(i/9));
    game.inputNumber(s.puzzle[fixed]);
    const cell=board.children[i], given=board.children[fixed];
    if(!cell.ariaLabel.includes('重複') || given.classList.contains('conflict')) return false;
    checkBtn.click();
    if (!toastText.textContent.includes('誤りが 1 マス') ||
        toastText.textContent.includes('赤色') ||
        board.querySelectorAll('.conflict').length!==1 || !cell.ariaLabel.includes('誤り') ||
        given.ariaLabel.includes('誤り') || !given.classList.contains('given-cell')) return false;
    game.undoLastMove();
    const other=s.puzzle.findIndex((v,k)=>!v && k!==i && Math.floor(k/9)===Math.floor(i/9));
    game.inputNumber(s.solution[i]);
    s.selectedIdx=other;
    game.inputNumber(s.solution[i]);
    if(!cell.ariaLabel.includes('重複')) return false;
    checkBtn.click();
    const ok=board.querySelectorAll('.conflict').length===1 &&
      board.children[other].ariaLabel.includes('誤り') && !cell.ariaLabel.includes('誤り');
    game.undoLastMove(); game.undoLastMove();
    s.selectedIdx=i; game.renderBoard();
    return ok;
  })()`),true);
  console.log('duplicate warnings and answer-check labels OK');
  const board=await run(`(()=>{
    const {state,applyHint,undoLastMove}=game;
    applyHint();
    if(numpad.getBoundingClientRect().bottom>innerHeight || board.getBoundingClientRect().top<0 ||
       hintExplainBox.getBoundingClientRect().bottom>innerHeight) throw Error('hint layout');
    undoLastMove();
    if(state.hintExplanation || state.hintsUsed!==1) throw Error("undo");
    autoMemoToggleBtn.click(); memoToggleBtn.click();
    const i=state.selectedIdx;
    game.inputNumber(state.solution[i]);
    const mask=state.autoMemoExcluded[i];
    autoMemoToggleBtn.click(); autoMemoToggleBtn.click();
    if(!mask || state.autoMemoExcluded[i]!==mask) throw Error("mask");
    state.history=Array(60).fill(null);
    state.checkErrors=true;
    const n=state.puzzle.slice(Math.floor(i/9)*9,Math.floor(i/9)*9+9).find(Boolean);
    if(n) game.inputNumber(n);
    if(!state.checkErrors || state.history.length!==60) throw Error("invalid memo");
    memoToggleBtn.click(); applyHint();
    toggleAnswerBtn.click();
    if(!answerDialog.open || state.answerViewed) throw Error('missing confirmation');
    revealAnswerBtn.click();
    if(answerDialog.open || !state.showAnswer || !state.answerViewed) throw Error('answer not revealed');
    for(const key of ['a','m']) document.dispatchEvent(new KeyboardEvent('keydown',{key}));
    if(!state.autoMemo || state.memoMode) throw Error('shortcuts');
    toggleAnswerBtn.click();
    return state.userBoard.join('');
  })()`);
  await run('window.leaving=true');
  await send('Page.reload'); await ready();
  assert.equal(await run('game.state.userBoard.join("")'),board);
  assert.equal(await run('game.state.autoMemo && game.state.answerViewed && game.state.hintsUsed===2'),true);
  assert.equal(await run(`(()=>{
    toggleAnswerBtn.click();
    if(answerDialog.open || !game.state.showAnswer) return false;
    toggleAnswerBtn.click();
    return !game.state.showAnswer;
  })()`),true);
  console.log('reload, undo, memo, keyboard, narrow layout OK');
  await run('window.confirm=()=>true;window.Worker=class extends Worker {postMessage(x){window.workerUsed=true;super.postMessage(x)}}');
  for(const level of ['medium','hard','master','expert','easy']){
    await run('game.requestNewPuzzle("'+level+'")');
    assert.equal(await run('game.state.level'),level);
    assert.equal(await run('game.state.evaluation.grade'),level);
    if (level === 'hard') assert.equal(await run('game.state.evaluation.stats.guesses === 0 && (game.state.evaluation.stats.nakedTriple + game.state.evaluation.stats.hiddenTriple + game.state.evaluation.stats.nakedQuad + game.state.evaluation.stats.hiddenQuad + game.state.evaluation.stats.xWing + game.state.evaluation.stats.xyWing + game.state.evaluation.stats.uniqueRectangle + game.state.evaluation.stats.bugPlusOne) > 0'), true);
    if (level === 'master') assert.equal(await run('game.state.evaluation.stats.guesses === 0 && (game.state.evaluation.stats.finnedXWing + game.state.evaluation.stats.skyscraper + game.state.evaluation.stats.twoStringKite + game.state.evaluation.stats.xyzWing + game.state.evaluation.stats.wWing + game.state.evaluation.stats.emptyRectangle + game.state.evaluation.stats.remotePairs + game.state.evaluation.stats.simpleColoring + game.state.evaluation.stats.swordfish + game.state.evaluation.stats.jellyfish) > 0'), true);
    if (level === 'expert') assert.equal(await run('game.state.evaluation.stats.guesses > 0'), true);
    assert.deepEqual(await run(`Array.from(document.querySelectorAll('.diff-btn[aria-pressed="true"]'), b=>b.dataset.level)`),[level]);
    const holes=await run("game.state.puzzle.filter(v=>!v).length");
    assert.ok(holes <= ({easy:48,medium:64,hard:64,master:64,expert:64})[level]);
    assert.equal(await run('game.countSolutions(game.state.puzzle,2)'),1);
    console.log(level,'OK');
  }
  assert.equal(await run('window.workerUsed'),true);
  await run('window.leaving=true;history.go(-5)'); await ready();
  assert.equal(await run('game.state.userBoard.join("")'),board);
  console.log('history OK');
  await send('Page.enable');
  const {identifier}=await send('Page.addScriptToEvaluateOnNewDocument',{source:`
    const read=Storage.prototype.getItem;
    Storage.prototype.getItem=function(key){
      if (key.includes('_time:')) {
        window.clockReadFailed=true;
        Storage.prototype.getItem=read;
        throw new DOMException('Temporary clock read failure','UnknownError');
      }
      return read.call(this,key);
    };
  `});
  await run('window.leaving=true');
  await send('Page.reload'); await ready();
  await send('Page.removeScriptToEvaluateOnNewDocument',{identifier});
  assert.equal(await run('window.clockReadFailed'),true);
  assert.equal(await run('game.state.userBoard.join("")'),board);
  assert.equal(await run('JSON.parse(localStorage.getItem(game.prefix+game.state.puzzle.join(""))).userBoard.join("")'),board);
  console.log('clock read failure preserves saved board OK');
  await run(`(async()=>{
    const key=game.prefix+game.state.puzzle.join('');
    const data=JSON.parse(localStorage.getItem(key));
    data.elapsedSeconds=123;
    localStorage.setItem(key,JSON.stringify(data));
    await game.saveProgress();
    if(JSON.parse(localStorage.getItem(key)).elapsedSeconds!==123) throw Error('stale write');
    data.solution=Array(81).fill(0);
    data.cleared=true;
    data.memos=Array(81).fill(-1);
    delete data.clockEpoch;
    localStorage.setItem(game.STORAGE_KEY+'_time:'+data.puzzle.join(''),'140');
    localStorage.setItem(game.STORAGE_KEY,JSON.stringify(data));
    localStorage.removeItem(key);
    window.leaving=true;
  })()`);
  await send('Page.reload'); await ready();
  assert.equal(await run('game.state.userBoard.join("")'),board);
  assert.equal(await run('game.state.elapsedSeconds>=140 && !game.state.cleared && game.state.solution.every(Boolean) && !game.state.memos.some(Boolean)'),true);
  console.log('stale write, legacy migration and validation OK');
  const selected=await run(`(()=>{
    const idx=game.state.userBoard.lastIndexOf(0);
    board.children[idx].click();
    memoToggleBtn.click();
    pauseBtn.click();
    window.leaving=true;
    return idx;
  })()`);
  await send('Page.reload'); await ready();
  assert.equal(await run('game.state.paused && board.inert && toggleAnswerBtn.disabled'),true);
  await run('resumeOverlayBtn.click()');
  assert.equal(await run('game.state.selectedIdx'),selected);
  assert.equal(await run(`(()=>{
    const s=game.state,i=s.selectedIdx;
    if(!s.memoMode || !s.autoMemo || !board.children[i].classList.contains('selected')) return false;
    numpad.children[s.solution[i]-1].click();
    return s.userBoard[i]===0 && !!s.autoMemoExcluded[i];
  })()`),true);
  await run('game.applyHint();pauseBtn.click()');
  assert.equal(await run('hintExplainBox.offsetHeight'),0);
  assert.equal(await run('toastText.textContent'), '');
  await run('resumeOverlayBtn.click();savedGames.open=true');
  await new Promise(r=>setTimeout(r,100));
  assert.equal(await run('savedList.childElementCount>=4'),true);
  await run('window.confirm=()=>true;restartBtn.click()');
  assert.equal(await run('game.state.elapsedSeconds===0 && game.state.hintsUsed===0 && game.state.userBoard.join("")===game.state.puzzle.join("")'),true);
  assert.equal(await run('!game.state.memoMode && game.state.selectedIdx===game.state.puzzle.indexOf(0) && !game.state.answerViewed'),true);
  assert.equal(await run('toggleAnswerBtn.click();answerDialog.open'),true);
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  assert.equal(await run('!answerDialog.open && !game.state.showAnswer && !game.state.answerViewed'),true);
  console.log('pause, history menu and restart OK');
  await new Promise(r=>setTimeout(r,3200));
  const elapsed=await run('window.leaving=true;game.state.elapsedSeconds');
  assert.ok(elapsed>=3 && elapsed<5);
  await send('Page.reload'); await ready();
  assert.ok(await run('game.state.elapsedSeconds')>=elapsed);
  console.log('reload before periodic clock save OK');

  const first=sessionId;
  const url=await run('location.href');
  const t=await send('Target.createTarget',{url:'about:blank'});
  sessionId=(await send('Target.attachToTarget',{targetId:t.targetId,flatten:true})).sessionId;
  const second=sessionId;
  await send('Page.navigate',{url}); await ready();
  await new Promise(r=>setTimeout(r,5500));
  assert.equal(await run('saveWarning.hidden && game.state.elapsedSeconds>=5'),true);
  sessionId=first;
  assert.equal(await run('saveWarning.hidden'),true);
  const otherTime=await run('JSON.parse(localStorage.getItem(game.STORAGE_KEY+"_time:"+game.state.puzzle.join(""))).seconds');
  assert.ok(otherTime>=5);
  await run('game.applyHint()');
  assert.ok(await run('game.state.elapsedSeconds')>=otherTime);
  assert.equal(await run('saveWarning.hidden'),true);
  sessionId=second;
  await run('autoMemoToggleBtn.click()');
  assert.equal(await run('!saveWarning.hidden && board.inert && hintBtn.disabled'),true);
  assert.equal(await run(`(async()=>{
    const key=game.prefix+game.state.puzzle.join('');
    const newer=JSON.stringify({...JSON.parse(localStorage.getItem(key)),answerViewed:true});
    window.confirm=()=>{localStorage.setItem(key,newer);return true};
    keepLocal.click();
    await game.idle();
    return localStorage.getItem(key)===newer && !saveWarning.hidden && board.inert;
  })()`),true);
  await run('window.confirm=()=>true;window.leaving=true;loadOther.click()').catch(()=>{});
  await ready();
  assert.equal(await run('game.state.hintsUsed'),1);
  console.log('two tabs, timer isolation and conflict recovery OK');
  await run('window.confirm=()=>true;restartBtn.click()');
  assert.equal(await run(`(async()=>{
    const original=Worker;
    window.Worker=class {terminate(){} postMessage(){setTimeout(()=>this.onmessage({data:null}),30)}};
    const pending=game.requestNewPuzzle("easy");
    await Promise.resolve();
    const locked=copyBtn.disabled && shareUrlBtn.disabled && restartBtn.disabled && memoToggleBtn.disabled && toggleAnswerBtn.disabled && board.inert;
    document.querySelector(".cell").click();
    await pending;
    window.Worker=original;
    return locked && !memoToggleBtn.disabled && !generateBtn.disabled && !board.inert;
  })()`),true);
  assert.equal(await run(`(()=>{
    const s=game.state;
    const original=window.AudioContext;
    let attempts=0;
    window.AudioContext=class {
      constructor(){attempts++;throw new DOMException("Audio unavailable","NotSupportedError")}
    };
    try {
      for(let i=0;i<81;i++) if(!s.userBoard[i]){
        s.selectedIdx=i;game.inputNumber(s.solution[i]);
      }
    } finally { window.AudioContext=original; }
    if(!attempts || !clearBanner.classList.contains('visible')) throw Error('audio failure interrupted completion');
    const score=clearBanner.textContent;
    toggleAnswerBtn.click();
    return s.cleared && !s.answerViewed && clearBanner.textContent===score;
  })()`),true);
  assert.equal(await run('JSON.parse(localStorage.getItem(game.prefix+game.state.puzzle.join(""))).cleared'),true);
  console.log('audio unavailable, generation failure recovery and final score OK');
  assert.equal(await run(`(async()=>{
    const key=game.prefix+game.state.puzzle.join('');
    const original=localStorage.getItem(key);
    const other=JSON.stringify({...JSON.parse(original),updatedAt:1});
    toggleAnswerBtn.click();
    if (checkBtn.disabled) throw Error('answer check disabled');
    localStorage.setItem(key,other);
    try {
      checkBtn.click();
      await game.idle();
      return saveWarning.hidden && localStorage.getItem(key)===other && toastText.textContent==='全問正解です！';
    } finally { localStorage.setItem(key,original); }
  })()`),true);
  console.log('checking a completed puzzle does not trigger a write conflict OK');
  await run(`(()=>{
    for(let n=1;n<=33;n++){
      const id=String(n).padStart(81,'0');
      const puzzle=Array.from(id,Number);
      const userBoard=puzzle.slice();
      if(n===1) userBoard[0]=5;
      const memos=n===3 ? 'damaged' : undefined;
      localStorage.setItem(game.prefix+id, JSON.stringify({puzzle,userBoard,memos,cleared:n===1,updatedAt:n,level:'easy'}));
    }
    savedGames.open=true;
  })()`);
  await new Promise(r=>setTimeout(r,100));
  assert.equal(await run(`(async()=>{
    if(!savedList.textContent.includes('一部のメモを復元できません')) throw Error('missing recoverable game');
    localStorage.setItem(game.STORAGE_KEY, "{");
    const original=window.confirm;
    let confirmed=false;
    window.confirm=()=>{
      confirmed=true;
      const key=game.prefix+String(4).padStart(81,'0');
      const changed=JSON.parse(localStorage.getItem(key));
      changed.userBoard[0]=7;
      localStorage.setItem(key,JSON.stringify(changed));
      return true;
    };
    trimGames.click();
    window.confirm=original;
    if(!confirmed) throw Error('confirmation must precede the asynchronous lock');
    await game.idle();
    const exists=n=>!!localStorage.getItem(game.prefix+String(n).padStart(81,'0'));
    return exists(1) && !exists(2) && exists(3) && exists(4) && exists(33);
  })()`),true);
  assert.equal(await run(`(async()=>{
    const extraId=String(34).padStart(81,'0');
    const extraPuzzle=Array.from(extraId,Number);
    localStorage.setItem(game.prefix+extraId, JSON.stringify({puzzle:extraPuzzle,userBoard:extraPuzzle,updatedAt:0,level:'easy'}));
    savedGames.open=false; savedGames.open=true;
    await new Promise(r=>setTimeout(r,50));
    const origConfirm=window.confirm;
    const origReq=navigator.locks?.request;
    const origTx=IDBDatabase.prototype.transaction;
    try {
      window.confirm=()=>true;
      if (navigator.locks) navigator.locks.request=()=>Promise.reject(new DOMException('Locked','AbortError'));
      else IDBDatabase.prototype.transaction=function(){throw new DOMException('Locked','InvalidStateError')};
      trimGames.click();
      await game.idle();
      return saveWarning.hidden && errorBox.textContent.includes('履歴を整理できませんでした');
    } finally {
      window.confirm=origConfirm;
      if (navigator.locks) navigator.locks.request=origReq;
      else IDBDatabase.prototype.transaction=origTx;
      localStorage.removeItem(game.prefix+extraId);
      savedGames.open=false;
    }
  })()`),true);
  console.log('history cleanup protects in-progress and recent games OK');
  const wrong=await run(`(async()=>{
    const s=game.state;
    const i=s.puzzle.lastIndexOf(0);
    s.userBoard[i]=s.solution[i]%9+1;
    await game.saveProgress();
    window.leaving=true;
    return i;
  })()`);
  await send('Page.reload'); await ready();
  assert.equal(await run('game.state.selectedIdx'),wrong);
  assert.equal(await run('game.inputNumber(game.state.solution[game.state.selectedIdx]);game.state.cleared'),true);
  console.log('full incorrect board recovery OK');
  assert.equal(await run(`(async()=>{
    const original=Storage.prototype.setItem;
    try {
      Storage.prototype.setItem=()=>{throw new DOMException("full","QuotaExceededError")};
      await game.saveProgress();
      let prompted=false;
      window.confirm=()=>{prompted=true;return false};
      const before=location.href;
      await game.requestNewPuzzle("easy");
      return prompted && before===location.href && !saveWarning.hidden;
    } finally { Storage.prototype.setItem=original; }
  })()`),true);
  await run('keepLocal.click()');
  assert.equal(await run('saveWarning.hidden'),true);
  console.log('failed save navigation and retry OK');
  assert.equal(await run(`(async()=>{
    Object.defineProperty(navigator,'clipboard',{value:null,configurable:true});
    document.execCommand=()=>{throw Error('copy denied')};
    if (!generateBtn.offsetHeight) problemMenuBtn.click();
    generateBtn.focus();
    await game.copyTextSafe('test','ok');
    return !document.querySelector('textarea') && document.activeElement===generateBtn &&
      errorBox.textContent.includes('コピーに失敗');
  })()`),true);
  await run('problemMenuBtn.click()');
  console.log('clipboard fallback cleanup OK');
  assert.equal(await run(`(()=>{
    const original=location.href;
    let copied;
    try {
      history.replaceState(null,'','?private=1'+location.hash);
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async t=>{copied=t}}});
      shareUrlBtn.click();
      return copied===original;
    } finally {
      history.replaceState(null,'',original);
      delete navigator.clipboard;
    }
  })()`),true);
  console.log('share link excludes query parameters OK');
  await run('window.confirm=()=>true;restartBtn.click()');
  await run('game.applyHint()');
  assert.equal(await run(`(async()=>{
    const id=game.state.puzzle.join('');
    const key=game.STORAGE_KEY+'_time:'+id;
    const time=JSON.stringify({epoch:game.state.clockEpoch,seconds:123});
    localStorage.setItem(key,time);
    const board=game.state.userBoard.join('');
    const original=Storage.prototype.setItem;
    try {
      Storage.prototype.setItem=()=>{throw new DOMException("full","QuotaExceededError")};
      restartBtn.click();
      await game.idle();
      return localStorage.getItem(key)===time && board===game.state.userBoard.join('') && !saveWarning.hidden;
    } finally { Storage.prototype.setItem=original; }
  })()`),true);
  await run('keepLocal.click()');
  console.log('failed restart preserves board and clock OK');
  assert.equal(await run(`(async()=>{
    const s=game.state, id=s.puzzle.join('');
    const key=game.STORAGE_KEY+'_time:'+id;
    const newer=JSON.stringify({epoch:s.clockEpoch,seconds:321});
    localStorage.setItem(key,newer);
    const read=Storage.prototype.getItem;
    try {
      Storage.prototype.getItem=function(k) {
        if(k===key) throw new DOMException('Clock unavailable','UnknownError');
        return read.call(this,k);
      };
      game.applyHint();
      await game.idle();
      const saved=JSON.parse(localStorage.getItem(game.prefix+id));
      if(saved.hintsUsed!==2 || saved.userBoard.join('')!==s.userBoard.join('') ||
         saveWarning.hidden || read.call(localStorage,key)!==newer) return false;
    } finally { Storage.prototype.getItem=read; }
    const revision=localStorage.getItem(game.prefix+id);
    const latest=game.STORAGE_KEY+'_latest';
    const previous=localStorage.getItem(latest);
    localStorage.setItem(latest,'other');
    try {
      keepLocal.click();
      await game.idle();
      return saveWarning.hidden && s.elapsedSeconds>=321 &&
        localStorage.getItem(game.prefix+id)===revision && localStorage.getItem(latest)==='other';
    } finally { localStorage.setItem(latest,previous); }
  })()`),true);
  console.log('clock read failure allows edits and preserves newer time OK');

  assert.equal(await run(`(async()=>{
    const s=game.state, id=s.puzzle.join('');
    const clock=game.STORAGE_KEY+'_time:'+id;
    const set=Storage.prototype.setItem;
    const old=localStorage.getItem(clock);
    const latest=game.STORAGE_KEY+'_latest';
    localStorage.removeItem(latest);
    try {
      Storage.prototype.setItem=function(key,value) {
        if(key===clock) throw new DOMException('Temporary clock failure','UnknownError');
        return set.call(this,key,value);
      };
      restartBtn.click();
      await game.idle();
      if(saveWarning.hidden || !saveMessage.textContent.includes('盤面は保存しました') ||
         localStorage.getItem(latest)!==id || s.hintsUsed || s.userBoard.join('')!==id || s.elapsedSeconds!==0 ||
         JSON.parse(old).seconds<123 || localStorage.getItem(clock)!==old) return false;
    } finally { Storage.prototype.setItem=set; }
    keepLocal.click();
    await game.idle();
    const saved=JSON.parse(localStorage.getItem(game.prefix+id));
    const time=JSON.parse(localStorage.getItem(clock));
    return saveWarning.hidden && saved.elapsedSeconds===0 && s.elapsedSeconds===0 &&
      time.epoch===saved.clockEpoch && time.seconds===0;
  })()`),true);
  console.log('retry after failed clock reset ignores previous game time OK');
  assert.equal(await run(`(async()=>{
    const id=game.state.puzzle.join(''), key=game.prefix+id;
    const latest=game.STORAGE_KEY+'_latest', clock=game.STORAGE_KEY+'_time:'+id;
    const set=Storage.prototype.setItem;
    try {
      Storage.prototype.setItem=function(k,v) {
        if(k===latest) throw new DOMException('Unavailable','UnknownError');
        return set.call(this,k,v);
      };
      await game.saveProgress();
      if(saveWarning.hidden || !saveMessage.textContent.includes('最後に開いた問題')) return false;
      const revision=localStorage.getItem(key);
      const writes=[];
      Storage.prototype.setItem=function(k,v) {writes.push(k);return set.call(this,k,v)};
      keepLocal.click();
      await game.idle();
      if(!saveWarning.hidden || writes.join()!==latest || localStorage.getItem(key)!==revision) return false;
      Storage.prototype.setItem=function(k,v) {
        if(k===clock) throw new DOMException('Unavailable','UnknownError');
        return set.call(this,k,v);
      };
      game.state.elapsedSeconds+=10;
      await game.saveProgress(false);
      if(saveWarning.hidden) return false;
      const other=JSON.stringify({...JSON.parse(revision),hintsUsed:7});
      localStorage.setItem(key,other);
      const oldClock=localStorage.getItem(clock);
      Storage.prototype.setItem=set;
      keepLocal.click();
      await game.idle();
      if(!board.inert || loadOther.hidden || localStorage.getItem(key)!==other ||
         localStorage.getItem(clock)!==oldClock) return false;
      keepLocal.click();
      await game.idle();
      if(!saveWarning.hidden || board.inert) return false;
      // latest failure + periodic clock failure merges retry scope; retry writes latest even if clock read fails; periodic clock save clears clock-only warning
      const get=Storage.prototype.getItem;
      localStorage.removeItem(latest);
      try {
        Storage.prototype.setItem=function(k,v) {
          if(k===latest) throw new DOMException('Unavailable','UnknownError');
          return set.call(this,k,v);
        };
        await game.saveProgress();
        if(saveWarning.hidden || !saveMessage.textContent.includes('最後に開いた問題')) return false;
        Storage.prototype.setItem=function(k,v) {
          if(k===clock) throw new DOMException('Unavailable','UnknownError');
          return set.call(this,k,v);
        };
        game.state.elapsedSeconds+=5;
        await game.saveProgress(false);
        if(saveWarning.hidden || !saveMessage.textContent.includes('経過時間') || !saveMessage.textContent.includes('最後に開いた問題')) return false;
        Storage.prototype.setItem=set;
        Storage.prototype.getItem=function(k) {
          if(k===clock) throw new DOMException('Unreadable','UnknownError');
          return get.call(this,k);
        };
        keepLocal.click();
        await game.idle();
        if(saveWarning.hidden || localStorage.getItem(latest)!==id ||
           !saveMessage.textContent.includes('経過時間') || saveMessage.textContent.includes('最後に開いた問題')) return false;
      } finally { Storage.prototype.getItem=get; Storage.prototype.setItem=set; }
      game.state.elapsedSeconds+=5;
      await game.saveProgress(false);
      return saveWarning.hidden && JSON.parse(localStorage.getItem(clock)).seconds>=game.state.elapsedSeconds;
    } finally { Storage.prototype.setItem=set; }
  })()`),true);
  console.log('metadata retry isolates writes and checks concurrent revisions OK');

  assert.equal(await run(`(async()=>{
    const original=Storage.prototype.setItem;
    const prompts=[];
    try {
      Storage.prototype.setItem=()=>{throw new DOMException("full","QuotaExceededError")};
      window.confirm=message=>{prompts.push(message);return false};
      const switching=game.requestNewPuzzle("easy");
      game.applyHint();
      await switching;
      await game.idle();
      return prompts.length===1 && prompts[0].includes("保存できていない") && !saveWarning.hidden;
    } finally {
      Storage.prototype.setItem=original;
      window.confirm=()=>true;
    }
  })()`),true);
  await run('keepLocal.click()');
  console.log('switch waits for edits arriving during save OK');

  await run('game.requestNewPuzzle("easy")');
  assert.equal(await run(`(async()=>{
    const original=Storage.prototype.setItem;
    try {
      Storage.prototype.setItem=()=>{throw new DOMException("full","QuotaExceededError")};
      game.applyHint();
      await game.idle();
    } finally { Storage.prototype.setItem=original; }
    const before=location.href, board=game.state.userBoard.join('');
    const entry=window.navigation?.currentEntry?.key;
    let prompted=false;
    window.confirm=()=>{prompted=true;return false};
    await new Promise(resolve=>{
      addEventListener('hashchange',()=>setTimeout(resolve,0),{once:true});
      history.back();
    });
    for(let i=0;i<50 && location.href!==before;i++) await new Promise(resolve=>setTimeout(resolve,10));
    return prompted && location.href===before && window.navigation?.currentEntry?.key===entry &&
      game.state.userBoard.join('')===board && !saveWarning.hidden;
  })()`),true);
  await run('keepLocal.click()');
  console.log('browser back cancellation preserves unsaved changes OK');

  assert.equal(await run(`(async()=>{
    const original=Worker;
    let terminated=false;
    window.Worker=class {terminate(){terminated=true} postMessage(){throw Error("post failed")}};
    const fallback=await game.validateAsync(game.state.puzzle);
    if(!terminated || fallback?.grade!==game.state.level) throw Error("worker cleanup");
    terminated=false;
    window.Worker=class {terminate(){terminated=true} postMessage(){}};
    try { return await game.validateAsync(game.state.puzzle)===null && terminated; }
    finally { window.Worker=original; }
  })()`),true);
  const prevClockInfo = await run(`(() => {
    const id = game.state.puzzle.join('');
    game.state.elapsedSeconds += 3;
    const expected = game.state.elapsedSeconds;
    window.leaving = true;
    location.hash = 'p=invalid';
    return { id, expected };
  })()`);
  await ready();
  assert.equal(await run('errorBox.textContent.includes("共有URL")'),true);
  assert.equal(await run(`(() => {
    const raw = localStorage.getItem(game.STORAGE_KEY + '_time:' + '${prevClockInfo.id}');
    const parsed = raw && raw.startsWith('{') ? JSON.parse(raw).seconds : Number(raw);
    return parsed >= ${prevClockInfo.expected};
  })()`), true);
  console.log('validation timeout, hashchange clock flush and invalid link notice OK');

  const same=await run('location.href');
  sessionId=first;
  await run('window.leaving=true');
  await send('Page.navigate',{url:same}); await ready();
  const edit=(sid,expr)=>send('Runtime.evaluate',{expression:expr,awaitPromise:true},sid);
  const results=await Promise.all([first,second].map((sid,i)=>edit(sid,
    '(async()=>{'+(i?'game.applyHint()':'autoMemoToggleBtn.click()')+';await game.idle();return saveWarning.hidden})()')));
  assert.deepEqual(results.map(r=>r.result.value).sort(),[false,true]);
  sessionId=results[0].result.value ? first : second;
  console.log('concurrent tabs retain one revision and report one conflict OK');

  assert.deepEqual(await run(`[
    game.formatHintTechnique([], '隠れたシングル'),
    game.formatHintTechnique(['ポインティング'], '隠れたシングル'),
    game.formatHintTechnique(['裸のペア', 'ボックス・ライン削減'], '裸のシングル'),
    game.formatHintTechnique(['裸のペア', 'ポインティング', '隠れたペア'], '隠れたシングル')
  ]`), [
    '隠れたシングル',
    'ポインティング → 隠れたシングル',
    '裸のペア、ボックス・ライン削減 → 裸のシングル',
    '裸のペア、ポインティング、隠れたペア → 隠れたシングル'
  ]);
  assert.equal(html.includes('中級手筋＋'), false);
  assert.equal(html.includes('基本・中級'), false);
  const hardHint = await run(`(() => {
    const puzzle = '800000000003600000070090200050007000000045700000100030001000068008500010090000400'.split('').map(Number);
    const savedSol = game.state.solution;
    try {
      game.state.solution = Array(81).fill(1);
      const hint = game.findLogicalHint(puzzle, -1);
      const r = Math.floor(hint.target / 9), c = hint.target % 9;
      const br = Math.floor(r / 3) * 3, bc = Math.floor(c / 3) * 3;
      const seen = new Set();
      for (let i = 0; i < 9; i++) {
        seen.add(puzzle[r * 9 + i]);
        seen.add(puzzle[i * 9 + c]);
        seen.add(puzzle[(br + Math.floor(i / 3)) * 9 + bc + (i % 3)]);
      }
      const direct = [1,2,3,4,5,6,7,8,9].filter(d => !seen.has(d));
      return { technique: hint.technique, steps: hint.steps, summary: hint.summary, direct };
    } finally {
      game.state.solution = savedSol;
    }
  })()`);
  assert.equal(hardHint.technique, '仮置き（背理法）');
  assert.deepEqual(hardHint.steps, []);
  assert.equal(hardHint.summary.includes('{' + hardHint.direct.join(', ') + '}'), true);
  assert.equal(hardHint.summary.includes('Jellyfish'), false);
  const prunedHint = await run(`game.findLogicalHint('000304007020709430473050109001000950302590001050000200005070090034900060600205010'.split('').map(Number), -1)`);
  assert.equal(prunedHint.technique, '裸のペア → 隠れたシングル');
  assert.equal(prunedHint.steps.length, 1);
  assert.equal(prunedHint.steps[0].startsWith('【裸のペア】'), true);
  const chainHint = await run(`game.findLogicalHint('645183002912574683378962001001237060520600017060051200000705026056020004200016000'.split('').map(Number), -1)`);
  assert.equal(chainHint.technique, 'ポインティング、裸のペア → 裸のシングル');
  assert.equal(chainHint.steps.length, 4);
  assert.equal(chainHint.stepDetails.length, 4);
  console.log('hint technique labels OK');

  await send('Emulation.setDeviceMetricsOverride',{width:320,height:700,deviceScaleFactor:1,mobile:true});
  assert.equal(await run(`(async () => {
    const s = game.state;
    const savedBoard = s.userBoard.join('');
    const beforeHints = s.hintsUsed;
    hintBtn.click();
    if (s.userBoard.join('') !== savedBoard || s.hintsUsed !== beforeHints) throw Error('preview mutated board');
    if (s.hintExplanation?.stage !== 'preview' || hintBtn.textContent !== 'この1手を入れる' || hintApplyBtn.hidden) throw Error('preview ui');
    if (!boardWrap.classList.contains('hint-coords') || board.querySelectorAll('.hint-target').length !== 1) throw Error('preview highlight');
    if (!hintOverlaySvg.classList.contains('visible') || getComputedStyle(hintOverlaySvg).pointerEvents !== 'none') throw Error('preview overlay');
    if (document.documentElement.scrollWidth > 320) throw Error('coord overflow');
    const colTexts = [...document.querySelectorAll('#coordCols .coord-chip')].map(c => c.textContent).join('');
    const rowTexts = [...document.querySelectorAll('#coordRows .coord-chip')].map(c => c.textContent).join('');
    if (colTexts !== 'ABCDEFGHI' || rowTexts !== '123456789') throw Error('coord labels');
    const a1Label = board.querySelector('.cell[data-idx="0"]').getAttribute('aria-label');
    const c3Label = board.querySelector('.cell[data-idx="20"]').getAttribute('aria-label');
    if (!a1Label.startsWith('A1、') || !c3Label.startsWith('C3、')) throw Error('cell coord label');
    const chips = [...document.querySelectorAll('.coord-chip')];
    if (chips.some(c => { const r = c.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth || r.top < 0; })) throw Error('coord clipped');
    if (numpad.getBoundingClientRect().bottom > innerHeight || board.getBoundingClientRect().top < 0 ||
        hintExplainBox.getBoundingClientRect().bottom > innerHeight) throw Error('preview layout');
    if (getComputedStyle(hintExplainBox).position !== 'fixed') throw Error('mobile hint not fixed sheet');
    if (hintExplainBox.getBoundingClientRect().top < board.getBoundingClientRect().bottom - 0.5) throw Error('preview overlaps board');
    hintMinimizeBtn.click();
    if (!hintExplainBox.classList.contains('minimized') || hintMinimizeBtn.getAttribute('aria-expanded') !== 'false') throw Error('hint minimize failed');
    const miniRect = hintExplainBox.getBoundingClientRect();
    const dockRect = playControls.getBoundingClientRect();
    if (miniRect.bottom > dockRect.top + 0.5 || miniRect.top < board.getBoundingClientRect().bottom - 0.5) throw Error('minimized hint layout');
    memoToggleBtn.click();
    game.inputNumber(s.solution[s.selectedIdx]);
    if (s.hintExplanation?.stage !== 'preview' || !hintExplainBox.classList.contains('minimized')) throw Error('memo cleared preview');
    game.inputNumber(s.solution[s.selectedIdx]);
    memoToggleBtn.click();
    hintMinimizeBtn.click();
    if (hintExplainBox.classList.contains('minimized') || hintMinimizeBtn.getAttribute('aria-expanded') !== 'true') throw Error('hint expand failed');
    if (hintExplainBox.getBoundingClientRect().top < board.getBoundingClientRect().bottom - 0.5 ||
        hintExplainBox.getBoundingClientRect().bottom > innerHeight) throw Error('re-expanded hint layout');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    if (s.hintExplanation || boardWrap.classList.contains('hint-coords') || hintBtn.textContent !== '1手ヒント') throw Error('esc close');
    if (hintOverlaySvg.classList.contains('visible') || hintOverlaySvg.childElementCount !== 0) throw Error('esc overlay clear');
    // オーバーレイ消去後にセル操作・入力が問題なく行えることを確認
    const opIdx = s.userBoard.indexOf(0);
    const opCell = board.querySelector('.cell[data-idx="' + opIdx + '"]');
    opCell.click();
    if (s.selectedIdx !== opIdx) throw Error('post-close select');
    game.inputNumber(s.solution[opIdx]);
    if (s.userBoard[opIdx] !== s.solution[opIdx]) throw Error('post-close input');
    game.undoLastMove();
    hintBtn.click();
    hintApplyBtn.click();
    if (s.hintsUsed !== beforeHints + 1 || s.hintExplanation?.stage !== 'applied' || !hintApplyBtn.hidden || hintBtn.textContent !== '1手ヒント') throw Error('apply stage');
    if (!boardWrap.classList.contains('hint-coords') || !hintOverlaySvg.classList.contains('visible')) throw Error('applied highlight missing');
    pauseBtn.click();
    if (boardWrap.classList.contains('hint-coords') || board.querySelector('.hint-target') || hintOverlaySvg.classList.contains('visible') || hintOverlaySvg.childElementCount !== 0) throw Error('pause hid highlight');
    resumeOverlayBtn.click();
    game.undoLastMove();
    // 複数ステップのヒントでステップ切替ハイライトと結論ボタンを検証
    const prev = { puzzle: s.puzzle, solution: s.solution, userBoard: s.userBoard, memos: s.memos, autoMemo: s.autoMemo, autoMemoExcluded: s.autoMemoExcluded, hintMask: s.hintMask, selectedIdx: s.selectedIdx, hintExplanation: s.hintExplanation };
    try {
      const chainBoard = '645183002912574683378962001001237060520600017060051200000705026056020004200016000'.split('').map(Number);
      const ev = await game.validateAsync(chainBoard);
      s.puzzle = chainBoard.slice();
      s.userBoard = chainBoard.slice();
      s.solution = ev.solution;
      s.memos = Array(81).fill(0);
      s.autoMemo = false;
      s.autoMemoExcluded = Array(81).fill(0);
      s.hintMask = Array(81).fill(false);
      s.selectedIdx = chainBoard.indexOf(0);
      s.hintExplanation = null;
      game.renderBoard();
      hintBtn.click();
      const chainSheet = hintExplainBox.getBoundingClientRect();
      const chainBoardRect = board.getBoundingClientRect();
      const chainDockRect = playControls.getBoundingClientRect();
      if (chainSheet.height <= chainDockRect.height) throw Error('long hint did not expand past dock');
      if (chainSheet.top < chainBoardRect.bottom - 0.5 || chainSheet.bottom > innerHeight || chainBoardRect.top < 0) throw Error('long hint sheet layout');
      if ([...document.querySelectorAll('.coord-chip')].some(c => c.getBoundingClientRect().top < 0)) throw Error('long hint clipped coord');
      const stepBtns = [...hintExplainSteps.querySelectorAll('.hint-step-btn')];
      if (stepBtns.length !== 4 || !hintConclusionBtn.hidden) throw Error('step buttons');
      stepBtns[0].click();
      if (s.hintExplanation.activeStep !== 0 || hintConclusionBtn.hidden ||
          !board.querySelector('.hint-focus') || !board.querySelector('.hint-elim')) throw Error('step highlight');
      const stepSheet = hintExplainBox.getBoundingClientRect();
      if (stepSheet.top < board.getBoundingClientRect().bottom - 0.5 || stepSheet.bottom > innerHeight) throw Error('step sheet layout');
      hintConclusionBtn.click();
      if (s.hintExplanation.activeStep !== -1 || !hintConclusionBtn.hidden) throw Error('conclusion reset');

      // メモで既に解消している消去ステップは非表示になることを検証
      const fullHint = s.hintExplanation.pendingHint;
      // 1) 手動メモ：結論マスに正解候補のみ記入済みなら前提ステップをすべて省略
      s.hintExplanation = null;
      s.memos = Array(81).fill(0);
      s.memos[fullHint.target] = 1 << (fullHint.digit - 1);
      hintBtn.click();
      if (s.hintExplanation.steps.length !== 0 || s.hintExplanation.technique !== '裸のシングル' ||
          !s.hintExplanation.summary.includes('現在のメモでは')) throw Error('manual memo resolved all');
      // 2) 手動メモ：未解消の候補がメモに残っていれば前提ステップを表示
      s.hintExplanation = null;
      s.memos = Array(81).fill(0);
      s.memos[fullHint.target] = 0x1ff;
      hintBtn.click();
      if (s.hintExplanation.steps.length !== 4) throw Error('manual memo unresolved');
      // 3) 自動メモ：一部ステップの消去対象を除外済みならそのステップだけ省略
      s.hintExplanation = null;
      s.memos = Array(81).fill(0);
      s.autoMemo = true;
      s.autoMemoExcluded = Array(81).fill(0);
      for (const idx of fullHint.stepDetails[0].elimCells) s.autoMemoExcluded[idx] = 0x1ff;
      hintBtn.click();
      if (s.hintExplanation.steps.length >= 4 || s.hintExplanation.steps.includes(fullHint.steps[0])) throw Error('auto memo partial skip');
      // 4) 自動メモ：複数消去マスのうち一部だけ除外済みなら elimCells から解消済みマスを除外
      const multiStep = fullHint.stepDetails.find(d => d.elimCells.length >= 2);
      if (!multiStep) throw Error('expected multi-cell elim step');
      s.hintExplanation = null;
      s.autoMemoExcluded = Array(81).fill(0);
      const resolvedCell = multiStep.elimCells[0];
      s.autoMemoExcluded[resolvedCell] = 0x1ff;
      hintBtn.click();
      const shown = s.hintExplanation.stepDetails.find(d => d.text === multiStep.text);
      if (shown && shown.elimCells.includes(resolvedCell)) throw Error('resolved cell still highlighted');
      // 4b) 自動メモで結論マスの正解候補まで誤って除外している場合は「現在のメモでは」と誤案内せず論理ステップを表示
      s.hintExplanation = null;
      s.autoMemo = true;
      s.autoMemoExcluded = Array(81).fill(0);
      s.autoMemoExcluded[fullHint.target] = 0x1ff;
      hintBtn.click();
      if (s.hintExplanation.steps.length === 0 || s.hintExplanation.summary.includes('現在のメモでは')) {
        throw Error('broken auto memo should fall back to logical steps');
      }
      // 4c) 手動メモに正解候補と無効候補の両方が入っている場合も「現在のメモでは」と誤案内しない
      s.hintExplanation = null;
      s.autoMemo = false;
      s.memos = Array(81).fill(0);
      const invalidPeerDigit = [1,2,3,4,5,6,7,8,9].find(d => d !== fullHint.digit && s.userBoard.some((v, idx) => v === d && (Math.floor(idx/9) === Math.floor(fullHint.target/9) || idx%9 === fullHint.target%9)));
      s.memos[fullHint.target] = (1 << (fullHint.digit - 1)) | (1 << (invalidPeerDigit - 1));
      hintBtn.click();
      if (s.hintExplanation.steps.length === 0 || s.hintExplanation.summary.includes('現在のメモでは')) {
        throw Error('extra invalid manual memo should fall back to logical steps');
      }
      // 5) 隠れたシングルでもメモ解消時に前提ステップが省略されることを検証
      const prunedBoard = '000304007020709430473050109001000950302590001050000200005070090034900060600205010'.split('').map(Number);
      const ev2 = await game.validateAsync(prunedBoard);
      s.puzzle = prunedBoard.slice();
      s.userBoard = prunedBoard.slice();
      s.solution = ev2.solution;
      s.memos = Array(81).fill(0);
      s.autoMemo = true;
      s.autoMemoExcluded = Array(81).fill(0);
      s.selectedIdx = prunedBoard.indexOf(0);
      s.hintExplanation = null;
      const baseHidden = game.findLogicalHint(prunedBoard, -1);
      for (const idx of baseHidden.stepDetails[0].elimCells) {
        s.autoMemoExcluded[idx] = 1 << (baseHidden.digit - 1);
      }
      hintBtn.click();
      if (s.hintExplanation.steps.length !== 0 || s.hintExplanation.technique !== '隠れたシングル' ||
          !s.hintExplanation.summary.includes('現在のメモでは')) throw Error('hidden single memo resolved');
      // 5b) 隠れたシングルでも結論マスから正解候補を誤って除外している場合は論理ステップを表示
      s.hintExplanation = null;
      s.autoMemoExcluded[baseHidden.target] = 1 << (baseHidden.digit - 1);
      hintBtn.click();
      if (s.hintExplanation.steps.length === 0 || s.hintExplanation.summary.includes('現在のメモでは')) {
        throw Error('broken hidden single memo should fall back to logical steps');
      }
    } finally {
      Object.assign(s, prev);
      game.renderBoard();
    }
    return true;
  })()`), true);
  console.log('two-stage hint, board highlights, coords and step switching OK');

  await send('Emulation.setDeviceMetricsOverride',{width:1280,height:720,deviceScaleFactor:1,mobile:false});
  assert.equal(await run(`(() => {
    hintBtn.click();
    const ok = getComputedStyle(hintExplainBox).position === 'static' &&
      getComputedStyle(hintMinimizeBtn).display === 'none' &&
      hintExplainBox.getBoundingClientRect().right <= board.getBoundingClientRect().left + 0.5 &&
      !document.body.classList.contains('mobile-hint-open');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    return ok && !hintExplainBox.classList.contains('visible');
  })()`), true);
  await send('Emulation.setDeviceMetricsOverride',{width:320,height:700,deviceScaleFactor:1,mobile:true});

  const advCases = [
    ['裸のトリプル', 'nakedTriple', 'master', '968010250002598600051062090803900506090046030600835902080603120006000380030080467'],
    ['隠れたトリプル', 'hiddenTriple', 'expert', '640175023070628040200493670024501000167349080000702104050907006030856000706204050'],
    ['X-Wing', 'xWing', 'hard', '005602010302509046760003052506107294000925060920006075100264587600351429254798631'],
    ['XY-Wing', 'xyWing', 'hard', '005672010302509746760003052506107294007925060920006075100264587678351429254798631'],
    ['Skyscraper', 'skyscraper', 'expert', '308700006700240803020300071087460300060903740030027600870602034003074060600030107'],
    ['2-String Kite', 'twoStringKite', 'expert', '287540096405679820060280400000100002000020000620007500006352784043700209072004630'],
    ['XYZ-Wing', 'xyzWing', 'master', '128050940745000018369184725684519237937628451251473000572001064816040500493065102'],
    ['W-Wing', 'wWing', 'master', '450003162062004003030026040843217600275869314691435728314098206926301480587642931'],
    ['Swordfish', 'swordfish', 'master', '384250910761938524090401003010500098000192050950780001120605009609820105040319672']
  ];
  for (const [techLabel, statKey, expectedGrade, str] of advCases) {
    assert.equal(await run(`(async () => {
      const board = '${str}'.split('').map(Number);
      const ev = await game.validateAsync(board);
      if (!ev || ev.grade !== '${expectedGrade}' || ev.stats.${statKey} <= 0) throw Error('eval ${statKey} ' + ev?.grade);
      const hint = game.findLogicalHint(board, -1);
      if (!hint) throw Error('missing hint ${statKey}');
      if (hint.digit !== ev.solution[hint.target]) throw Error('hint digit mismatch');
      const detail = hint.stepDetails.find(d => d.tech === '${techLabel}');
      if (!detail || !detail.focusCells.length || !detail.elimCells.length || !detail.unitCells.length || !detail.visual || !detail.keepCands?.length) throw Error('step detail ${statKey}');
      if (!hint.steps.some(s => s.startsWith('【${techLabel}】'))) throw Error('step text ${statKey}');
      if (!hint.technique.includes('${techLabel}')) throw Error('hint tech ' + hint.technique);
      if (!hint.previewSummary || !hint.summary.includes(String(hint.digit))) throw Error('summaries');
      return true;
    })()`), true);
  }
  console.log('advanced techniques (triples, X-Wing, XY/XYZ/W-Wing, Skyscraper, 2-String Kite, Swordfish) OK');

  assert.equal(await run(`(async () => {
    const s = game.state;
    const prev = { puzzle: s.puzzle, solution: s.solution, userBoard: s.userBoard, memos: s.memos, autoMemo: s.autoMemo, autoMemoExcluded: s.autoMemoExcluded, hintMask: s.hintMask, selectedIdx: s.selectedIdx, hintExplanation: s.hintExplanation };
    try {
      const xwBoard = '005602010302509046760003052506107294000925060920006075100264587600351429254798631'.split('').map(Number);
      const ev = await game.validateAsync(xwBoard);
      s.puzzle = xwBoard.slice();
      s.userBoard = xwBoard.slice();
      s.solution = ev.solution;
      s.memos = Array(81).fill(0);
      s.autoMemo = true;
      s.autoMemoExcluded = Array(81).fill(0);
      s.hintMask = Array(81).fill(false);
      s.selectedIdx = xwBoard.indexOf(0);
      s.hintExplanation = null;
      game.renderBoard();
      hintBtn.click();
      const xwStepIdx = s.hintExplanation.stepDetails.findIndex(d => d.tech === 'X-Wing');
      if (xwStepIdx < 0) throw Error('no xwing step');
      const stepBtns = [...hintExplainSteps.querySelectorAll('.hint-step-btn')];
      stepBtns[xwStepIdx].click();
      if (!hintOverlaySvg.classList.contains('visible') || hintOverlaySvg.dataset.kind !== 'xWing') throw Error('xwing overlay kind');
      const xwText = s.hintExplanation.steps[xwStepIdx];
      if (!xwText.includes('列A') || !xwText.includes('列I') || !xwText.includes('行1') || !xwText.includes('行5')) throw Error('xwing coord naming: ' + xwText);
      if (hintOverlaySvg.querySelectorAll('.ho-xwing-rect').length !== 1) throw Error('xwing rect');
      if (hintOverlaySvg.querySelectorAll('.ho-xwing-line').length !== 2) throw Error('xwing lines');
      if (hintOverlaySvg.querySelectorAll('.ho-cand-circle').length !== 4) throw Error('xwing circles');
      if (hintOverlaySvg.querySelectorAll('.ho-cand-strike').length < 1) throw Error('xwing strikes');
      // オーバーレイ表示中でも盤面セルをクリックして選択変更できること
      const otherEmpty = s.userBoard.findIndex((v, i) => v === 0 && i !== s.selectedIdx);
      const rect = board.querySelector('.cell[data-idx="' + otherEmpty + '"]').getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (!hit || !board.contains(hit)) throw Error('overlay blocked pointer');
      hintCloseBtn.click();
      if (s.hintExplanation || hintOverlaySvg.classList.contains('visible') || hintOverlaySvg.childElementCount !== 0) throw Error('close btn overlay clear');
      // 高度な手筋が必要な盤面でも、メモ上すでに候補が1つだけ（正解）に絞られたマスがあればそちらを先に案内すること
      const skyBoard = '308700006700240803020300071087460300060903740030027600870602034003074060600030107'.split('').map(Number);
      const skyEv = await game.validateAsync(skyBoard);
      s.puzzle = skyBoard.slice();
      s.userBoard = skyBoard.slice();
      s.solution = skyEv.solution;
      s.autoMemo = true;
      s.memos = Array(81).fill(0);
      s.autoMemoExcluded = Array(81).fill(0);
      s.hintMask = Array(81).fill(false);
      const singleIdx = skyBoard.findIndex(v => v === 0);
      const solBit = 1 << (skyEv.solution[singleIdx] - 1);
      s.autoMemoExcluded[singleIdx] = 0x1ff & ~solBit;
      s.selectedIdx = skyBoard.lastIndexOf(0);
      s.hintExplanation = null;
      game.renderBoard();
      hintBtn.click();
      if (s.hintExplanation.technique !== '裸のシングル' || s.hintExplanation.steps.length !== 0 || s.hintExplanation.pendingHint.target !== singleIdx) {
        throw Error('memo single should precede skyscraper: ' + s.hintExplanation.technique);
      }
      hintCloseBtn.click();
      return true;
    } finally {
      Object.assign(s, prev);
      game.renderBoard();
    }
  })()`), true);
  console.log('X-Wing SVG overlay and pointer passthrough OK');

  assert.equal(await run(`(() => {
    const ALL = 0x1ff;
    const bit = d => 1 << (d - 1);
    const m = (...ds) => ds.reduce((v, d) => v | bit(d), 0);
    const no1 = ALL & ~bit(1);
    const no12 = ALL & ~m(1, 2);
    const s = game.state;
    const prevExp = s.hintExplanation;
    try {
      const cases = [
        ['nakedQuad', 'unitGroup', false, false, { 0: m(1,2,3), 1: m(2,3,4), 2: m(1,3,4), 3: m(1,2,4) }],
        ['hiddenQuad', 'unitGroup', false, false, { 0: m(1,2,5,6,7,8,9), 3: m(2,3,5,6,7,8,9), 6: m(3,4,5,6,7,8,9), 4: m(1,4,5,6,7,8,9), 1: m(5,6,7,8,9), 2: m(5,6,7,8,9), 5: m(5,6,7,8,9), 7: m(5,6,7,8,9), 8: m(5,6,7,8,9) }],
        ['emptyRectangle', 'emptyRectangle', false, false, (() => {
          const ov = {};
          for (const r of [0,1,2]) for (const c of [0,1,2]) ov[r*9+c] = no1;
          ov[1] = ALL; ov[9] = ALL; ov[18] = ALL;
          for (let r = 0; r < 9; r++) ov[r*9+4] = no1;
          ov[4] = ALL; ov[40] = ALL;
          return ov;
        })()],
        ['remotePairs', 'remotePairs', false, false, (() => {
          const ov = {};
          for (let c = 0; c < 9; c++) { ov[c] = no12; ov[27+c] = no12; ov[63+c] = no12; }
          for (let r = 0; r < 9; r++) { ov[r*9+4] = no12; ov[r*9+7] = no12; }
          for (const idx of [0,4,31,34,70,65]) ov[idx] = m(1,2);
          return ov;
        })()],
        ['simpleColoring', 'simpleColoring', false, false, (() => {
          const ov = {};
          for (const r of [0,3,7]) for (let c = 0; c < 9; c++) ov[r*9+c] = no1;
          for (const c of [4,7]) for (let r = 0; r < 9; r++) ov[r*9+c] = no1;
          for (const idx of [0,4,31,34,70,65]) ov[idx] = ALL;
          return ov;
        })()],
        ['finnedXWing', 'finnedXWing', false, false, (() => {
          const ov = {};
          for (let c = 0; c < 9; c++) { ov[c] = no1; ov[27+c] = no1; }
          for (const idx of [0,4,27,31,32]) ov[idx] = ALL;
          return ov;
        })()],
        ['jellyfish', 'swordfish', false, false, (() => {
          const ov = {};
          for (const r of [0,3,6,7]) for (let c = 0; c < 9; c++) ov[r*9+c] = no1;
          for (const idx of [0,3,6,30,33,34,54,60,61,63,66,70]) ov[idx] = ALL;
          return ov;
        })()],
        ['uniqueRectangle', 'uniqueRectangle', true, false, (() => {
          const ov = {};
          for (let c = 0; c < 9; c++) ov[c] = no12;
          for (let r = 0; r < 9; r++) ov[r*9] = no12;
          for (const r of [0,1,2]) for (const c of [0,1,2]) ov[r*9+c] = no12;
          ov[0] = m(1,2); ov[1] = m(1,2); ov[27] = m(1,2); ov[28] = m(1,2,3,4,5);
          return ov;
        })()],
        ['bugPlusOne', 'bugPlusOne', true, true, { 0: m(1,2,3), 1: m(1,3), 9: m(2,3), 3: m(2,3), 12: m(3,4), 13: m(2,4), 27: m(1,3), 28: m(1,4), 37: m(3,4), 30: m(2,4), 31: m(2,3), 40: m(3,4) }]
      ];
      for (const [statKey, visualKind, allowUniq, emptyOnly, ov] of cases) {
        const grid = new Int8Array(81).fill(emptyOnly ? 1 : 0);
        const cands = new Int16Array(81).fill(emptyOnly ? 0 : ALL);
        for (const [k, v] of Object.entries(ov)) { grid[Number(k)] = 0; cands[Number(k)] = v; }
        let info = null;
        const res = game.applyCandidateElimination(grid, cands, step => { info = step; }, allowUniq);
        if (res !== statKey || !info || info.visual?.kind !== visualKind || !info.keepCands?.length || !info.elims?.length) {
          throw Error('new tech failed: ' + statKey + ' got ' + res);
        }
        s.hintExplanation = {
          stage: 'preview', title: info.tech, technique: info.tech,
          steps: [info.text], stepDetails: [info],
          finalHighlight: { unitCells: [], blockerCells: [], target: -1 },
          activeStep: 0, summary: '', isWarning: false
        };
        game.renderBoard();
        if (!hintOverlaySvg.classList.contains('visible') || hintOverlaySvg.dataset.kind !== visualKind) {
          throw Error('new tech overlay failed: ' + statKey);
        }
      }
      return true;
    } finally {
      s.hintExplanation = prevExp;
      game.renderBoard();
    }
  })()`), true);
  console.log('extended SudokuBliss techniques (Quads, ER, Remote Pairs, Coloring, Finned X-Wing, Jellyfish, UR, BUG+1) OK');

  assert.equal(await run(`(() => {
    const s = game.state;
    const saved = { puzzle: s.puzzle, userBoard: s.userBoard, cleared: s.cleared, selectedIdx: s.selectedIdx };
    try {
      s.puzzle = [];
      s.userBoard = [];
      s.cleared = false;
      if (game.getConflictSet().size !== 0 || game.canEditBoard()) return false;
      game.renderBoard();
      if (board.children.length !== 0 || !checkBtn.disabled || !toggleAnswerBtn.disabled || !pauseBtn.disabled || !board.inert) return false;
      if (statusText.textContent !== '問題がありません') return false;
      game.runAnswerCheck();
      if (s.cleared) return false;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      return true;
    } finally {
      s.puzzle = saved.puzzle;
      s.userBoard = saved.userBoard;
      s.cleared = saved.cleared;
      s.selectedIdx = saved.selectedIdx;
      game.renderBoard();
    }
  })()`), true);
  assert.equal(await run(`(async () => {
    const origRevoke = URL.revokeObjectURL;
    const origWorker = window.Worker;
    let revoked = 0, activeWhenPosted = false;
    URL.revokeObjectURL = (u) => { revoked++; origRevoke.call(URL, u); };
    window.Worker = class {
      postMessage() {
        activeWhenPosted = revoked === 0;
        setTimeout(() => this.onmessage({ data: 'ok' }), 10);
      }
      terminate() {}
    };
    try {
      const out = await game.runWorker('test', 1000);
      return out === 'ok' && activeWhenPosted && revoked === 1;
    } finally {
      URL.revokeObjectURL = origRevoke;
      window.Worker = origWorker;
    }
  })()`), true);
  assert.equal(await run(`(async () => {
    const id = '9'.padStart(81, '0');
    const puzzle = Array.from(id, Number);
    const key = game.prefix + id;
    localStorage.setItem(key, JSON.stringify({ puzzle, userBoard: puzzle, level: 'unknown', updatedAt: {toString:null}, elapsedSeconds:-9 }));
    const legacyId = '8'.padStart(81, '0');
    const legacyPuzzle = Array.from(legacyId, Number);
    const legacyKey = game.prefix + legacyId;
    localStorage.setItem(legacyKey, JSON.stringify({ puzzle: legacyPuzzle, userBoard: legacyPuzzle, level: 'simple', updatedAt: 1, elapsedSeconds: 5 }));
    const wrongKey=game.prefix+'0'.repeat(81);
    localStorage.setItem(wrongKey,JSON.stringify({puzzle:Array(81).fill(0),userBoard:Array(81).fill(1)}));
    savedGames.open = false;
    savedGames.open = true;
    await new Promise(r => setTimeout(r, 50));
    localStorage.removeItem(wrongKey);
    const texts = Array.from(savedList.querySelectorAll('button')).map(b => b.textContent);
    localStorage.removeItem(key);
    localStorage.removeItem(legacyKey);
    savedGames.open = false;
    return texts.includes('誤りあり · 00:00') && texts.includes('残り 80 マス · 00:00') && texts.some(t => t.startsWith('初級 · 残り 80 マス · 00:05'));
  })()`), true);
  console.log('empty board, redo shortcut, worker revoke and history label OK');
  await run(`localStorage.setItem(game.prefix+game.state.puzzle.join(''),'{');window.leaving=true`);
  await send('Page.reload'); await ready();
  assert.equal(await run(`(async()=>{
    const key=game.prefix+game.state.puzzle.join('');
    if (saveWarning.hidden || !saveMessage.textContent.includes('復元できません') ||
        !game.canEditBoard() || !restartBtn.disabled) return false;
    game.applyHint();
    await game.idle();
    window.confirm=()=>false;
    keepLocal.click();
    await game.idle();
    if (localStorage.getItem(key)!=='{') return false;
    const setItem=Storage.prototype.setItem;
    const clock=game.STORAGE_KEY+'_time:'+game.state.puzzle.join('');
    localStorage.setItem(clock,'77');
    try {
      Storage.prototype.setItem=()=>{throw new DOMException('full','QuotaExceededError')};
      window.confirm=()=>true;
      keepLocal.click();
      await game.idle();
      if (localStorage.getItem(key)!=='{' || saveWarning.hidden ||
          keepLocal.textContent!=='このタブの内容で上書き') return false;
      game.state.elapsedSeconds=999;
      await game.saveProgress(false);
    } finally { Storage.prototype.setItem=setItem; }
    await game.saveProgress(false);
    if (localStorage.getItem(clock)!=='77') return false;
    window.confirm=()=>{localStorage.setItem(key,'newer');return true};
    keepLocal.click();
    await game.idle();
    if (localStorage.getItem(key)!=='newer' || saveWarning.hidden || !board.inert) return false;
    window.confirm=()=>true;
    keepLocal.click();
    await game.idle();
    if (!saveWarning.hidden || restartBtn.disabled || JSON.parse(localStorage.getItem(key)).hintsUsed!==1) return false;
    const other=JSON.stringify({...JSON.parse(localStorage.getItem(key)),answerViewed:true});
    localStorage.setItem(key,other);
    game.state.autoMemo=!game.state.autoMemo;
    await game.saveProgress();
    if (saveWarning.hidden || !board.inert) return false;
    try {
      Storage.prototype.setItem=()=>{throw new DOMException('full','QuotaExceededError')};
      keepLocal.click();
      await game.idle();
      if (saveWarning.hidden || !board.inert || loadOther.hidden ||
          keepLocal.textContent!=='このタブの内容で上書き' || localStorage.getItem(key)!==other) return false;
    } finally { Storage.prototype.setItem=setItem; }
    const otherClock=localStorage.getItem(clock);
    game.state.elapsedSeconds=1234;
    await game.saveProgress(false);
    if (localStorage.getItem(clock)!==otherClock) return false;
    keepLocal.click();
    await game.idle();
    return saveWarning.hidden && !board.inert && localStorage.getItem(key)!==other;
  })()`),true);
  console.log('damaged save and failed overwrite keep authorization OK');
  assert.equal(await run(`(()=>{
    // Non-BUG all-bivalue+1 state: digit 1 appears 3 times in row 0, col 0, box 0,
    // AND digit 4 appears 3 times in row 1 -> must NOT trigger BUG+1.
    const grid = Array(81).fill(9);
    const cands = Array(81).fill(0);
    const b = (...ds) => ds.reduce((m, d) => m | (1 << (d - 1)), 0);
    const set = (r, c, mask) => { const idx = r * 9 + c; grid[idx] = 0; cands[idx] = mask; };
    set(0, 0, b(1, 2, 3)); // bugIdx
    set(0, 1, b(1, 2));
    set(0, 2, b(1, 3));
    set(1, 0, b(1, 4));
    set(2, 0, b(1, 5));
    set(1, 3, b(4, 5));
    set(1, 4, b(4, 6));
    const tech = game.applyCandidateElimination(grid, cands, null, true);
    return tech !== 'bugPlusOne';
  })()`),true);
  assert.equal(await run(`(()=>{
    const s = game.state;
    const empty = s.userBoard.findIndex((v, i) => s.puzzle[i] === 0 && v === 0);
    if (empty < 0) return true;
    const wrong = s.solution[empty] === 1 ? 2 : 1;
    s.selectedIdx = empty;
    game.inputNumber(wrong);
    hintBtn.click();
    const warned = Boolean(s.hintExplanation?.isWarning) && hintExplainBox.classList.contains('visible');
    hintCloseBtn.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    const closedAndFocused = !hintExplainBox.classList.contains('visible') && document.activeElement === hintBtn;
    eraseBtn.click();
    const erased = s.userBoard[empty] === 0 && eraseBtn.disabled && eraseBtn.textContent === '消す';
    const beforeTheme = document.documentElement.getAttribute('data-theme');
    themeToggleBtn.click();
    const themeSynced = document.documentElement.getAttribute('data-theme') !== beforeTheme &&
      themeToggleBtn.getAttribute('aria-pressed') === String(document.documentElement.getAttribute('data-theme') === 'dark');
    themeToggleBtn.click();
    return warned && closedAndFocused && erased && themeSynced;
  })()`),true);
  console.log('BUG+1 soundness, wrong-input hint, focus restore and erase OK');

  // Inline SVG favicon & @media print check
  assert.equal(await run(`document.querySelector('link[rel="icon"]').href.startsWith('data:image/svg+xml')`), true);
  await send('Emulation.setEmulatedMedia', { media: 'print' });
  assert.equal(await run(`(() => {
    const dockHidden = getComputedStyle(playControls).display === 'none';
    const hintHidden = getComputedStyle(hintExplainBox).display === 'none';
    const ctrlHidden = getComputedStyle(document.querySelector('.controls')).display === 'none';
    const hdrShown = getComputedStyle(printHeader).display === 'block';
    const boardShown = getComputedStyle(board).display === 'grid';
    return dockHidden && hintHidden && ctrlHidden && hdrShown && boardShown;
  })()`), true);
  await send('Emulation.setEmulatedMedia', { media: '' });
  console.log('favicon and print stylesheet OK');

  // Redo, Shift+1..9 instant memo, H/C/P shortcuts, digit highlight & lock
  assert.equal(await run(`(() => {
    const s = game.state;
    const empty = s.userBoard.findIndex((v, i) => s.puzzle[i] === 0 && v === 0);
    if (empty < 0) return false;
    const d = s.solution[empty];
    s.selectedIdx = empty;
    s.memoMode = false;
    s.autoMemo = false;
    s.memos[empty] = 0;
    game.renderBoard();

    // Shift+digit toggles memo without changing memoMode
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '!', code: 'Digit' + d, shiftKey: true }));
    if (s.memoMode || !(s.memos[empty] & (1 << (d - 1)))) throw Error('Shift+digit memo failed');
    // Undo & toast Redo button
    game.undoLastMove();
    if (toastRedoBtn.hidden || (s.memos[empty] & (1 << (d - 1)))) throw Error('toast redo missing');
    toastRedoBtn.click();
    if (!(s.memos[empty] & (1 << (d - 1)))) throw Error('toast redo failed');
    // Ctrl+Shift+Z & Ctrl+Y
    game.undoLastMove();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Z', ctrlKey: true, shiftKey: true }));
    if (!(s.memos[empty] & (1 << (d - 1)))) throw Error('Ctrl+Shift+Z redo failed');
    game.undoLastMove();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true }));
    if (!(s.memos[empty] & (1 << (d - 1)))) throw Error('Ctrl+Y redo failed');
    game.undoLastMove();

    // H (hint), C (check), P (pause/resume)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'h' }));
    if (!s.hintExplanation) throw Error('H hint shortcut failed');
    hintCloseBtn.click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c' }));
    if (!s.checkErrors) throw Error('C check shortcut failed');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'p' }));
    if (!s.paused) throw Error('P pause failed');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'p' }));
    if (s.paused) throw Error('P resume failed');

    // Fixed-cell digit highlight
    const fixed = s.puzzle.findIndex(v => v > 0);
    const fixedDigit = s.puzzle[fixed];
    s.selectedIdx = fixed;
    game.renderBoard();
    numpad.children[fixedDigit - 1].click();
    if (s.highlightDigit !== fixedDigit || !numpad.children[fixedDigit - 1].classList.contains('highlighted')) throw Error('digit highlight failed');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    if (s.highlightDigit !== 0) throw Error('Esc did not clear highlight');

    // Number Lock (digit lock) mode
    assistToggleBtn.click();
    if (assistPanel.hidden) throw Error('assistPanel did not open');
    digitLockBtn.click();
    if (!s.digitLockMode) throw Error('digitLockMode off');
    numpad.children[d - 1].click();
    if (s.lockedDigit !== d) throw Error('lockedDigit not set');
    board.querySelector('.cell[data-idx="' + empty + '"]').click();
    if (s.userBoard[empty] !== d) throw Error('locked digit tap did not place');
    game.undoLastMove();
    digitLockBtn.click();
    assistToggleBtn.click();
    return true;
  })()`), true);
  console.log('redo, shortcuts, digit highlight and number lock OK');

  // Checkpoints (仮置き), cell coloring, and old-save backward compatibility
  const cpTest = await run(`(async () => {
    const s = game.state;
    const key = game.prefix + s.puzzle.join('');
    // Old save lacking checkpoint & cellColors
    const oldData = JSON.parse(localStorage.getItem(key));
    delete oldData.checkpoint;
    delete oldData.cellColors;
    localStorage.setItem(key, JSON.stringify(oldData));
    return { id: s.puzzle.join(''), empty: s.userBoard.findIndex((v, i) => s.puzzle[i] === 0 && v === 0) };
  })()`);
  await run('window.leaving=true');
  await send('Page.reload'); await ready();
  assert.equal(await run(`(async () => {
    const s = game.state;
    if (s.checkpoint !== null || s.cellColors.some(Boolean)) throw Error('old save defaults wrong');
    const empty = ${cpTest.empty};
    s.selectedIdx = empty;
    game.renderBoard();
    // Apply cell color 1 and verify mark-color class
    assistToggleBtn.click();
    document.querySelector('.color-swatch-btn[data-color="1"]').click();
    if (s.cellColors[empty] !== 1 || !board.children[empty].classList.contains('mark-color-1')) throw Error('color mark failed');
    // Start checkpoint and place tentative digit
    checkpointBtn.click();
    if (!s.checkpoint || checkpointBar.hidden) throw Error('checkpoint did not start');
    const d = s.solution[empty];
    game.inputNumber(d);
    if (!board.children[empty].classList.contains('tentative-cell')) throw Error('tentative-cell missing');
    await game.idle();
    return true;
  })()`), true);
  await run('window.leaving=true');
  await send('Page.reload'); await ready();
  assert.equal(await run(`(async () => {
    const s = game.state;
    const empty = ${cpTest.empty};
    if (!s.checkpoint || s.cellColors[empty] !== 1 || checkpointBar.hidden) throw Error('checkpoint/color did not persist');
    // Revert restores pre-checkpoint board and Undo brings back tentative move
    checkpointRevertBtn.click();
    if (s.checkpoint !== null || s.userBoard[empty] !== 0) throw Error('revert failed');
    game.undoLastMove();
    if (!s.checkpoint || s.userBoard[empty] === 0) throw Error('undo revert failed');
    // Commit clears checkpoint while keeping digit
    checkpointCommitBtn.click();
    if (s.checkpoint !== null || s.userBoard[empty] === 0 || !checkpointBar.hidden) throw Error('commit failed');
    clearColorsBtn.click();
    if (s.cellColors.some(Boolean)) throw Error('clear colors failed');
    assistToggleBtn.click();
    await game.idle();
    return true;
  })()`), true);
  console.log('checkpoints, cell coloring and old-save compatibility OK');

  // Hint learning upgrades: apply elims, tech guide, soft hint, contradiction chain, clear stats, prefetch cache
  await run('window.leaving=true');
  await send('Page.navigate', { url: pathToFileURL(dir + '/game.html').href + '#p=645183002912574683378962001001237060520600017060051200000705026056020004200016000&l=master' });
  await ready();
  assert.equal(await run(`(async () => {
    const s = game.state;
    const prev = { puzzle: s.puzzle, solution: s.solution, userBoard: s.userBoard, memos: s.memos, autoMemo: s.autoMemo, autoMemoExcluded: s.autoMemoExcluded, hintMask: s.hintMask, selectedIdx: s.selectedIdx, hintExplanation: s.hintExplanation, softHint: s.softHint, hintsUsed: s.hintsUsed };
    try {
      // 1) "メモに反映" updates autoMemoExcluded without incrementing hintsUsed
      s.memos = Array(81).fill(0);
      s.autoMemo = true;
      s.autoMemoExcluded = Array(81).fill(0);
      s.hintMask = Array(81).fill(false);
      s.selectedIdx = s.puzzle.indexOf(0);
      s.hintExplanation = null;
      s.softHint = false;
      const beforeHints = s.hintsUsed;
      game.renderBoard();
      hintBtn.click();
      if (hintApplyElimsBtn.hidden) throw Error('hintApplyElimsBtn hidden');
      const beforeSteps = s.hintExplanation.steps.length;
      hintApplyElimsBtn.click();
      await game.idle();
      if (!saveWarning.hidden) throw Error('unexpected save warning after apply elims');
      if (s.hintsUsed !== beforeHints || !s.autoMemoExcluded.some(Boolean) || s.hintExplanation?.stage !== 'preview') throw Error('apply elims failed');
      game.undoLastMove();
      await game.idle();
      if (s.autoMemoExcluded.some(Boolean)) throw Error('undo elims failed');
      if (beforeSteps < 1) throw Error('expected steps');

      // 2) Tech guide dialog via #hintTechBadge
      hintBtn.click();
      hintTechBadge.click();
      if (!techDialog.open || techDialogList.querySelectorAll('.tech-item').length !== 25) throw Error('techDialog failed');
      techDialogCloseBtn.click();
      if (techDialog.open) throw Error('techDialog did not close');
      hintCloseBtn.click();

      // 3) Progressive softHint (nudge -> preview -> applied)
      s.softHint = true;
      hintBtn.click();
      if (s.hintExplanation?.stage !== 'nudge' || hintOverlaySvg.classList.contains('visible') || hintBtn.textContent !== '注目マスを見る') {
        throw Error('nudge stage failed');
      }
      hintRevealBtn.click();
      if (s.hintExplanation?.stage !== 'preview' || !hintOverlaySvg.classList.contains('visible') || hintBtn.textContent !== 'この1手を入れる') {
        throw Error('promote nudge failed');
      }
      hintCloseBtn.click();
      s.softHint = false;

      // 4) Expert contradiction chain & SVG overlay
      const expBoard = '308700006700240803020300071087460300060903740030027600870602034003074060600030107'.split('').map(Number);
      const expEv = await game.validateAsync(expBoard);
      s.puzzle = expBoard.slice();
      s.userBoard = expBoard.slice();
      s.solution = expEv.solution;
      s.autoMemo = false;
      s.memos = Array(81).fill(0);
      s.autoMemoExcluded = Array(81).fill(0);
      s.hintExplanation = null;
      game.renderBoard();
      const expHint = game.findLogicalHint(expBoard, -1);
      if (!expHint) throw Error('missing expert hint');
      if (expHint.technique === '仮置き（背理法）' && expHint.stepDetails.length > 0) {
        s.hintExplanation = {
          stage: 'preview', title: expHint.technique, technique: expHint.technique,
          steps: expHint.steps, stepDetails: expHint.stepDetails,
          finalHighlight: expHint.finalHighlight, activeStep: 0, summary: expHint.previewSummary, isWarning: false
        };
        game.renderBoard();
        if (hintOverlaySvg.dataset.kind !== 'contradiction') throw Error('contradiction overlay missing');
      }
      // Also directly verify contradiction overlay rendering
      s.hintExplanation = {
        stage: 'preview', title: '仮置き（背理法）', technique: '仮置き（背理法）',
        steps: ['test'], stepDetails: [{ tech: '仮置き（背理法）', unitCells: [], focusCells: [1, 2], elimCells: [3], elims: [], keepCands: [], visual: { kind: 'contradiction', cells: [1, 2, 3], conflictIdx: 3 } }],
        finalHighlight: { unitCells: [], blockerCells: [], target: 1 }, activeStep: 0, summary: '', isWarning: false
      };
      game.renderBoard();
      if (hintOverlaySvg.dataset.kind !== 'contradiction' || !hintOverlaySvg.querySelector('.ho-warning-rect')) throw Error('contradiction svg failed');
      return true;
    } finally {
      Object.assign(s, prev);
      game.renderBoard();
    }
  })()`), true);

  // Post-clear stats breakdown stability
  assert.equal(await run(`(() => {
    const s = game.state;
    const prev = { userBoard: s.userBoard.slice(), cleared: s.cleared, showAnswer: s.showAnswer, paused: s.paused };
    try {
      s.userBoard = s.solution.slice();
      s.cleared = true;
      s.paused = false;
      game.renderBoard();
      const statsEl = clearBanner.querySelector('.clear-stats');
      if (!statsEl || !statsEl.textContent.includes('スコア')) throw Error('missing clear stats');
      const snap = clearBanner.textContent;
      s.showAnswer = true;
      game.renderBoard();
      return clearBanner.textContent === snap;
    } finally {
      s.userBoard = prev.userBoard;
      s.cleared = prev.cleared;
      s.showAnswer = prev.showAnswer;
      s.paused = prev.paused;
      game.renderBoard();
    }
  })()`), true);

  // Prefetch cache hit avoids invoking Worker
  assert.deepEqual(await run(`(async () => {
    const cachedBoard = '005602010302509046760003052506107294000925060920006075100264587600351429254798631'.split('').map(Number);
    const ev = await game.validateAsync(cachedBoard);
    game.cancelPrefetch();
    game.prefetchedPuzzles.set(ev.grade, { puzzle: cachedBoard, solution: ev.solution, holes: cachedBoard.filter(v => !v).length, evaluation: ev, attempts: 1, matchedExact: true });
    let workerCalled = false;
    const origWorker = window.Worker;
    const origConfirm = window.confirm;
    window.confirm = () => true;
    window.Worker = class extends origWorker { postMessage(x) { workerCalled = true; super.postMessage(x); } };
    try {
      await game.requestNewPuzzle(ev.grade);
      return {
        workerCalled,
        matched: game.state.puzzle.join('') === cachedBoard.join(''),
        stillCached: game.prefetchedPuzzles.has(ev.grade),
        warnHidden: saveWarning.hidden,
        err: errorBox.textContent
      };
    } finally {
      window.Worker = origWorker;
      window.confirm = origConfirm;
      game.cancelPrefetch();
    }
  })()`), { workerCalled: false, matched: true, stillCached: false, warnHidden: true, err: '' });
  console.log('hint learning tools, contradiction overlay, clear stats and prefetch cache OK');
  if (process.env.TEST_NO_WEB_LOCKS) {
    const savedBoard=await run('localStorage.setItem(game.STORAGE_KEY,"{");game.state.userBoard.join("")');
    const {identifier:idbFailId}=await send('Page.addScriptToEvaluateOnNewDocument',{source:`
      const open=indexedDB.open;
      indexedDB.open=function(...args){
        indexedDB.open=open;
        window.migrationLockFailed=true;
        throw new DOMException('Temporary lock failure','UnknownError');
      };
    `});
    await run('window.leaving=true');
    await send('Page.reload'); await ready();
    await send('Page.removeScriptToEvaluateOnNewDocument',{identifier:idbFailId});
    assert.equal(await run('window.migrationLockFailed && game.state.userBoard.join("")'),savedBoard);
    assert.equal(await run(`(async()=>{
      const tx=IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction=function(...args){
        IDBDatabase.prototype.transaction=tx;
        throw new DOMException('Closing','InvalidStateError');
      };
      await game.saveProgress();
      if (saveWarning.hidden) return false;
      keepLocal.click();
      await game.idle();
      return saveWarning.hidden;
    })()`),true);
    await run('localStorage.removeItem(game.STORAGE_KEY)');
    console.log('IndexedDB migration and closed transaction recovery OK');
  }
} finally {
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  clearTimeout(timeout);
  if (chrome.pid && chrome.exitCode === null) {
    chrome.kill();
    const killTimer = setTimeout(() => { try { chrome.kill('SIGKILL'); } catch {} }, 2000);
    await exited;
    clearTimeout(killTimer);
  }
  rmSync(dir,{recursive:true,force:true,maxRetries:3});
}
