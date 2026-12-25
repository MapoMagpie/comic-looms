import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import { parseHTML } from 'linkedom';

async function load(path, globals, expose) {
  const source = await readFile(new URL('../' + path, import.meta.url), 'utf8');
  const code = ts.transpileModule(source.replace(/^import .*;\r?\n/gm, '').replace(/^export (?:default )?/gm, ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
  }).outputText;
  return vm.runInNewContext(code + '\n;({' + expose + '})', { URL, AbortController, console, setTimeout, clearTimeout, ...globals });
}

async function harness() {
  const { document, window } = parseHTML('<html><body><div id="host"></div></body></html>');
  const host = document.querySelector('#host');
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = '<div class="ehvp-root"><div class="big-img-frame" tabindex="0"></div><input></div>';
  const root = shadow.querySelector('.ehvp-root'), reader = shadow.querySelector('.big-img-frame'), input = shadow.querySelector('input');
  let active = null, restores = 0;
  Object.defineProperty(shadow, 'activeElement', { get: () => active });
  reader.focus = options => { assert.equal(options.preventScroll, true); active = reader; restores++; };
  const globals = { document, window, ADAPTER: { conf: { muted:false, volume:30 } }, saveConf() {}, evLog() {}, clamp:(x,min,max)=>Math.max(min,Math.min(max,x)), q:(s,r)=>r.querySelector(s),
    i18n: { keyboard: { 'video-play-pause': { get:()=> 'Play' } } } };
  const focus = await load('src/utils/reader-focus.ts', globals, 'focusReaderSurface,keepReaderFocusOnMouse');
  const progress = await load('src/utils/progress-bar.ts', globals, 'onMouse');
  const {VideoControl} = await load('src/ui/video-control.ts', {...globals,...focus,...progress}, 'VideoControl');
  const {AnimationControl} = await load('src/ui/animation-control.ts', {...globals,...focus}, 'AnimationControl');
  const restore = () => focus.focusReaderSurface(reader);
  const mouse = (target,type='mousedown',detail=type === 'click' ? 1 : 0) => {
    const event = new window.Event(type,{bubbles:true,cancelable:true});
    Object.defineProperty(event,'button',{value:0});
    Object.defineProperty(event,'detail',{value:detail});
    target.dispatchEvent(event);return event;
  };
  return {document,window,root,reader,input,VideoControl,AnimationControl,restore,mouse,setActive:v=>active=v,active:()=>active,restores:()=>restores};
}

test('video play, mute and progress controls return mouse focus to the reader',async()=>{
  const h=await harness();const video=h.document.createElement('video');
  let paused=true,plays=0,pauses=0;
  Object.defineProperty(video,'paused',{get:()=>paused});video.play=()=>{paused=false;plays++;return Promise.resolve()};video.pause=()=>{paused=true;pauses++;};
  video.currentTime=0;video.duration=100;h.reader.append(video);
  const control=new h.VideoControl(h.root,h.restore);control.attach(video);
  for(const button of [control.ui.playBTN,control.ui.volumeBTN]){
    h.setActive(button);assert.equal(h.mouse(button).defaultPrevented,true);
    h.mouse(button,'mouseup');assert.equal(h.active(),h.reader);
    h.setActive(button);h.mouse(button,'click');assert.equal(h.active(),h.reader);
    // Enter/Space and assistive-technology activation produce detail === 0.
    h.setActive(button);const previousCalls=plays+pauses;const previousMuted=video.muted;
    h.mouse(button,'click',0);assert.equal(h.active()===button,true,"keyboard click should keep video toolbar focus");
    if(button===control.ui.playBTN)assert.ok(plays+pauses>previousCalls);
    else assert.equal(video.muted,!previousMuted);
  }
  for(const bar of [control.ui.progress,control.ui.volumeProgress]){
    h.setActive(bar);h.mouse(bar,'mouseup');assert.equal(h.active(),h.reader);
  }
  assert.ok(plays>0);assert.ok(pauses>0);
  control.detach();
});

test('animation mouse controls return focus, keyboard slider input does not',async()=>{
  const h=await harness();const img=h.document.createElement('img');h.reader.append(img);
  const anim=new h.AnimationControl(img,h.root,h.restore);anim.count=6;let toggled=0;anim.action=()=>{toggled++;};let sought=-1;anim.seek=i=>{sought=i;};anim.createBar();
  h.setActive(anim.button);assert.equal(h.mouse(anim.button).defaultPrevented,true);h.mouse(anim.button,'click');assert.equal(h.active(),h.reader);
  h.setActive(anim.button);h.mouse(anim.button,'click',0);assert.equal(h.active()===anim.button,true,"keyboard click should keep animation button focus");assert.equal(toggled,2);
  h.setActive(anim.progress);anim.progress.value='3';anim.progress.dispatchEvent(new h.window.Event('input',{bubbles:true}));
  assert.equal(sought,3);assert.equal(h.active(),anim.progress);
  h.mouse(anim.progress,'click',0);assert.equal(h.active()===anim.progress,true,'keyboard/AT click should keep slider focus');
  anim.progress.dispatchEvent(new h.window.Event('pointerup',{bubbles:true}));assert.equal(h.active(),h.reader);
  h.setActive(anim.progress);h.mouse(anim.progress,'click');assert.equal(h.active(),h.reader);
  anim.destroy();
});

test('focus is not moved to a collapsed or detached reader',async()=>{
  const h=await harness();h.setActive(h.input);h.restore();assert.equal(h.active(),h.reader);
  h.restore();assert.equal(h.restores(),1);
  h.reader.classList.add('big-img-frame-collapse');h.setActive(h.input);h.restore();assert.equal(h.active(),h.input);
  h.reader.classList.remove('big-img-frame-collapse');h.root.classList.add('ehvp-root-collapse');h.restore();assert.equal(h.active(),h.input);
  h.root.classList.remove('ehvp-root-collapse');h.reader.remove();h.restore();assert.equal(h.active(),h.input);
});
