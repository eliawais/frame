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
const browser = spawn(process.env.EREV_TEST_CHROME || 'chromium',['--headless','--no-sandbox','--disable-dev-shm-usage','--remote-debugging-port=9222', '--mute-audio',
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
  await until(()=>page("typeof checkVoicePackets === 'function' && !!stageMute.onclick"),'app initialization');
  await command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:2,mobile:true});
  await page(`
    joined=true; me='viewer'; host=false; ui.landing.hidden=true; ui.room.hidden=false;
    window.sent=[];
    up={open:true,peer:'speaker',send:message=>sent.push(message)};
    roster.set('speaker',{id:'speaker',name:'Speaker',mic:true});
    roster.set('viewer',{id:'viewer',name:'Viewer',mic:false});
    window.canvas=document.createElement('canvas');canvas.width=480;canvas.height=270;
    window.paint=canvas.getContext('2d');
    setInterval(()=>{paint.fillStyle='lime';paint.fillRect(0,0,480,270);},30);
    window.picture=canvas.captureStream(24);
    streams.set(key('speaker','screen'),picture);
    window.testingAudio=new AudioContext();
    window.voiceStream=testingAudio.createMediaStreamDestination().stream;
    window.voiceTestTrack=voiceStream.getAudioTracks()[0];
    window.stalledVoicePackets=0;
    incoming.set(key('speaker','av'),{peer:'speaker',peerConnection:{getReceivers:()=>[
      {track:voiceTestTrack,getStats:async()=>new Map([['audio',{type:'inbound-rtp',kind:'audio',packetsReceived:stalledVoicePackets}]])}
    ]}});
    streams.set(key('speaker','av'),voiceStream);
    renderPeople();applyShared('speaker');
  `);
  await until(()=>page("ui.screen.videoWidth===480 && !ui.screen.paused"),'video keeps playing');
  await page(`
    (async()=>{
      await checkVoicePackets();
      voiceMissingSince.set('speaker',Date.now()-8000);
      await checkVoicePackets();
    })()
  `);
  assert.equal(await page("sent.some(message=>message.type==='voiceBackup'&&message.target==='speaker'&&message.enabled===true)"),true);
  await page(`
    window.startedVoice=0;window.stoppedVoice=0;
    voiceContext={
      state:'running',currentTime:4,destination:{},
      createBuffer(){return {getChannelData(){return new Float32Array(2);},duration:.01};},
      createGain(){return {gain:{value:1},connect(){},disconnect(){}};},
      createBufferSource(){return {connect(){},start(){startedVoice++;},stop(){stoppedVoice++;},disconnect(){}};}
    };
    handleGuest({type:'voicePCM',from:'speaker',data:'AAAAAA=='});
  `);
  assert.deepEqual(await page("([startedVoice,voiceElement('speaker').muted,ui.screen.paused])"),[1,true,false]);
  await page("stalledVoicePackets=20;checkVoicePackets()");
  assert.equal(await page("sent.some(message=>message.type==='voiceBackup'&&message.enabled===false)"),true);
  assert.deepEqual(await page("([stoppedVoice,voiceElement('speaker').muted,ui.screen.srcObject===picture,ui.screen.paused])"),[1,false,true,false]);
  console.log('Passed: simulated cellular audio stall activates backup voice packets while the video keeps playing, then returns to the direct voice track.');
} catch (error) {
  console.error(chromeLog);
  throw error;
} finally {
  ws?.close();
  browser.kill();
  server.close();
}

