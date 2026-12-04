const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '../radio-online-vanillaJS');
const artifacts = '/opt/cursor/artifacts';
const YOUTUBE_STUB = [
    'window.YT=window.YT||{};',
    'window.YT.PlayerState={UNSTARTED:-1,ENDED:0,PLAYING:1,PAUSED:2,BUFFERING:3,CUED:5};',
    'window.YT.Player=function(id){',
    '  var host=document.getElementById(id);',
    '  var frame=document.createElement("iframe");',
    '  frame.id=id;',
    '  frame.title="youtube-player";',
    '  frame.src="about:blank";',
    '  if (host && host.parentNode) host.parentNode.replaceChild(frame, host);',
    '  var api={',
    '    log:[],',
    '    cueVideoById:function(){api.log.push("cue");},',
    '    loadVideoById:function(){api.log.push("load");},',
    '    playVideo:function(){api.log.push("play");},',
    '    pauseVideo:function(){api.log.push("pause");},',
    '    stopVideo:function(){api.log.push("stop");},',
    '    mute:function(){api.log.push("mute");},',
    '    unMute:function(){api.log.push("unmute");},',
    '    setVolume:function(v){api.log.push("set:"+v);},',
    '    getVolume:function(){return 40;},',
    '    isMuted:function(){return true;},',
    '    getPlayerState:function(){return 1;},',
    '    getVideoData:function(){return {video_id:"abcdefghijk"};},',
    '    setSize:function(){},',
    '    destroy:function(){}',
    '  };',
    '  window.__yt = api;',
    '  return api;',
    '};',
    'if (typeof window.onYouTubeIframeAPIReady==="function") window.onYouTubeIframeAPIReady();'
].join('\n');

function startServer() {
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
        if (rel === 'vendor/socket.io/socket.io.min.js') {
            res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
            res.end('window.io=function(){var s={on:function(){return s;},emit:function(){return s;}};return s;};');
            return;
        }
        const file = path.resolve(root, rel);
        if (file !== root && !file.startsWith(root + path.sep)) {
            res.writeHead(403);
            res.end();
            return;
        }
        fs.readFile(file, (err, buf) => {
            if (err) {
                res.writeHead(404);
                res.end();
                return;
            }
            const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
            res.setHeader('Content-Type', (types[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8');
            res.end(buf);
        });
    });
    return new Promise((resolve, reject) => {
        server.listen(0, '127.0.0.1', () => resolve(server));
        server.on('error', reject);
    });
}

function findBrowser() {
    const candidates = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
    for (const file of candidates) {
        if (file && fs.existsSync(file)) return file;
    }
    return '';
}

class Cdp {
    constructor(url) {
        this.url = url;
        this.id = 0;
        this.pending = new Map();
        this.listeners = [];
    }
    open() {
        this.ws = new WebSocket(this.url);
        return new Promise((resolve, reject) => {
            this.ws.addEventListener('open', () => resolve());
            this.ws.addEventListener('error', () => reject(new Error('無法連接 Chrome 除錯埠')));
            this.ws.addEventListener('message', (event) => {
                const msg = JSON.parse(event.data);
                if (msg.id && this.pending.has(msg.id)) {
                    const item = this.pending.get(msg.id);
                    this.pending.delete(msg.id);
                    if (msg.error) item.reject(new Error(JSON.stringify(msg.error)));
                    else item.resolve(msg.result || {});
                } else if (msg.method) {
                    for (const listener of this.listeners) listener(msg);
                }
            });
        });
    }
    send(method, params) {
        const id = ++this.id;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params: params || {} }));
        });
    }
    on(listener) { this.listeners.push(listener); }
    close() { try { this.ws.close(); } catch (error) { /* 略過 */ } }
}

function waitForDevtools(chrome) {
    return new Promise((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('瀏覽器沒有開啟除錯連接\n' + buf)), 10000);
        const onData = (chunk) => {
            buf += chunk.toString();
            const match = buf.match(/ws:\/\/(?:127\.0\.0\.1|localhost):\d+\/devtools\/browser\/[^\s]+/);
            if (match) {
                clearTimeout(timer);
                resolve(match[0]);
            }
        };
        chrome.stdout.on('data', onData);
        chrome.stderr.on('data', onData);
        chrome.on('exit', (code) => {
            clearTimeout(timer);
            reject(new Error('瀏覽器提前結束，代碼 ' + code + '\n' + buf));
        });
    });
}

async function evalJson(page, expression) {
    const result = await page.send('Runtime.evaluate', {
        expression: 'JSON.stringify(' + expression + ')',
        returnByValue: true
    });
    if (result.exceptionDetails) {
        throw new Error(JSON.stringify(result.exceptionDetails));
    }
    return JSON.parse(result.result.value);
}

async function shot(page, name) {
    fs.mkdirSync(artifacts, { recursive: true });
    const image = await page.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(artifacts, name), Buffer.from(image.data, 'base64'));
}

test('清空清單會藏起播放器，底部列點擊才展開，按鈕不會連帶展開', { timeout: 45000 }, async (t) => {
    const browserPath = findBrowser();
    if (!browserPath) {
        t.skip('找不到 Chrome 或 Chromium');
        return;
    }
    const server = await startServer();
    const port = server.address().port;
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'radio-player-'));
    const chrome = spawn(browserPath, [
        '--headless=new',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-first-run',
        '--remote-allow-origins=*',
        '--remote-debugging-port=0',
        '--window-size=1280,720',
        '--user-data-dir=' + profile
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(async () => {
        try { chrome.kill('SIGKILL'); } catch (error) { /* 略過 */ }
        await new Promise((resolve) => setTimeout(resolve, 200));
        server.close();
        fs.rmSync(profile, { recursive: true, force: true });
    });
    const browserWs = await waitForDevtools(chrome);
    const browser = new Cdp(browserWs);
    await browser.open();
    const created = await browser.send('Target.createTarget', { url: 'about:blank' });
    const page = new Cdp(browserWs.replace(/\/devtools\/browser\/.*$/, '/devtools/page/' + created.targetId));
    await page.open();
    page.on((msg) => {
        if (msg.method !== 'Fetch.requestPaused') return;
        const url = msg.params.request.url;
        const id = msg.params.requestId;
        const done = url.indexOf('iframe_api') !== -1
            ? page.send('Fetch.fulfillRequest', {
                requestId: id,
                responseCode: 200,
                responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }],
                body: Buffer.from(YOUTUBE_STUB).toString('base64')
            })
            : page.send('Fetch.continueRequest', { requestId: id });
        done.catch(function () {});
    });
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await page.send('Emulation.setDeviceMetricsOverride', {
        width: 1280, height: 720, deviceScaleFactor: 1, mobile: false
    });
    const loaded = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('頁面載入逾時')), 8000);
        page.on((msg) => {
            if (msg.method === 'Page.loadEventFired') {
                clearTimeout(timer);
                resolve();
            }
        });
    });
    await page.send('Page.navigate', { url: 'http://127.0.0.1:' + port + '/' });
    await loaded;
    await new Promise((resolve) => setTimeout(resolve, 300));

    const shown = await evalJson(page, `(() => {
        switchToYoutube();
        playlist = [{ id: 'abcdefghijk', title: '上一首的海報', itemId: 'q1' }];
        currentVideoIndex = 0;
        syncYoutubeChrome();
        var frame = document.getElementById('ytFrame');
        var iframe = frame ? frame.querySelector('iframe') : null;
        var box = iframe ? iframe.getBoundingClientRect() : frame.getBoundingClientRect();
        return {
            shown: getComputedStyle(frame).display !== 'none' && box.width > 0 && box.height > 0,
            expanded: document.getElementById('youtubeSection').classList.contains('is-expanded'),
            cursor: getComputedStyle(document.getElementById('playerBar')).cursor,
            tab: document.getElementById('playerBar').getAttribute('tabindex')
        };
    })()`);
    assert.equal(shown.shown, true);
    assert.equal(shown.expanded, false);
    assert.equal(shown.cursor, 'pointer');
    assert.equal(shown.tab, '0');
    await shot(page, 'player-before-clear.png');

    const cleared = await evalJson(page, `(() => {
        clearYoutubePlaylist();
        var frame = document.getElementById('ytFrame');
        var iframe = document.querySelector('#ytFrame iframe, iframe#youtubePlayer');
        var box = iframe ? iframe.getBoundingClientRect() : { width: 0, height: 0 };
        return {
            display: getComputedStyle(frame).display,
            iframeWidth: box.width,
            iframeHeight: box.height,
            barHidden: document.getElementById('playerBar').hidden,
            expanded: document.getElementById('youtubeSection').classList.contains('is-expanded'),
            title: document.getElementById('miniPlayerTitle').textContent,
            stopped: window.__yt && window.__yt.log.indexOf('stop') !== -1,
            stage: getComputedStyle(document.getElementById('ytStage')).display
        };
    })()`);
    assert.equal(cleared.display, 'none');
    assert.equal(cleared.iframeWidth, 0);
    assert.equal(cleared.iframeHeight, 0);
    assert.equal(cleared.barHidden, true);
    assert.equal(cleared.expanded, false);
    assert.equal(cleared.title, '請添加影片到播放清單');
    assert.equal(cleared.stopped, true);
    assert.equal(cleared.stage, 'none');
    await shot(page, 'player-after-clear.png');

    const toggled = await evalJson(page, `(() => {
        playlist = [{ id: 'bbbbbbbbbbb', title: '下一首', itemId: 'q2' }];
        currentVideoIndex = 0;
        window.__yt.log = [];
        loadYoutubeVideoNow(window.__yt, 'bbbbbbbbbbb');
        syncYoutubeChrome();
        var muteAt = window.__yt.log.indexOf('mute');
        var cueAt = window.__yt.log.indexOf('cue');
        document.getElementById('miniPlayerTitle').click();
        var afterTitle = document.getElementById('youtubeSection').classList.contains('is-expanded');
        document.getElementById('collapsePlayerButton').click();
        document.getElementById('playPauseButton').click();
        var afterButton = document.getElementById('youtubeSection').classList.contains('is-expanded');
        var bar = document.getElementById('playerBar');
        bar.focus();
        bar.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
        var afterEnter = document.getElementById('youtubeSection').classList.contains('is-expanded');
        document.getElementById('collapsePlayerButton').click();
        document.documentElement.classList.add('is-tv');
        bar.focus();
        bar.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
        var afterTvEnter = document.getElementById('youtubeSection').classList.contains('is-expanded');
        return {
            muteBeforeCue: muteAt !== -1 && (cueAt === -1 || muteAt < cueAt),
            afterTitle: afterTitle,
            afterButton: afterButton,
            afterEnter: afterEnter,
            afterTvEnter: afterTvEnter,
            frameShown: getComputedStyle(document.getElementById('ytFrame')).display !== 'none'
        };
    })()`);
    assert.equal(toggled.muteBeforeCue, true);
    assert.equal(toggled.afterTitle, true);
    assert.equal(toggled.afterButton, false);
    assert.equal(toggled.afterEnter, true);
    assert.equal(toggled.afterTvEnter, true);
    assert.equal(toggled.frameShown, true);
    await shot(page, 'player-bar-expanded.png');
});
