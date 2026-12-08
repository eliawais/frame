import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {readFile, mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const routes = {'/': ['beta/app.html','text/html'], '/app.js': ['app.js','text/javascript'], '/style.css': ['style.css','text/css']};
const server = createServer(async (req,res) => {
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  const entry = routes[path];
  if (!entry) {res.writeHead(404).end();return;}
  let data = await readFile(new URL(entry[0], import.meta.url),'utf8');
  if (path === '/') data = data.replace(/<script defer src="https:[^>]+><\/script>/,'');
  res.writeHead(200,{'Content-Type':entry[1]}).end(data);
});
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, description) {
  for (let i=0; i<100; i++) {
    const answer = await fn();
    if (answer) return answer;
    await delay(100);
  }
  throw new Error('Timed out waiting for '+description);
}
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
const profile = await mkdtemp(join(tmpdir(),'erev-mute-'));
const browser = spawn(process.env.EREV_TEST_CHROME || 'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage','--remote-debugging-port=9222',
  '--user-data-dir='+profile,'--autoplay-policy=no-user-gesture-required','about:blank'],{stdio:['ignore','ignore','pipe']});
let chromeLog = '';
browser.stderr.on('data',x=>chromeLog=(chromeLog+x).slice(-3000));
let ws;
try {
  const port = 9222;
  const tab = await until(async () => { try { return (await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(t=>t.type==='page'); } catch { return false; } },'Chrome CDP');
  ws = new WebSocket(tab.webSocketDebuggerUrl);
  const pending=new Map();
  ws.addEventListener('message',({data})=>{
    const m=JSON.parse(data);
    if(pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id);}
  });
  await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject;});
  let nextId=0;
  async function command(method,params={}) {
    const id=++nextId;
    const response=await new Promise(resolve=>{pending.set(id,resolve);ws.send(JSON.stringify({id,method,params}));});
    if(response.error)throw new Error(JSON.stringify(response.error));
    return response.result;
  }
  async function page(expression) {
    const r=await command('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true});
    if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  await command('Page.navigate',{url:'http://127.0.0.1:'+server.address().port});
  await until(()=>page("typeof revealStageControls === 'function' && !!stageMute.onclick"),'app initialization');
  const idle="watchStage.classList.contains('stage-controls-idle')";
  const hidden="getComputedStyle(watchStage.querySelector('.stage-controls')).opacity==='0'";
  const visible="getComputedStyle(watchStage.querySelector('.stage-controls')).opacity==='1'";
  await page(`
    joined=true; host=false; up={open:true}; me='viewer'; ui.landing.hidden=true; ui.room.hidden=false;
    applyShared('presenter');
  `);
  await delay(3300);
  assert.equal(await page(idle),false,'Keep controls available while connecting');
  await page(`
    window.testCanvas=document.createElement('canvas'); testCanvas.width=480; testCanvas.height=270;
    window.paint=testCanvas.getContext('2d');
    setInterval(()=>{paint.fillStyle='lime';paint.fillRect(0,0,480,270);},30);
    window.testStream=testCanvas.captureStream(24);
    streams.set(key('presenter','screen'),testStream);
    renderStage();
  `);
  await until(()=>page("ui.screen.videoWidth===480 && !ui.screen.paused"),'stream playback');
  assert.equal(await page(visible),true);
  await until(()=>page(hidden),'desktop auto-hide');
  const center=await page(`(()=>{
    watchStage.scrollIntoView({block:'center'});
    const r=watchStage.getBoundingClientRect();
    return {x:r.left+r.width/2,y:r.top+r.height/2};
  })()`);
  await command('Input.dispatchMouseEvent',{type:'mousePressed',...center,button:'left',clickCount:1});
  await command('Input.dispatchMouseEvent',{type:'mouseReleased',...center,button:'left',clickCount:1});
  await until(()=>page(visible),'desktop click reveals controls');
  await page('renderStage();renderStage();');
  await until(()=>page(hidden),'controls hide again');
  await page('stageMute.focus()');
  await until(()=>page(visible),'keyboard-focus reveal');
  await page("stageMute.blur();");
  await page("zoomToggle.click()");
  await delay(3400);
  assert.equal(await page(visible),true,'Controls stay visible while Zoom is open');
  assert.equal(await page(idle),false);
  await page("zoomToggle.click()");
  await until(()=>page(hidden),'zoom close restarts idle timer');

  await command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:2,mobile:true});
  await command('Emulation.setTouchEmulationEnabled',{enabled:true});
  await page("window.ErevAndroid={};watchStage.click();fullscreenButton.click();");
  await until(()=>page("watchStage.classList.contains('screen-expanded')"),'Android fullscreen fallback');
  await until(()=>page(hidden),'mobile fullscreen auto-hide');
  await command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:195,y:300}]});
  await command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await until(()=>page(visible),'mobile tap reveals controls');
  assert.equal(await page("ui.screen.srcObject===testStream && !ui.screen.paused"),true);
  await until(()=>page(hidden),'mobile re-hide');
  await page("applyShared('')");
  assert.equal(await page(idle),false);
  await until(()=>page(visible),'share end restores normal stage controls');
  console.log('Passed: controls auto-hide on desktop and mobile, return on click or tap and keyboard focus, stay visible during zoom, and reset after a share.');
} catch (error) {
  console.error(chromeLog);
  throw error;
} finally {
  ws?.close();
  browser.kill();
  server.close();
}

