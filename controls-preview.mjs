import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {readFile, mkdtemp, mkdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

let previewHtml = '';
const routes = {'/': ['beta/app.html','text/html'], '/app.js': ['app.js','text/javascript'], '/style.css': ['style.css','text/css']};
const server = createServer(async (req,res) => {
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  if (path === '/preview') { res.writeHead(200,{'Content-Type':'text/html'}).end(previewHtml); return; }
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
  await command('Emulation.setDeviceMetricsOverride',{width:760,height:428,deviceScaleFactor:2,mobile:true});
  await command('Emulation.setTouchEmulationEnabled',{enabled:true});
  await page(`
    joined=true; host=false; up={open:true}; me='viewer'; ui.landing.hidden=true; ui.room.hidden=false;
    window.ErevAndroid={};
    window.fixture=document.createElement('canvas'); fixture.width=1520; fixture.height=856;
    window.ctx=fixture.getContext('2d');
    const paint=()=>{
      ctx.save();ctx.scale(2,2);
      const sky=ctx.createLinearGradient(0,0,0,428);
      sky.addColorStop(0,'#222639');sky.addColorStop(.62,'#78515a');sky.addColorStop(1,'#df8e66');
      ctx.fillStyle=sky;ctx.fillRect(0,0,760,428);
      const light=ctx.createRadialGradient(539,154,11,539,154,133);
      light.addColorStop(0,'#ffcf97b0');light.addColorStop(1,'#ffb47d00');
      ctx.fillStyle=light;ctx.fillRect(400,12,278,280);
      ctx.fillStyle='#ffbf8a';ctx.beginPath();ctx.arc(539,154,36,0,2*Math.PI);ctx.fill();
      const ridge=(points,color)=>{
        ctx.fillStyle=color;ctx.beginPath();ctx.moveTo(0,428);
        for (const [x,y] of points) ctx.lineTo(x,y);
        ctx.lineTo(760,428);ctx.closePath();ctx.fill();
      };
      ridge([[0,266],[76,215],[118,243],[210,158],[283,251],[327,207],[405,257],[480,237],[550,198],[594,223],[668,177],[760,241]],'#554450');
      ridge([[0,297],[82,265],[150,314],[239,222],[322,273],[364,324],[427,263],[496,300],[575,239],[640,307],[712,251],[760,274]],'#363440');
      ridge([[0,344],[83,309],[152,347],[236,332],[290,373],[365,336],[449,354],[534,306],[618,358],[691,331],[760,348]],'#22252d');
      ctx.font='600 11px system-ui';ctx.fillStyle='#f4f5efd9';ctx.fillText('SAMPLE SHARED VIDEO',22,27);
      ctx.restore();
    };
    paint();setInterval(paint,150);
    window.demoStream=fixture.captureStream(12);
    streams.set(key('presenter','screen'),demoStream);
    applyShared('presenter'); fullscreenButton.click();
  `);
  await until(()=>page("watchStage.classList.contains('screen-expanded') && ui.screen.videoWidth===1520 && !ui.screen.paused"),'fullscreen shared video');
  const shade="getComputedStyle(watchStage.querySelector('.stage-controls')).opacity";
  await until(()=>page(shade+"==='0'"),'controls hidden');
  const capture=()=>command('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
  const hidden=(await capture()).data;
  await command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:380,y:196}]});
  await command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await until(()=>page(shade+"==='1'"),'controls visible');
  const shown=(await capture()).data;
  previewHtml=`<!doctype html><meta charset="utf-8"><title>Erev screen-share controls</title><style>
    *{box-sizing:border-box}body{margin:0;background:#131512;color:#f5f7ef;padding:28px 32px;
      font-family:system-ui,sans-serif} h1{font-size:26px;margin:0 0 18px;letter-spacing:-.025em}
    h2{margin:0 0 8px;font-size:16px;font-weight:650;color:#c8ef61}
    figure{margin:0 0 18px} img{display:block;width:760px;height:428px;border-radius:12px;outline:1px solid #363a31}
  </style><h1>Erev screen-share controls</h1>
    <figure><h2>After 3 seconds · controls hidden</h2><img src="data:image/png;base64,${hidden}"></figure>
    <figure><h2>After a tap · controls visible</h2><img src="data:image/png;base64,${shown}"></figure>`;
  await command('Emulation.setDeviceMetricsOverride',{width:824,height:1038,deviceScaleFactor:2,mobile:false});
  await command('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/preview'});
  await until(()=>page("document.title==='Erev screen-share controls' && Array.from(document.images).every(image=>image.complete&&image.naturalWidth>0)"),'comparison preview');
  const preview=await capture();
  await mkdir('erev-preview',{recursive:true});
  await writeFile('erev-preview/Erev-Screen-Share-Preview.png',Buffer.from(preview.data,'base64'));
  console.log('Captured actual Erev fullscreen controls before and after a tap.');
} catch (error) {
  console.error(chromeLog);
  throw error;
} finally {
  ws?.close();
  browser.kill();
  server.close();
}

