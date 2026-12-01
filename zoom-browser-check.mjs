import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const files = new Map([
  ['/', ['beta/app.html', 'text/html']],
  ['/app.js', ['app.js', 'application/javascript']],
  ['/style.css', ['style.css', 'text/css']],
]);
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  const entry = files.get(path);
  if (!entry) { res.writeHead(404).end(); return; }
  let body = await readFile(new URL(entry[0], import.meta.url), 'utf8');
  if (path === '/') body = body.replace(/<script defer src="https:[^>]+><\/script>/, '');
  res.writeHead(200, {'Content-Type': entry[1]}).end(body);
});
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label) {
  for (let retry = 0; retry < 100; retry++) {
    try { const value = await check(); if (value) return value; } catch (error) {
      if (error.noRetry) throw error;
    }
    await delay(100);
  }
  throw Error('Timed out: ' + label);
}

const profile = await mkdtemp(join(tmpdir(), 'erev-zoom-'));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = spawn(process.env.CHROME_BIN || 'google-chrome', [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=9222', '--user-data-dir=' + profile,
  '--no-first-run', '--disable-background-networking', '--disable-crashpad-for-testing', '--autoplay-policy=no-user-gesture-required', 'about:blank',
], {stdio:['ignore','ignore','inherit'], windowsHide:true});
await new Promise((resolve, reject) => {browser.once('spawn', resolve); browser.once('error', reject);});
browser.on('exit', (code, signal) => console.log('Chrome exited', code, signal));
let ws;
try {
  const port = 9222;
  const tab = await until(async () => {
    const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
    return tabs.find(tab => tab.type === 'page');
  }, 'Tab');
  ws = new WebSocket(tab.webSocketDebuggerUrl);
  const subscribers = new Map();
  ws.addEventListener('message', ({data}) => {
    const message = JSON.parse(data);
    const done = subscribers.get(message.id);
    if (done) { subscribers.delete(message.id); done(message); }
  });
  await new Promise((resolve, reject) => {ws.onopen = resolve; ws.onerror = reject;});
  let nextId = 0;
  async function command(method, params = {}) {
    const id = ++nextId;
    const result = await new Promise(resolve => {
      subscribers.set(id, resolve);
      ws.send(JSON.stringify({id, method, params}));
    });
    if (result.error) throw Error(JSON.stringify(result.error));
    return result.result;
  }
  async function evalPage(expression, userGesture = false) {
    const result = await command('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true, userGesture});
    if (result.exceptionDetails) throw Object.assign(Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text), {noRetry:true});
    return result.result.value;
  }
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  await command('Page.navigate', {url});
  await until(() => evalPage("typeof updateScreenZoom === 'function' && !!document.getElementById('screenZoomToggle')?.onclick"), 'app initialization');
  assert.equal(await evalPage("$('screenZoom').hidden"), true);

  await evalPage(`
    joined=true; me='viewer'; up={open:true}; ui.landing.hidden=true; ui.room.hidden=false;
    window.syntheticCanvas=document.createElement('canvas');
    syntheticCanvas.width=640; syntheticCanvas.height=480;
    const ctx=syntheticCanvas.getContext('2d');
    setInterval(()=>{ctx.fillStyle='lime';ctx.fillRect(0,0,640,480);ctx.fillStyle='red';ctx.fillRect(70,50,40,40);},40);
    window.testStream=syntheticCanvas.captureStream(24);
    streams.set(key('presenter','screen'),testStream);
    applyShared('presenter','screen');
    true
  `);
  await until(() => evalPage("ui.screen.videoWidth === 640 && !$('screenZoom').hidden && !$('screenZoomFill').disabled"), 'decoded frames');
  await evalPage("$('screenZoomToggle').click();$('screenZoomRange').value='167';$('screenZoomRange').dispatchEvent(new Event('input'));");
  const desktop = await evalPage(`({visible:!$('screenZoomPanel').hidden, zoom:$('screenZoomValue').textContent,
    scale:new DOMMatrix(getComputedStyle(ui.screen).transform).a, playing:!ui.screen.paused,
    original:ui.screen.srcObject===testStream})`);
  assert.deepEqual(desktop, {visible:true,zoom:'167%',scale:1.67,playing:true,original:true});
  await evalPage("$('screenZoomFill').click()");
  assert.ok(await evalPage('Number(zoomRange.value) > 125 && Number(zoomRange.value) < 140'));
  await evalPage("$('screenZoomFit').click()");
  assert.equal(await evalPage("$('screenZoomValue').textContent"), '100%');
  async function clickFullscreen() {
    const {x,y} = await evalPage(`(() => {
      fullscreenButton.scrollIntoView({block:'center'});
      const r = fullscreenButton.getBoundingClientRect();
      return {x:r.left+r.width/2, y:r.top+r.height/2};
    })()`);
    await command('Input.dispatchMouseEvent', {type:'mousePressed', x,y,button:'left',clickCount:1});
    await command('Input.dispatchMouseEvent', {type:'mouseReleased', x,y,button:'left',clickCount:1});
  }
  await clickFullscreen();
  const desktopMode = await until(() => evalPage("document.fullscreenElement === watchStage ? 'native' : watchStage.classList.contains('screen-expanded') ? 'expanded' : ''"), 'desktop fullscreen');
  await evalPage("$('screenZoomRange').value='155';$('screenZoomRange').dispatchEvent(new Event('input'));");
  assert.equal(await evalPage("new DOMMatrix(getComputedStyle(ui.screen).transform).a"),1.55);
  await clickFullscreen();
  await until(() => evalPage("!document.fullscreenElement && !watchStage.classList.contains('screen-expanded')"),'exit desktop fullscreen');
  console.log('Desktop fullscreen mode:', desktopMode);

  await command('Emulation.setDeviceMetricsOverride', {width:390,height:844,deviceScaleFactor:2,mobile:true});
  await command('Emulation.setTouchEmulationEnabled', {enabled:true});
  await evalPage("window.ErevAndroid={};$('screenZoomFill').click();fullscreenButton.click();", true);
  await until(() => evalPage("watchStage.classList.contains('screen-expanded') && Number(zoomRange.value) > 250"), 'Android expanded fill');
  const mobile = await evalPage(`(() => {
    const stage=watchStage.getBoundingClientRect(), panel=zoomPanel.getBoundingClientRect();
    return {width:stage.width,height:stage.height,panelFits:panel.left>=stage.left&&panel.right<=stage.right,playing:!ui.screen.paused};
  })()`);
  assert.deepEqual(mobile,{width:390,height:844,panelFits:true,playing:true});
  await command('Emulation.setDeviceMetricsOverride', {width:844,height:390,deviceScaleFactor:2,mobile:true});
  await until(() => evalPage("watchStage.clientWidth===844 && Number(zoomRange.value) < 200"), 'Fill after phone rotation');
  await evalPage("applyShared('','screen')");
  assert.deepEqual(await evalPage("({hidden:screenZoom.hidden,expanded:watchStage.classList.contains('screen-expanded'),scale:ui.screen.style.getPropertyValue('--screen-zoom')})"),{hidden:true,expanded:false,scale:''});
  await evalPage("applyShared('presenter','local')");
  assert.equal(await evalPage("screenZoom.hidden"),true);
  await evalPage("applyShared('presenter','screen')");
  assert.equal(await evalPage("zoomValue.textContent"),'100%');
  await evalPage("localScreen=testStream;applyShared(me,'screen')");
  assert.equal(await evalPage("screenZoom.hidden"),true);
  console.log('Desktop and Android viewport: zoom, fit, adaptive fill, fullscreen, stream continuity, and reset passed.');
} finally {
  ws?.close();
  browser.kill();
  server.close();
}


