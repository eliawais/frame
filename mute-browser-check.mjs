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
  for (let i=0; i<160; i++) {
    const answer = await fn();
    if (answer) return answer;
    await delay(100);
  }
  throw new Error('Timed out waiting for '+description);
}
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
const profile = await mkdtemp(join(tmpdir(),'erev-mute-'));
const browser = spawn(process.env.EREV_TEST_CHROME || 'google-chrome',['--headless','--no-sandbox','--disable-dev-shm-usage','--remote-debugging-port=9222',
  '--user-data-dir='+profile,'--autoplay-policy=no-user-gesture-required','--allow-loopback-in-peer-connection','about:blank'],{stdio:['ignore','ignore','pipe']});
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
  await until(()=>page("typeof stageMute !== 'undefined' && !!stageMute.onclick"),'app initialization');
  assert.equal(await page('stageMute.hidden'),true);

  await page(`
    joined=true; host=true; me='me'; ui.landing.hidden=true; ui.room.hidden=false;
    window.testCanvas=document.createElement('canvas');
    testCanvas.width=640; testCanvas.height=480;
    window.testPainter=testCanvas.getContext('2d');
    setInterval(()=>{testPainter.fillStyle='lime';testPainter.fillRect(0,0,640,480);},40);
    window.videoStream=testCanvas.captureStream(24);
    window.testContext=new AudioContext();
    window.tone=testContext.createOscillator();
    window.audioOutput=testContext.createMediaStreamDestination();
    tone.connect(audioOutput); tone.start();
    window.soundTrack=audioOutput.stream.getAudioTracks()[0];
    window.micTrack=soundTrack.clone();
    localAV.addTrack(micTrack);
    videoStream.addTrack(soundTrack);
    setShareStream(videoStream);
    applyShared(me);
    true
  `);
  await until(()=>page("ui.screen.videoWidth===640 && !stageMute.hidden"),'host share');
  assert.deepEqual(await page("([stageMute.textContent,ui.screen.muted,soundTrack.enabled,micTrack.enabled])"),['Mute share',true,true,true]);

  await page('testContext.resume()');
  await page(`
    window.sender=new RTCPeerConnection(); window.receiver=new RTCPeerConnection();
    window.completeIce=async (connection, description)=>{
      await connection.setLocalDescription(description);
      for(let tries=0;connection.iceGatheringState!=='complete'&&tries<50;tries++)await new Promise(r=>setTimeout(r,50));
      return connection.localDescription;
    };
    window.audioArrival=new Promise(resolve=>receiver.ontrack=e=>resolve(e.streams[0]));
    sender.addTrack(soundTrack,videoStream);
    (async()=>{
      await receiver.setRemoteDescription(await completeIce(sender,await sender.createOffer()));
      await sender.setRemoteDescription(await completeIce(receiver,await receiver.createAnswer()));
      window.received=await audioArrival;
      window.analyser=testContext.createAnalyser(); analyser.fftSize=1024;
      window.measure=testContext.createMediaStreamSource(received); measure.connect(analyser);
      window.rms=()=>{
        const data=new Float32Array(analyser.fftSize); analyser.getFloatTimeDomainData(data);
        return Math.sqrt(data.reduce((sum,n)=>sum+n*n,0)/data.length);
      };
    })()
  `);
  try {
    await until(()=>page('rms() > 0.02'),'audible audio at peer');
  } catch (error) {
    console.log(await page(`(async()=>({audioContext:testContext.state,send:sender.connectionState,receive:receiver.connectionState,
      rms:rms(),audio:[...(await receiver.getStats()).values()].filter(s=>s.type==='inbound-rtp').map(s=>[s.packetsReceived,s.audioLevel])}))()`));
    throw error;
  }
  await page('stageMute.click()');
  assert.deepEqual(await page("([stageMute.textContent,soundTrack.enabled,micTrack.enabled,videoStream.getVideoTracks()[0].enabled])"),['Unmute share',false,true,true]);
  await until(()=>page('rms() < 0.005'),'silence at peer while shared audio is muted');
  await page(`window.lateTrack=micTrack.clone();videoStream.addTrack(lateTrack);
    videoStream.dispatchEvent(new MediaStreamTrackEvent('addtrack',{track:lateTrack}));`);
  assert.equal(await page('lateTrack.enabled'),false);
  await page('stageMute.click()');
  await until(()=>page('rms() > 0.02'),'audio restored at peer');

  await page(`
    localScreen=null; host=false; up={open:true};
    streams.set(key('presenter','screen'),videoStream);
    applyShared('presenter');
  `);
  await until(()=>page("!stageMute.hidden && !screenZoom.hidden"),'watcher controls');
  await page('stageMute.click()');
  assert.deepEqual(await page("([stageMute.textContent,ui.screen.muted,soundTrack.enabled,micTrack.enabled])"),['Unmute',true,true,true]);
  assert.ok(await page('rms() > 0.02'));
  await command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:2,mobile:true});
  await page("window.ErevAndroid={}; fullscreenButton.click();");
  await until(()=>page("watchStage.classList.contains('screen-expanded')"),'Android fullscreen fallback');
  assert.ok(await page("stageMute.getBoundingClientRect().left >= 0 && zoomToggle.getBoundingClientRect().right < fullscreenButton.getBoundingClientRect().left"));
  await page('stageMute.click()');
  assert.deepEqual(await page("([stageMute.textContent,ui.screen.muted])"),['Mute',false]);
  await page("applyShared(''); window.videoOnly=new MediaStream(videoStream.getVideoTracks());setShareStream(videoOnly);applyShared(me);");
  assert.equal(await page('stageMute.hidden'),true);
  await page(`
    localScreen=null; applyShared('');
    movieState={kind:'youtube'}; youtubeStage.hidden=false; ui.movie.hidden=true;
    window.ytEvents=[];
    youtubeSession={ready:true,player:{mute:()=>ytEvents.push('mute'),unMute:()=>ytEvents.push('unMute')}};
    updateStageMute();stageMute.click();stageMute.click();
  `);
  assert.deepEqual(await page('ytEvents'),['mute','unMute']);
  console.log('Passed: host audio muted at a real WebRTC receiver, mic and video unaffected, late audio track stays muted, viewer mute local, Android fullscreen layout, YouTube audio controls, video-only shares.');
} catch (error) {
  console.error(chromeLog);
  throw error;
} finally {
  ws?.close();
  browser.kill();
  server.close();
}

