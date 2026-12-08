import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('app.js', import.meta.url),'utf8');
const section = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));
const messages = [];
const remote = {id:'mobile', mic:true};
const streamTrack = {kind:'audio', readyState:'live', muted:false};
const audio = {srcObject:{getAudioTracks:()=>[streamTrack]}, muted:false, paused:false,
  pause(){this.paused=true;}};
const video = {playing:true, packets:2100};
let now = 10000;
let packets = 0;
let sampleError = false;
let receivers = 0;
const livePath = {peerConnection:{getReceivers:()=>[{track:streamTrack,
  async getStats(){receivers++;if(sampleError)throw Error('stats unavailable');
    return new Map([['voice',{type:'inbound-rtp',kind:'audio',packetsReceived:packets}],['other',{type:'inbound-rtp',kind:'video',packetsReceived:video.packets}]]);
  }}]}};
const context = vm.createContext({
  Date:{now:()=>now}, WeakMap, Map, Set, Promise,
  voicePacketSamples:new WeakMap(), voicePacketTimeout:6500, checkingVoicePackets:false,
  voiceWarmUntil:new Map(), voiceMissingSince:new Map(), voiceRequestAt:new Map(), voiceBackup:new Set(),
  voiceMode:false, voicePreferBackup:false, voiceContext:{state:'running'}, voiceLast:new Map(),
  voiceNeedsTap:false, callMuted:false,
  joined:true, leaving:false, host:false, up:{open:true}, me:'viewer', roster:new Map([[remote.id,remote]]),
  incoming:new Map(), key:(id,kind)=>id+'|'+kind,
  roomScreenConnection:()=>livePath, voiceElement:(id)=>id===remote.id?audio:null,
  playVoice:(a)=>{a.paused=false;}, updateVoiceStatus:()=>{},
  clearVoicePlayback:id=>context.voiceLast.delete(id),
  toHost:msg=>messages.push(msg),
});
vm.runInContext(section('function directVoiceTrack(id)', 'function updateVoiceStatus()'),context);
const run = expr=>vm.runInContext(expr,context);
const sample = async(ms=0)=>{now+=ms;await run('checkVoicePackets()');};

assert.equal(run("directVoiceReady('mobile')"),true);
await sample();
assert.equal(run("voicePacketsFlowing('mobile')"),false,'Video RTP cannot count as voice');
await sample(3500);
assert.equal(run("voiceBackup.has('mobile')"),false);
await sample(3000);
assert.equal(run("voiceBackup.has('mobile')"),true,'Automatically route stalled audio over the working room');
assert.ok(messages.some(m=>m.type==='voiceBackup'&&m.target==='mobile'&&m.enabled));
assert.equal(video.playing,true);

run("voiceLast.set('mobile', Date.now());updateVoiceRoute('mobile')");
assert.equal(audio.muted,true,'Working backup avoids duplicate playback');
packets=24;
await sample(3000);
assert.equal(run("voiceBackup.has('mobile')"),false);
assert.equal(audio.muted,false);
assert.equal(audio.paused,false);
assert.ok(messages.some(m=>m.type==='voiceBackup'&&m.enabled===false));

await sample(3000);
assert.equal(run("voicePacketsFlowing('mobile')"),true);
await sample(3500);
assert.equal(run("voiceBackup.has('mobile')"),true,'Detect a stall after a working call');
packets=32;
await sample(3000);
assert.equal(run("voiceBackup.has('mobile')"),false);

run("voicePacketSamples.delete(directVoiceTrack('mobile'))");
sampleError=true;
await sample(1000);
assert.equal(run("voicePacketsFlowing('mobile')"),true,'Keep track-state detection when receiver stats are unavailable');
const checksBefore=receivers;
run('voicePreferBackup=true');
await sample(1000);
assert.equal(receivers,checksBefore);
run("checkVoiceRetry()");
assert.equal(run("voiceBackup.has('mobile')"),true);
run("voicePreferBackup=false;voiceBackup.clear();voicePacketSamples.delete(directVoiceTrack('mobile'));requestVoiceRetry()");
assert.equal(run("voiceBackup.has('mobile')"),true,'Manual retry activates backup while waiting for voice');

context.roomScreenConnection=()=>null;
context.incoming.set('mobile|av',livePath);
sampleError=false;
packets=2;
await sample(1000);
assert.equal(run("voicePacketsFlowing('mobile')"),true,'Independent voice receivers are sampled as well');
remote.mic=false;
run("checkVoiceRetry()");
assert.equal(run("voiceBackup.has('mobile')"),false);
console.log('Passed: connected track with no audio, excluded video, automatic backup, direct recovery, mid-call stall, manual retry, legacy stats fallback, and both receiver routes.');
